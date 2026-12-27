import React, { useEffect, useRef, useState } from 'react';
import { MANUAL_LLM_CAPABILITIES } from '../../../shared/llmConnectionDefaults';
import { catalogSlotId, type CatalogEntry } from '../../../shared/providerCatalog';
import type { LlmSlotHealth, LlmSlotStatus } from '../../../shared/types/onboarding';
import type { SignupProfile } from '../../../shared/types/providerSignup';
import { Callout } from '../../components/ui/alert';
import { Button } from '../../components/ui/button';
import { Field } from '../../components/ui/field';
import { PasswordField } from '../../components/ui/password-field';
import { takeInferenceStatus } from '../../onboarding/inferenceStatus';
import { SIGNUP_START_GRACE_MS, signupRunView, type SignupRunRecord } from '../../../shared/providerSignupRuns';
import { cloudInferenceNotice } from '../cloudInferenceCopy';
import { requestChatOpen, requestChatSend } from '../chat/chatOpenRequests';
import { useRunningTurns } from '../chat/runningTurns';
import { SignupStartSheet } from './SignupStartSheet';
import { signupRunLines } from './signupRunCopy';
import { slotHealthLabel } from './slotHealthLabel';
import { useSignupFlag } from './useSignupFlag';
import { THIS_HOST } from '../thisHost';

function pill(connected: boolean, health: LlmSlotHealth | undefined): { label: string; tone: string } {
  if (!connected) return { label: 'Not connected', tone: '' };
  if (health === 'unauthorized') return { label: slotHealthLabel(health), tone: 'is-bad' };
  if (health === 'unreachable') return { label: slotHealthLabel(health), tone: 'is-warn' };
  return { label: slotHealthLabel(undefined), tone: 'is-ok' };
}

/** The header dot, toned like the pill; `is-off` while not connected. */
function dotTone(connected: boolean, health: LlmSlotHealth | undefined): string {
  return connected ? pill(connected, health).tone : 'is-off';
}

function healthLine(name: string, health: LlmSlotHealth | undefined): string | null {
  if (health === 'unauthorized') return `${name} didn’t accept this key.`;
  if (health === 'unreachable') return `${name} isn’t reachable.`;
  return null;
}

/**
 * One card per catalog provider on the Inference screen. Paste a key saves the provider's slot
 * and probes it. The card never makes the slot the app default: that is Make default.
 */
