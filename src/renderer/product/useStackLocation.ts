import { useCallback, useEffect, useRef, useState } from 'react';
import {
  listenerLabel,
  normalListenerKey,
  parseSshLocationKey,
  type SshStackHostLocation,
  type StackHostLocation,
} from '../../shared/types/stackHostLocation';
import type {
  SshLocationDraft,
  StackInstallJobState,
  StackLinkKeyResult,
  StackLocationCheck,
  StackLocationState,
} from '../../shared/types/stackLocation';
import type { RunningWorkItem } from '../../shared/types/updates';
import { errorText } from '../../shared/utils/errorText';

const EMPTY_DRAFT: SshLocationDraft = { host: '', port: 22, user: '', key: { kind: 'agent' }, stackFolder: '' };

function draftFrom(location: StackHostLocation | null): SshLocationDraft {
  if (location?.kind !== 'ssh') return EMPTY_DRAFT;
  return {
    host: location.host,
    port: location.port ?? 22,
    user: location.user,
    key: location.key,
    stackFolder: location.stackFolder,
    ...(location.via ? { via: location.via } : {}),
  };
}

/** The host name a listener key gets: its label, or nothing until a key is typed. */
const labelFor = (key: string) => (normalListenerKey(key) ? listenerLabel(normalListenerKey(key)) : '');

/** Where a switch stands: asking about running agent work, under way, or failed. */
export type SwitchState =
  | { phase: 'idle' }
  | { phase: 'confirm'; target: StackHostLocation; work: RunningWorkItem[]; queued: boolean }
  | { phase: 'switching' };

/**
 * The location page's state (remote stack plan, phase 5): the stored location read from main,
 * the form, the fingerprint the user confirmed in it, the last check, the install job and a
 * switch. Nothing here is stored until **Switch**.
 */
