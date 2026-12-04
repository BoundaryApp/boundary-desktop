import React, { useState } from 'react';
import { MANUAL_LLM_CAPABILITIES } from '../../../shared/llmConnectionDefaults';
import { catalogSlotId, type CatalogEntry } from '../../../shared/providerCatalog';
import type { LlmSlotHealth, LlmSlotStatus } from '../../../shared/types/onboarding';
import { Callout } from '../../components/ui/alert';
import { Button } from '../../components/ui/button';
import { Field } from '../../components/ui/field';
import { PasswordField } from '../../components/ui/password-field';
import { takeInferenceStatus } from '../../onboarding/inferenceStatus';
import { cloudInferenceNotice } from '../cloudInferenceCopy';

function pill(connected: boolean, health: LlmSlotHealth | undefined): { label: string; tone: string } {
  if (!connected) return { label: 'Not connected', tone: '' };
  if (health === 'unauthorized') return { label: 'Unauthorized', tone: 'is-bad' };
  if (health === 'unreachable') return { label: 'Unreachable', tone: 'is-warn' };
  return { label: 'Connected', tone: 'is-ok' };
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
}> = ({ entry, status, isDefault = false }) => {
  const slot = catalogSlotId(entry.id);
  const [pasting, setPasting] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probed, setProbed] = useState<LlmSlotHealth | null>(null);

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
        hint={`Paste a key from your ${entry.displayName} account. It is stored encrypted on this Mac.`}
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
              <Button variant="secondary" type="button" disabled={busy} onClick={() => void disconnect()}>
                Disconnect
              </Button>
            </div>
          )}
        </>
      ) : (
        <div className="wb-inference-empty">
          <p>{entry.summary}</p>
          {!entry.verified && <p>Not tried yet.</p>}
          <p className="wb-inference-cloud">{cloudInferenceNotice(entry.displayName)}</p>
          {problemCallout}
          {pasting ? (
            keyForm
          ) : (
            <div className="wb-inference-actions">
              <Button variant="secondary" type="button" disabled={busy} onClick={() => setPasting(true)}>
                Paste a key
              </Button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="wb-inference-note is-bad">
          {error}
        </p>
      )}
    </article>
  );
};