export const CatalogProviderCard: React.FC<{
  entry: CatalogEntry;
  status?: LlmSlotStatus;
  /** The slot is the app default, so Make default is hidden. */
  isDefault?: boolean;
  /** The newest sign-up run for this provider, from `useSignupRuns`. */
  run?: SignupRunRecord;
  /** Display name of another provider's open sign-up, which Start would give up. */
  givesUp?: string;
}> = ({ entry, status, isDefault = false, run, givesUp }) => {
  const slot = catalogSlotId(entry.id);
  const [pasting, setPasting] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A run whose chat exists but whose first message wasn't sent; the next click sends it again.
  const unsentRun = useRef<{ chatId: string; text: string } | null>(null);
  const [signupError, setSignupError] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const runningTurns = useRunningTurns();
  const [probed, setProbed] = useState<LlmSlotHealth | null>(null);

  const signupOn = useSignupFlag();
  const connected = Boolean(status?.configured);
  const health = probed ?? status?.health;
  const problem = healthLine(entry.displayName, health);
  const badge = pill(connected, health);

  const connect = async () => {
    const key = apiKey.trim();
    if (!key) return;
    setBusy(true);
    setError(null);
    setProbed(null);
    let saveDone = false;
    try {
      const saved = await window.electronAPI.onboarding.saveLlmConnection({
        endpointUrl: entry.connection.baseUrl,
        apiKey: key,
        modelId: entry.connection.defaultModel,
        provider: entry.id,
        providerDisplayName: entry.displayName,
        authScheme: entry.connection.authScheme,
        capabilities: MANUAL_LLM_CAPABILITIES,
        slot,
        makeDefault: false,
      });
      // The key leaves component state as soon as main has it, whatever happens next.
      setApiKey('');
      if (!saved.success) {
        setError(saved.error ?? 'Unable to save the key.');
        return;
      }
      saveDone = true;
      await takeInferenceStatus(saved);
      const probe = await window.electronAPI.onboarding.probeSlotHealth({ slot });
      if (!probe.success) {
        setError(probe.error ?? `Unable to check ${entry.displayName}.`);
        return;
      }
      if (probe.status) void takeInferenceStatus(probe);
      setProbed(probe.health);
      if (probe.health !== 'unauthorized') setPasting(false);
    } catch {
      setApiKey('');
      setError(
        saveDone
          ? `The key is saved, but ${entry.displayName} couldn’t be checked.`
          : `Unable to connect ${entry.displayName}.`
      );
    } finally {
      setApiKey('');
      setBusy(false);
    }
  };

  const makeDefault = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await window.electronAPI.onboarding.setAppDefault({ slot });
      if (!result.success) setError(result.error ?? 'Unable to make this the default.');
      else await takeInferenceStatus(result);
    } catch {
      setError('Unable to make this the default.');
    } finally {
      setBusy(false);
    }
  };

  const runView = run
    ? signupRunView(
        run,
        runningTurns.flatMap((turn) => turn.sessionIds),
        Date.now()
      )
    : null;
  const runLines = runView ? signupRunLines(entry, runView) : null;
  // A run with no report reads as running for two minutes after it starts; re-render when that ends.
  const [, setGraceTick] = useState(0);
  const inStartWindow =
    run !== undefined &&
    runView?.state === 'running' &&
    !run.lastReport &&
    !runningTurns.some((turn) => turn.sessionIds.includes(run.sessionId));
  const startedAt = run?.startedAt;
  useEffect(() => {
    if (!inStartWindow || !startedAt) return undefined;
    const remaining = Date.parse(startedAt) + SIGNUP_START_GRACE_MS - Date.now();
    const timer = setTimeout(() => setGraceTick((n) => n + 1), Math.max(remaining, 0) + 1);
    return () => clearTimeout(timer);
  }, [inStartWindow, startedAt]);
  const runConnected = runView?.state === 'connected';
  const runUnsent = runView?.state === 'unsent';
  const runNeedsChat = runView?.state === 'waiting' || runView?.state === 'stopped';

  // Main marks the run sent; if this fails the run stays unsent and the card offers Send it.
  const reportSent = async (threadId: string) => {
    try {
      await window.electronAPI.providerSignup.sent({ threadId });
    } catch {
      // Left unsent on purpose.
    }
  };

  const signUp = async (profile?: SignupProfile) => {
    setBusy(true);
    setError(null);
    setSignupError(null);
    setSheetError(null);
    try {
      let run = unsentRun.current;
      if (!run) {
        if (!profile) return;
        const started = await window.electronAPI.providerSignup.start({ catalogId: entry.id, profile });
        if (!started.success || !started.threadId || !started.prompt) {
          setSheetError(started.error ?? `Unable to start the ${entry.displayName} sign-up.`);
          return;
        }
        run = { chatId: started.threadId, text: started.prompt };
      }
      const sent = await requestChatSend(run);
      setSheetOpen(false);
      if ('error' in sent) {
        unsentRun.current = run;
        setSignupError(
          "The chat was created but the request wasn't sent. Open the chat and send it again, or try once more."
        );
      } else {
        unsentRun.current = null;
        void reportSent(run.chatId);
      }
    } catch {
      setSheetError(`Unable to start the ${entry.displayName} sign-up.`);
    } finally {
      setBusy(false);
    }
  };

  // The run's request was never sent (Boundary closed first): ask main for it again and send it.
  const sendUnsent = async () => {
    setBusy(true);
    setSignupError(null);
    try {
      const again = await window.electronAPI.providerSignup.resend({ catalogId: entry.id });
      if (!again.success || !again.threadId || !again.prompt) {
        setSignupError(again.error ?? `Unable to send the ${entry.displayName} sign-up request.`);
        return;
      }
      const sent = await requestChatSend({ chatId: again.threadId, text: again.prompt });
      if ('error' in sent) {
        setSignupError(sent.error);
        return;
      }
      void reportSent(again.threadId);
    } catch {
      setSignupError(`Unable to send the ${entry.displayName} sign-up request.`);
    } finally {
      setBusy(false);
    }
  };

  const signUpButton = signupOn ? (
    <Button
      variant="secondary"
      type="button"
      disabled={busy}
      onClick={() => {
        // A run whose first message didn't send goes out again without the sheet.
        if (unsentRun.current) void signUp();
        else {
          setSheetError(null);
          setSheetOpen(true);
        }
      }}
    >
      Have the agent sign me up
    </Button>
  ) : null;

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await window.electronAPI.onboarding.clearLlmSlot({ slot });
      if (!result.success) setError(result.error ?? 'Unable to disconnect.');
      else {
        setProbed(null);
        await takeInferenceStatus(result);
      }
    } catch {
      setError('Unable to disconnect.');
    } finally {
      setBusy(false);
    }
  };

  const problemCallout = problem ? (
    <Callout
      variant={health === 'unauthorized' ? 'destructive' : 'warn'}
      layout="row"
      size="sm"
      className="wb-inference-callout"
      role={undefined}
    >
      <p>{problem}</p>
    </Callout>
  ) : null;

  const runCalloutVariant = { ok: 'ok', warn: 'warn', bad: 'destructive', '': 'info' } as const;
  // A key pasted in by hand makes a waiting or stopped sign-up line stale.
  const runCallout = runLines && !(connected && runNeedsChat) ? (
    <Callout
      variant={runCalloutVariant[runLines.tone]}
      layout="stacked"
      size="sm"
      className="wb-inference-callout"
      role="status"
    >
      <p>{runLines.text}</p>
      {runLines.next ? <p>{runLines.next}</p> : null}
      {runUnsent ? (
        <Button variant="secondary" type="button" disabled={busy} onClick={() => void sendUnsent()}>
          Send it
        </Button>
      ) : null}
      {run && runNeedsChat ? (
        <Button variant="secondary" type="button" onClick={() => requestChatOpen(run.sessionId)}>
          Open the chat
        </Button>
      ) : null}
    </Callout>
  ) : null;

  const signupSheet = (
    <SignupStartSheet
      entry={entry}
      open={sheetOpen}
      busy={busy}
      error={sheetError}
      givesUp={givesUp}
      onStart={(profile) => void signUp(profile)}
      onClose={() => setSheetOpen(false)}
    />
  );

  const signupCallout = signupError ? (
    <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
      <p>{signupError}</p>
    </Callout>
  ) : null;

  const keyForm = (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void connect();
      }}
    >
      <Field
        label="API key"
        htmlFor={`catalog-key-${entry.id}`}
        hint={`Paste a key from your ${entry.displayName} account. It is stored encrypted on ${THIS_HOST}.`}
      >
        <PasswordField
          id={`catalog-key-${entry.id}`}
          value={apiKey}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setApiKey(event.target.value)}
        />
      </Field>
      <div className="wb-inference-actions">
        <Button variant="primary" type="submit" disabled={busy || !apiKey.trim()}>
          Connect
        </Button>
        <Button
          variant="secondary"
          type="button"
          disabled={busy}
          onClick={() => {
            setPasting(false);
            setApiKey('');
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );

  return (
    <article className="wb-inference-card" aria-label={entry.displayName}>
      <div className="hed">
        <span className={`wb-inference-dot ${dotTone(connected, health)}`} />
        <h3>{entry.displayName}</h3>
        <span className={`wb-inference-pill ${badge.tone}`}>{badge.label}</span>
      </div>
      {connected ? (
        <>
          <dl>
            <div className="wb-inference-meta">
              <dt>Key</dt>
              <dd className="mono">{status?.apiKey?.preview ?? 'stored'}</dd>
            </div>
            <div className="wb-inference-meta">
              <dt>Selected</dt>
              <dd>{status?.modelId ?? entry.connection.defaultModel}</dd>
            </div>
          </dl>
          {problemCallout}
          {runCallout}
          {signupCallout}
          {pasting ? (
            keyForm
          ) : (
            <div className="wb-inference-actions">
              {health === 'unauthorized' && (
                <Button
                  variant="primary"
                  type="button"
                  disabled={busy}
                  onClick={() => setPasting(true)}
                >
                  Paste a new key
                </Button>
              )}
              {!isDefault && health !== 'unauthorized' && (
                <Button
                  variant="secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => void makeDefault()}
                >
                  Make default
                </Button>
              )}
              {signUpButton}
              <Button variant="secondary" type="button" disabled={busy} onClick={() => void disconnect()}>
                Disconnect
              </Button>
            </div>
          )}
        </>
      ) : (
        <div className="wb-inference-empty">
          <p>{entry.summary}</p>
          {entry.verified?.outcome !== 'passed' && !runConnected && <p>Not tried yet.</p>}
          <p className="wb-inference-cloud">{cloudInferenceNotice(entry.displayName)}</p>
          {problemCallout}
          {runCallout}
          {signupCallout}
          {pasting ? (
            keyForm
          ) : (
            <div className="wb-inference-actions">
              <Button variant="secondary" type="button" disabled={busy} onClick={() => setPasting(true)}>
                Paste a key
              </Button>
              {signUpButton}
            </div>
          )}
        </div>
      )}
      {signupSheet}
      {error && (
        <p role="alert" className="wb-inference-note is-bad">
          {error}
        </p>
      )}
    </article>
  );
};
