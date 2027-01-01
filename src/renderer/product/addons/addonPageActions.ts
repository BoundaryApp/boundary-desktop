import { useEffect, useRef, useState } from 'react';
import type { AddonId, AddonInstallSnapshot, AddonListing } from '../../../shared/types/addons';
import { addonPill, engineDown, inProgress } from './addonCopy';
import { errorText } from '../../../shared/utils/errorText';
import { createIpcStore, useIpcStore } from '../../lib/ipcStore';
import { forgetAddonInstall, forgetEndedAddonRun, reloadAddons } from './useAddons';
import type { IpcResult } from '../../../shared/ipc/result';

// What the add-on pages share: an IPC call that answers with a line to show, one action at a
// time with a busy flag and an error or note, and reading the add-on's state again when the page
// opens, when a run ends and when the stack becomes ready.

/**
 * Runs an IPC call. Resolves to its result when it worked, else to the line to show: the call's
 * `error`, `fallback` when it gave none, or what it threw.
 */
export async function callIpc<T extends IpcResult>(
  work: () => Promise<T>,
  fallback: string
): Promise<T | string> {
  try {
    const result = await work();
    return result.success ? result : (result.error ?? fallback);
  } catch (e) {
    return errorText(e);
  }
}

/** Runs an IPC call whose result needs no reading. Resolves to the line to show, or null when it worked. */
export async function lineFromIpc(
  work: () => Promise<IpcResult>,
  fallback: string
): Promise<string | null> {
  const result = await callIpc(work, fallback);
  return typeof result === 'string' ? result : null;
}

/**
 * One action at a time on an add-on's page. `act` runs `work`, which resolves to a line to show
 * or null, then calls `settled`, forgets a finished run and reads the listings and `refresh` again.
 */
export function useAddonActions(id: AddonId, refresh: () => Promise<void>, settled: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const act = async (work: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setError(null);
    setNote(null);
    let failure: string | null;
    try {
      failure = await work();
    } catch (e) {
      failure = errorText(e);
    }
    setBusy(false);
    settled();
    setError(failure);
    forgetEndedAddonRun(id);
    void reloadAddons();
    void refresh();
  };
  return { busy, error, note, setError, setNote, act };
}

/** Reads the add-on's state when the page opens and each time a run ends, then calls `ended`. */
export function useRefreshOnOpen(
  install: AddonInstallSnapshot | null,
  refresh: () => Promise<void>,
  ended?: (run: AddonInstallSnapshot) => void
): void {
  const done = Boolean(install?.done);
  const lastDone = useRef(done);
  const first = useRef(refresh);
  useEffect(() => {
    void first.current();
  }, []);
  useEffect(() => {
    if (done && !lastDone.current) {
      void refresh();
      if (install) ended?.(install);
    }
    lastDone.current = done;
  }, [done, install, refresh, ended]);
}

export interface OverviewStore<T> {
  /** The last overview main gave, or null before the first read. */
  useOverview: () => T | null;
  /** Reads main's last overview again, without asking the stack. */
  reload: () => Promise<void>;
  /** Asks the stack again, then shows what main read. */
  refresh: () => Promise<void>;
}

/**
 * One add-on's overview, shared by its detail page, store card and Services rail dot. It loads
 * with `read` on first use and follows `onChanged` when main broadcasts. A failed read or refresh
 * keeps the last overview and logs a warning with `name`.
 */
export function createOverviewStore<T>({
  name,
  read,
  refresh,
  onChanged,
}: {
  name: string;
  read: () => Promise<T>;
  refresh: () => Promise<T>;
  onChanged?: (listener: (next: T) => void) => unknown;
}): OverviewStore<T> {
  const fetchInto = async (work: () => Promise<T>, what: string): Promise<void> => {
    try {
      store.set(await work());
    } catch (error) {
      console.warn(`[addons] ${name} ${what} failed`, errorText(error));
    }
  };
  const reload = () => fetchInto(read, 'overview');
  const store = createIpcStore<T | null>({
    initial: null,
    start: (s) => {
      try {
        onChanged?.((next) => s.set(next));
      } catch {
        /* no channel for this add-on in this window; the overview stays empty */
      }
      void reload();
    },
  });
  return {
    useOverview: () => useIpcStore(store),
    reload,
    refresh: () => fetchInto(refresh, 'refresh'),
  };
}

/** Runs `run` each time the stack becomes ready, while this stack has the add-on. */
export function useWhenStackReady(phase: string, available: boolean, run: () => Promise<void>): void {
  const last = useRef(phase);
  useEffect(() => {
    const was = last.current;
    last.current = phase;
    if (available && phase === 'ready' && was !== 'ready') void run();
  }, [phase, available, run]);
}

/** A script add-on page's state: whether a run is under way, the stack is down, it's on, Get can run, and its pill. */
export function addonPageState(listing: AddonListing, install: AddonInstallSnapshot | null) {
  const down = engineDown(listing);
  return {
    running: inProgress(install),
    down,
    on: listing.installed,
    canGet: !down && listing.fit.verdict !== 'over',
    pill: addonPill(listing, install, 0),
  };
}

/**
 * Work for `act` that turns the add-on on (`start`) or off; `done` sets the page's note once it
 * worked. Resolves to the line to show on failure, or null.
 */
export function switchAddon(id: AddonId, name: string, on: boolean, done: () => void): () => Promise<string | null> {
  return async () => {
    const failure = await lineFromIpc(
      () => (on ? window.electronAPI.addons.start(id) : window.electronAPI.addons.turnOff(id)),
      `Couldn’t turn ${on ? 'on' : 'off'} ${name}.`
    );
    if (!failure) {
      forgetAddonInstall(id);
      done();
    }
    return failure;
  };
}