export function useStackLocation(initialChoice?: 'local' | 'ssh') {
  const [state, setState] = useState<StackLocationState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState<'local' | 'ssh' | null>(initialChoice ?? null);
  const [draft, setDraftState] = useState<SshLocationDraft>(EMPTY_DRAFT);
  const [confirmed, setConfirmed] = useState<string | undefined>(undefined);
  const [check, setCheck] = useState<StackLocationCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [job, setJob] = useState<StackInstallJobState | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [switchState, setSwitchState] = useState<SwitchState>({ phase: 'idle' });
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [linkKey, setLinkKey] = useState<StackLinkKeyResult | null>(null);
  // The host a stored listener location carries, which is kept when the form is on Listener key.
  const storedViaHost = useRef<string | null>(null);

  // This computer's listener key is read only once the listener choice is showing.
  const wantsLinkKey = Boolean(state && choice === 'ssh' && draft.via);
  useEffect(() => {
    if (!wantsLinkKey || linkKey) return;
    let live = true;
    window.electronAPI.stackLocation
      .linkKey()
      .then((result) => live && setLinkKey(result))
      .catch((error: unknown) => live && setLinkKey({ success: false, error: errorText(error) }));
    return () => {
      live = false;
    };
  }, [wantsLinkKey, linkKey]);
  /** **Try again** after a keychain error: clearing the result reads the key again. */
  const retryLinkKey = useCallback(() => setLinkKey(null), []);

  useEffect(() => {
    let live = true;
    const off = window.electronAPI.stackLocation.onJob((next) => setJob(next));
    window.electronAPI.stackLocation
      .getState()
      .then((read) => {
        if (!live) return;
        setState(read);
        setJob((pushed) => pushed ?? read.job);
        // An install started before this page opened: show its form, so the check that follows
        // it is for the computer it installed on.
        const installing = read.job ? parseSshLocationKey(read.job.key) : null;
        const storedLocation = installing ?? (read.location?.kind === 'ssh' ? read.location : null);
        storedViaHost.current = storedLocation?.via ? storedLocation.host : null;
        if (installing) {
          setDraftState(draftFrom(installing));
          setConfirmed(installing.hostKeyFingerprint);
          setChoice('ssh');
          return;
        }
        setDraftState(draftFrom(read.location));
        const stored = read.location?.kind === 'ssh' || read.storedError ? 'ssh' : 'local';
        setChoice((picked) => picked ?? stored);
      })
      .catch((error: unknown) => live && setLoadError(errorText(error)));
    return () => {
      live = false;
      off();
    };
  }, []);

  // Each check gets a number; a result is shown only while its number is the latest, so a
  // check that answers after the form changed is dropped.
  const checkSeq = useRef(0);
  const sendCheck = useCallback((form: SshLocationDraft, fingerprint: string | undefined) => {
    const seq = ++checkSeq.current;
    // Main also trims and lowercases the key; the renderer sends it already clean.
    if (form.via) form = { ...form, via: { kind: 'listener', listenerKey: normalListenerKey(form.via.listenerKey) } };
    setCheck(null);
    setChecking(true);
    void window.electronAPI.stackLocation
      .check({ draft: form, confirmedFingerprint: fingerprint })
      .catch(
        (error: unknown): StackLocationCheck => ({
          kind: 'failed',
          reason: 'connect_failed',
          label: form.host,
          message: errorText(error),
        })
      )
      .then((result) => {
        if (seq !== checkSeq.current) return;
        setCheck(result);
        setChecking(false);
      });
  }, []);

  /**
   * Edits the form. Any change drops the last check's result (and one still under way), since
   * **Switch** and **Install** act on the location that check read. A new host or port also
   * drops a fingerprint confirmed for the old one.
   */
  const setDraft = useCallback((change: Partial<SshLocationDraft>) => {
    checkSeq.current += 1;
    setCheck(null);
    setChecking(false);
    setDraftState((current) => {
      const next = { ...current, ...change };
      if ('via' in change) {
        // With a listener key there's no Host field: the host is the key's label, unless the
        // stored location kept a name of its own. A host typed in Address mode is replaced, since
        // it would name the location without being shown. Back on Address, a label we made is dropped.
        const oldLabel = labelFor(current.via?.listenerKey ?? '');
        if (next.via) {
          const keep = storedViaHost.current !== null && current.host === storedViaHost.current;
          if (!keep) next.host = labelFor(next.via.listenerKey);
        } else {
          delete next.via;
          if (current.host === oldLabel) next.host = '';
        }
        if (normalListenerKey(next.via?.listenerKey ?? '') !== normalListenerKey(current.via?.listenerKey ?? '')) setConfirmed(undefined);
      }
      if (next.host !== current.host || next.port !== current.port) setConfirmed(undefined);
      return next;
    });
  }, []);

  const runCheck = useCallback(
    (fingerprint?: string) => {
      setJobError(null);
      setSwitchError(null);
      // A job waiting for an answer is live in main (Try again, Give up); a check must not hide it.
      setJob((current) => (current && current.phase !== 'running' && !current.waiting ? null : current));
      sendCheck(draft, fingerprint ?? confirmed);
    },
    [draft, confirmed, sendCheck]
  );

  /** **It matches, connect** and **Trust the new key**: check again with the offered key. */
  const confirmKey = useCallback(
    (fingerprint: string) => {
      setConfirmed(fingerprint);
      runCheck(fingerprint);
    },
    [runCheck]
  );

  const startInstall = useCallback(
    (location: SshStackHostLocation, kind: 'install' | 'upgrade', leaveOutModels: boolean) => {
      setJobError(null);
      window.electronAPI.stackLocation
        .startInstall({ location, kind, leaveOutModels })
        .then((started) => {
          if (started.success === false) {
            setJobError(started.error);
          } else {
            setCheck(null);
            setJob(started.job);
          }
        })
        .catch((error: unknown) => setJobError(errorText(error)));
    },
    []
  );

  /** **Give up**: ends an install that is waiting for its connection or an answer. */
  const giveUpInstall = useCallback(() => {
    setJobError(null);
    window.electronAPI.stackLocation
      .giveUpInstall()
      .then((): void => undefined)
      .catch((error: unknown) => setJobError(errorText(error)));
  }, []);

  /** **Try again**: retries an install that is waiting for an answer. */
  const retryInstall = useCallback(() => {
    setJobError(null);
    window.electronAPI.stackLocation
      .retryInstall()
      .then((): void => undefined)
      .catch((error: unknown) => setJobError(errorText(error)));
  }, []);

  const stopInstall = useCallback(() => {
    void window.electronAPI.stackLocation.stopInstall();
  }, []);

  // A finished install is followed by a check, which normally reaches Ready.
  const lastJobPhase = useRef<StackInstallJobState['phase'] | null>(null);
  useEffect(() => {
    const was = lastJobPhase.current;
    lastJobPhase.current = job?.phase ?? null;
    if (was === 'running' && job?.phase === 'done') sendCheck(draft, confirmed);
    // Only the job's phase decides; the form is read as it is then.
  }, [job?.phase]);

  const doSwitch = useCallback((target: StackHostLocation) => {
    setSwitchError(null);
    setSwitchState({ phase: 'switching' });
    window.electronAPI.stackLocation
      .switch(target)
      .then((result) => {
        // On success main reloads this window; nothing more to show.
        if (result.success === false) {
          setSwitchError(result.error);
          setSwitchState({ phase: 'idle' });
        }
      })
      .catch((error: unknown) => {
        setSwitchError(errorText(error));
        setSwitchState({ phase: 'idle' });
      });
  }, []);

  /** **Switch**: names running agent work first, as **Restart the assistant** does. */
  const requestSwitch = useCallback(
    (target: StackHostLocation) => {
      setSwitchError(null);
      void window.electronAPI.addons
        .runningWork()
        .catch((): RunningWorkItem[] => [])
        .then((work) => {
          if (work.length) setSwitchState({ phase: 'confirm', target, work, queued: false });
          else doSwitch(target);
        });
    },
    [doSwitch]
  );

  /** **Switch when it finishes**: the switch waits for the running agent work it asked about. */
  const queueSwitch = useCallback(
    () => setSwitchState((current) => (current.phase === 'confirm' ? { ...current, queued: true } : current)),
    []
  );

  /** **Cancel** on the question about running agent work. */
  const cancelSwitch = useCallback(() => setSwitchState({ phase: 'idle' }), []);

  return {
    state,
    loadError,
    choice,
    setChoice,
    draft,
    setDraft,
    confirmed,
    check,
    clearCheck: () => {
      checkSeq.current += 1;
      setCheck(null);
      setChecking(false);
    },
    checking,
    runCheck,
    confirmKey,
    job,
    jobError,
    startInstall,
    giveUpInstall,
    retryInstall,
    stopInstall,
    switchState,
    queueSwitch,
    cancelSwitch,
    switchError,
    linkKey,
    retryLinkKey,
    requestSwitch,
    doSwitch,
  };
}
