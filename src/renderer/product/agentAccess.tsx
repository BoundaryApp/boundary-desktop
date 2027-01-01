import React, { useCallback, useEffect, useState } from 'react';
import { Callout } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { SettingsRow } from '@boundaryapp/ui/settings-section';
import { useSheetAction } from '@boundaryapp/ui/use-sheet-action';
import { APP_NAME } from '../../shared/buildIdentity';
import { errorText } from '../../shared/utils/errorText';
import { createAppEvent } from '../lib/appEvent';

// Stop agent (ADR 0027 §7), which the Settings page and Computer access both show.

type AgentState = Awaited<ReturnType<typeof window.electronAPI.hostBridge.agentStopped>>;

const agentAccessChanged = createAppEvent<AgentState>('boundary:agent-access-changed');

export interface AgentAccess {
  /** Null until main answers. */
  agent: AgentState | null;
  busy: boolean;
  /** Why the last stop or turn-on failed in main. */
  error: string | null;
  setStopped: (stopped: boolean) => Promise<void>;
}

/** Whether the agent is stopped, with the call that changes it. Every place that shows it follows a change made in another. */
export function useAgentAccess(): AgentAccess {
  const [agent, setAgent] = useState<AgentState | null>(null);
  const { busy, error, run } = useSheetAction();

  useEffect(() => {
    let alive = true;
    void window.electronAPI.hostBridge.agentStopped().then(
      (next) => {
        if (alive) setAgent(next);
      },
      (): void => undefined
    );
    return () => {
      alive = false;
    };
  }, []);
  agentAccessChanged.useListener(setAgent);

  const setStopped = useCallback(
    async (stopped: boolean) => {
      const next = await run(() =>
        window.electronAPI.hostBridge.agentStopped(stopped).catch((err: unknown) => {
          throw new Error(`${stopped ? 'Couldn’t stop the agent' : 'Couldn’t turn access back on'}: ${errorText(err)}`);
        })
      );
      if (next) agentAccessChanged.send(next);
    },
    [run]
  );

  return { agent, busy, error, setStopped };
}

/** The Stop agent row, or the way to turn access back on, with what went wrong under it. */
export const StopAgentRows: React.FC<{
  agentName: string;
  access: AgentAccess;
  /** Something else is changing the agent's access. */
  disabled?: boolean;
  onChange?: (stopped: boolean) => void;
}> = ({ agentName, access, disabled = false, onChange }) => {
  const { agent, error, setStopped } = access;
  const off = disabled || access.busy || !agent;
  const change = (stopped: boolean) => {
    onChange?.(stopped);
    void setStopped(stopped);
  };
  const problem =
    error ??
    (agent?.error ? `Access is back on, but ${APP_NAME}’s tools didn’t start: ${agent.error}` : null) ??
    (agent?.hermesError ? `Access is back on, but Hermes didn’t get the new tokens: ${agent.hermesError}` : null);
  return (
    <>
      {agent?.stopped ? (
        <Callout variant="warn" layout="row" size="sm" className="wb-inference-callout" role="status">
          <p>
            Agent stopped. {agentName} can’t show notifications, open links, use your files or clipboard, or
            drive {APP_NAME}’s browser. This stays off after you restart {APP_NAME}, until you turn access
            back on here.
          </p>
          <div className="wb-agent-browser-actions">
            <Button variant="primary" type="button" disabled={off} onClick={() => change(false)}>
              Turn access back on
            </Button>
          </div>
        </Callout>
      ) : (
        <SettingsRow
          label="Stop agent"
          hint={`Cuts ${agentName} off from this computer and ${APP_NAME}’s browser now, and keeps it off until you turn access back on. Its tokens are replaced, so Hermes restarts.`}
        >
          <Button variant="secondary" type="button" disabled={off} onClick={() => change(true)}>
            Stop agent
          </Button>
        </SettingsRow>
      )}
      {problem ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>{problem}</p>
        </Callout>
      ) : null}
    </>
  );
};
