import React, { useCallback, useEffect, useState } from 'react';
import type { HostBridgeGrant } from '../../shared/types/hostBridge';
import { InfoTip } from '../components/ui/info-tip';
import { errorText } from '../../shared/utils/errorText';
import { APP_NAME } from '../../shared/buildIdentity';
import { Callout, LoadingBlock } from '../components/ui/alert';
import { SettingsRow, SettingsSection } from '../components/settings/SettingsSection';
import { Button } from '../components/ui/button';
import { useBuiltinAgentName } from './useBuiltinAgentName';
import { StackCapabilityNote, useStackCapability } from './stackCapabilities';

/**
 * Settings → Computer access, the agent's own section: Stop agent, Rotate tokens (ADR 0027 §3), and
 * the host-bridge grants Hermes holds with revoking them (ADR 0027 §7). The tab or sheet supplies the
 * "Computer access" heading, since host access sections come first on Macs that have them.
 */

type AgentState = { stopped: boolean; error?: string; hermesError?: string };
type Rotation = { status: 'running' } | { status: 'done' } | { status: 'failed'; error: string };

function basename(filePath: string): string {
  return filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath;
}

/** Don't ask again choices for `host_run` (ADR 0077 §4): `<kind>:<mount point>`. */
const LASTING_KINDS: Record<string, string> = {
  'network-delete': 'Delete files on',
  'network-change': 'Change files on',
  'too-large': 'Make changes too large to keep on',
};

function describeLastingGrant(resource: string): { label: string; detail: string | null } {
  if (resource.startsWith('defaults:')) {
    const domain = resource.slice('defaults:'.length);
    return domain.startsWith('currentHost:')
      ? { label: `Settings in ${domain.slice('currentHost:'.length)} (this Mac only)`, detail: null }
      : { label: `Settings in ${domain}`, detail: null };
  }
  const at = resource.indexOf(':');
  const kind = LASTING_KINDS[resource.slice(0, at)];
  const mount = resource.slice(at + 1);
  if (at < 0 || !kind) return { label: 'host_lasting', detail: resource };
  const where = mount === '/' ? 'this computer' : `"${basename(mount)}"`;
  return { label: `${kind} ${where} without asking`, detail: mount };
}

export function describeGrant(grant: HostBridgeGrant): { label: string; detail: string | null } {
  switch (grant.capability) {
    case 'notify':
      return { label: 'Show desktop notifications', detail: null };
    case 'open_url':
      return { label: `Open ${grant.resource} pages in your browser`, detail: null };
    case 'clipboard_write':
      return { label: 'Replace your clipboard', detail: null };
    case 'app_diagnostics':
      return { label: 'Read recent app errors', detail: null };
    case 'read_file':
      return { label: `Read ${basename(grant.resource)}`, detail: grant.resource };
    case 'host_lasting':
      return describeLastingGrant(grant.resource);
    default:
      return { label: grant.capability, detail: grant.resource === '*' ? null : grant.resource };
  }
}

function when(grant: HostBridgeGrant): string {
  const since = new Date(grant.createdAt).toLocaleString();
  if (!grant.expiresAt) return `Since ${since}`;
  return `Since ${since}, until ${new Date(grant.expiresAt).toLocaleString()}`;
}

