import React, { useCallback, useState } from 'react';
import type { HostAccessLevel } from '../../shared/types/hostBridge';
import { errorText } from '../../shared/utils/errorText';
import { Callout } from '../components/ui/alert';
import { Segmented } from '../components/ui/segmented';
import { SettingsRow, SettingsSection } from '../components/settings/SettingsSection';
import { useBuiltinAgentName } from './useBuiltinAgentName';
import { THIS_HOST } from './thisHost';
import { HOST_ACCESS_LEVELS, useHostAccess } from './useHostAccess';

/**
 * Settings → Computer access level for commands on this Mac (ADR 0077 phase 1, host access spec
 * "Settings → Computer access"). Shown only while the feature flag is on. Full access is phase 4, so
 * the level has Off and Standard.
 */

function describeLevel(level: HostAccessLevel, agentName: string): string {
  return level === 'off'
    ? `${agentName} can’t run commands on ${THIS_HOST}.`
    : `${agentName} runs commands without asking. Changes to files keep the originals for 7 days so you can undo them; changes that can’t be undone aren’t made yet. It can’t use the network or open the folders below.`;
}

export const HostAccessSection: React.FC = () => {
  const agentName = useBuiltinAgentName();
  const [view, setView] = useHostAccess();
  const [error, setError] = useState<string | null>(null);

  const choose = useCallback(
    async (level: HostAccessLevel) => {
      setError(null);
      try {
        setView(await window.electronAPI.hostBridge.setHostAccess(level));
      } catch (err) {
        setError(`Couldn’t change the access level: ${errorText(err)}`);
      }
    },
    [setView]
  );

  if (!view?.available) return null;

  return (
    <SettingsSection id="settings-host-access" className="wb-host-access" title={`Commands on ${THIS_HOST}`}>
      <SettingsRow label="Access level" hint={describeLevel(view.level, agentName)}>
        <Segmented<HostAccessLevel>
          aria-label="Access level"
          value={view.level}
          onChange={(level) => void choose(level)}
          options={HOST_ACCESS_LEVELS}
        />
      </SettingsRow>
      {view.unavailableReason ? (
        <Callout variant="warn" layout="row" size="sm" className="wb-inference-callout" role="status">
          <p>{view.unavailableReason}</p>
        </Callout>
      ) : null}
      {error ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>{error}</p>
        </Callout>
      ) : null}
      <p className="wb-inference-lead">What {agentName} can’t see at Standard.</p>
      <ul className="wb-host-access-hidden" aria-label={`What ${agentName} can’t see`}>
        {view.hidden.map((group) => (
          <li key={group.label}>
            <details>
              <summary>{group.label}</summary>
              <ul>
                {group.paths.map((entry) => (
                  <li key={entry} className="mono">
                    {entry}
                  </li>
                ))}
              </ul>
            </details>
          </li>
        ))}
      </ul>
    </SettingsSection>
  );
};
