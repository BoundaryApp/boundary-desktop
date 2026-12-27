import React, { useCallback, useEffect, useState } from 'react';
import type { IntegrationKeySummary } from '../../shared/types/integrationKeys';
import { APP_NAME } from '../../shared/buildIdentity';
import { Callout, LoadingBlock } from '../components/ui/alert';
import { SettingsRow, SettingsSection } from '../components/settings/SettingsSection';
import { Button } from '../components/ui/button';
import { InlineConfirm } from '../components/ui/inline-confirm';
import { useSheetAction } from '../components/ui/use-sheet-action';
import { useStackCapability } from './stackCapabilities';

function placementText(key: IntegrationKeySummary): string {
  switch (key.placement.kind) {
    case 'bearer':
      return 'Bearer token';
    case 'header':
      return `Header ${key.placement.name}`;
    case 'query':
      return `Query ${key.placement.name}`;
  }
}

/**
 * Keys Boundary keeps for agents' integrations (ADR 0082 §6). Removing one stops its stand-in
 * working at once and clears it from every agent, so the next skill that needs it asks again.
 */
export const IntegrationKeysSection: React.FC = () => {
  const [keys, setKeys] = useState<IntegrationKeySummary[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const { busy, error, run } = useSheetAction();
  const hostCallbacks = useStackCapability('hostCallbacks');

  useEffect(() => {
    let alive = true;
    void window.electronAPI.integrationKeys.list().then((next) => alive && setKeys(next));
    return () => {
      alive = false;
    };
  }, []);

  const remove = useCallback(
    (name: string) =>
      run(async () => {
        await window.electronAPI.integrationKeys.remove(name);
        setKeys(await window.electronAPI.integrationKeys.list());
        setConfirming(null);
      }),
    [run]
  );

  if (!hostCallbacks && (keys?.length ?? 0) === 0) return null;
  if (!keys) return <LoadingBlock />;

  return (
    <SettingsSection id="settings-integration-keys" className="wb-computer-access" title="Integration keys">
      <p className="wb-inference-lead">
        Keys agents asked for to call other services. Agents get a stand-in; {APP_NAME} adds the key to
        requests to the site it’s used for.
      </p>
      {keys.length === 0 ? (
        <div className="wb-settings-row">
          <p className="wb-settings-hint">No integration keys. When an agent asks for one, it appears here.</p>
        </div>
      ) : (
        <ul className="wb-computer-access-list">
          {keys.map((key) => (
            <li key={key.name}>
              <SettingsRow
                label={<span className="mono">{key.name}</span>}
                details={
                  <>
                    <p className="wb-settings-hint">
                      Used for {key.host} · {placementText(key)}
                    </p>
                    <p className="wb-settings-hint">
                      {key.agent ? `Asked for by ${key.agent} · ` : ''}Saved {new Date(key.savedAt).toLocaleDateString()}
                    </p>
                  </>
                }
              >
                <Button
                  variant="secondary"
                  type="button"
                  disabled={busy}
                  aria-label={`Remove: ${key.name}`}
                  onClick={() => setConfirming(key.name)}
                >
                  Remove
                </Button>
              </SettingsRow>
              {confirming === key.name ? (
                <InlineConfirm
                  label={`Remove ${key.name}`}
                  confirmLabel={busy ? 'Removing…' : `Remove ${key.name}`}
                  busy={busy}
                  onCancel={() => setConfirming(null)}
                  onConfirm={() => void remove(key.name)}
                >
                  Remove {key.name}? Integrations that use it stop working at once, and the next skill
                  that needs it asks for a key again.
                </InlineConfirm>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {error ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>Couldn’t remove the key: {error}</p>
        </Callout>
      ) : null}
    </SettingsSection>
  );
};