export const ComputerAccessPanel: React.FC = () => {
  const agentName = useBuiltinAgentName();
  const [grants, setGrants] = useState<HostBridgeGrant[] | null>(null);
  const [agent, setAgent] = useState<AgentState | null>(null);
  const [busy, setBusy] = useState(false);
  const [rotation, setRotation] = useState<Rotation | null>(null);
  // A Stop agent, Turn access back on or Revoke whose call failed in main.
  const [agentError, setAgentError] = useState<string | null>(null);
  const [grantError, setGrantError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void window.electronAPI.hostBridge.listGrants().then((next) => alive && setGrants(next));
    void window.electronAPI.hostBridge.agentStopped().then((next) => alive && setAgent(next));
    return () => {
      alive = false;
    };
  }, []);

  const setStopped = useCallback(async (stopped: boolean) => {
    setBusy(true);
    setRotation(null);
    setAgentError(null);
    try {
      setAgent(await window.electronAPI.hostBridge.agentStopped(stopped));
    } catch (err) {
      setAgentError(
        `${stopped ? 'Couldn’t stop the agent' : 'Couldn’t turn access back on'}: ${errorText(err)}`
      );
    } finally {
      setBusy(false);
    }
  }, []);

  const rotate = useCallback(async () => {
    setBusy(true);
    setRotation({ status: 'running' });
    try {
      const result = await window.electronAPI.hostBridge.rotateTokens();
      setRotation(result.success ? { status: 'done' } : { status: 'failed', error: result.error ?? 'Unknown error.' });
    } finally {
      setBusy(false);
    }
  }, []);

  const run = useCallback(async (action: () => Promise<HostBridgeGrant[]>) => {
    setBusy(true);
    setGrantError(null);
    try {
      setGrants(await action());
    } catch (err) {
      setGrantError(`Couldn’t revoke: ${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  }, []);

  const hostCallbacks = useStackCapability('hostCallbacks');
  if (!hostCallbacks) {
    return (
      <SettingsSection id="settings-computer-access" className="wb-computer-access" title={`${agentName}’s access`}>
        <StackCapabilityNote capability="hostCallbacks" />
      </SettingsSection>
    );
  }

  if (!grants || !agent) {
    return (
      <LoadingBlock />
    );
  }

  return (
    <SettingsSection
      id="settings-computer-access"
      className="wb-computer-access"
      title={
        <>
            {agentName}’s access
            <InfoTip label="computer access">
              <p>
                {agentName} can ask {APP_NAME} to show notifications, open pages in your browser, use the clipboard,
                and read or save files you choose. Each one asks you first. Reading the clipboard and saving
                files always ask.
              </p>
              <p>
                Every request, allowed or not, is recorded in <span className="mono">host-bridge/audit.jsonl</span>{' '}
                in {APP_NAME}’s app data folder. The log keeps sizes and file paths, never clipboard text or file
                contents.
              </p>
            </InfoTip>
        </>
      }
    >
      {agent.stopped ? (
        <Callout variant="warn" layout="row" size="sm" className="wb-inference-callout" role="status">
          <p>
            Agent stopped. {agentName} can’t show notifications, open links, use your files or clipboard, or
            drive {APP_NAME}’s browser. This stays off after you restart {APP_NAME}, until you turn access
            back on here.
          </p>
          <div className="wb-agent-browser-actions">
            <Button
              variant="primary"
              type="button"
              disabled={busy}
              onClick={() => void setStopped(false)}
            >
              Turn access back on
            </Button>
          </div>
        </Callout>
      ) : (
        <SettingsRow
          label="Stop agent"
          hint={`Cuts ${agentName} off from this computer and ${APP_NAME}’s browser now, and keeps it off until you turn access back on. Its tokens are replaced, so Hermes restarts.`}
        >
          <Button variant="secondary" type="button" disabled={busy} onClick={() => void setStopped(true)}>
            Stop agent
          </Button>
        </SettingsRow>
      )}
      {agentError ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>{agentError}</p>
        </Callout>
      ) : null}
      {agent.error ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>Access is back on, but {APP_NAME}’s tools didn’t start: {agent.error}</p>
        </Callout>
      ) : null}
      {agent.hermesError ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>Access is back on, but Hermes didn’t get the new tokens: {agent.hermesError}</p>
        </Callout>
      ) : null}
      {agent.stopped ? null : (
        <SettingsRow
          label="Replace tokens"
          hint={`Replaces the tokens ${agentName} uses to reach this computer and ${APP_NAME}’s browser. The old ones stop working at once. Hermes restarts to pick up the new ones, which ends replies in progress, and ${APP_NAME}’s browser closes.`}
        >
          <Button variant="secondary" type="button" disabled={busy} onClick={() => void rotate()}>
            {rotation?.status === 'running' ? 'Replacing…' : 'Replace tokens'}
          </Button>
        </SettingsRow>
      )}
      {rotation?.status === 'done' ? (
        <Callout layout="row" size="sm" className="wb-inference-callout" role="status">
          <p>New tokens are in use. The old ones no longer work.</p>
        </Callout>
      ) : null}
      {rotation?.status === 'failed' ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>{rotation.error}</p>
        </Callout>
      ) : null}

      <p className="wb-inference-lead">What you’ve said {agentName} can always do on this computer.</p>

      {grants.length === 0 ? (
        <div className="wb-settings-row">
          <p className="wb-settings-hint">Nothing is always allowed. {agentName} asks each time.</p>
        </div>
      ) : (
        <>
          <ul className="wb-computer-access-list">
            {grants.map((grant) => {
              const { label, detail } = describeGrant(grant);
              return (
                <li key={`${grant.capability}:${grant.resource}`}>
                  <SettingsRow
                    label={label}
                    details={
                      <>
                        {detail ? <p className="wb-settings-hint mono">{detail}</p> : null}
                        <p className="wb-settings-hint">{when(grant)}</p>
                      </>
                    }
                  >
                    <Button
                      variant="secondary"
                      type="button"
                      disabled={busy}
                      aria-label={`Revoke: ${label}`}
                      onClick={() => void run(() => window.electronAPI.hostBridge.revokeGrant(grant))}
                    >
                      Revoke
                    </Button>
                  </SettingsRow>
                </li>
              );
            })}
          </ul>
          <div className="wb-agent-browser-actions">
            <Button
              variant="secondary"
              type="button"
              disabled={busy}
              onClick={() => void run(() => window.electronAPI.hostBridge.revokeAllGrants())}
            >
              Revoke all
            </Button>
          </div>
        </>
      )}
      {grantError ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role="alert">
          <p>{grantError}</p>
        </Callout>
      ) : null}

    </SettingsSection>
  );
};
