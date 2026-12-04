import { errorText } from '../../../shared/utils/errorText';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../shared/assistantStackConstants';
import {
  LISTENER_KEY_PATTERN,
  listenerLabel,
  normalListenerKey,
  sshLocationLabel,
  type SshStackHostLocation,
  type StackHostLocation,
} from '../../../shared/types/stackHostLocation';
import type {
  SshLocationDraft,
  StackInstallJobState,
  StackLocationCheck,
  StackLocationState,
} from '../../../shared/types/stackLocation';
import { persistDebugLog } from '../../persistDebugLog';
import { defaultSelectionDeps } from './activeStack';
import { connectSshStackLocation, type SshStackSelection } from './stackHostSelection';
import { readStackHostLocation, stackLocationFixedByEnv } from './stackHostLocation';

/** How long a check waits for Hermes's health once the host is open. */
const HEALTH_WAIT_MS = 15_000;
const HEALTH_INTERVAL_MS = 1_000;

export interface StackLocationCheckDeps {
  /** Opens the location as the start flow would (`connectSshStackLocation`). */
  select(location: SshStackHostLocation): Promise<SshStackSelection>;
  /** The stored location, or null when there is none or it doesn't parse. */
  stored(): StackHostLocation | null;
  healthOk(url: string): Promise<boolean>;
  /** The stack version this build needs. */
  version: string;
  healthWaitMs?: number;
  healthIntervalMs?: number;
}

async function httpGetOk(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    return response.ok;
  } catch {
    return false;
  }
}

function storedLocation(): StackHostLocation | null {
  const read = readStackHostLocation();
  return 'location' in read ? read.location : null;
}

const defaultCheckDeps = (): StackLocationCheckDeps => ({
  select: (location) => connectSshStackLocation(location, defaultSelectionDeps()),
  stored: storedLocation,
  healthOk: httpGetOk,
  version: SOVEREIGN_AGENT_STACK_VERSION,
});

/**
 * The host key fingerprint a check starts from: the one the user confirmed in the form, else the
 * stored one when the draft names the stored location's host and port. Any other host starts
 * unconfirmed, so a key confirmed for one computer is never trusted for another.
 */
export function startingFingerprint(
  draft: SshLocationDraft,
  stored: StackHostLocation | null,
  confirmed?: string
): string | undefined {
  if (confirmed) return confirmed;
  if (stored?.kind !== 'ssh') return undefined;
  if (draft.via || stored.via) {
    return draft.via && stored.via && normalListenerKey(draft.via.listenerKey) === stored.via.listenerKey ? stored.hostKeyFingerprint : undefined;
  }
  const sameHost = stored.host === draft.host.trim() && (stored.port ?? 22) === draft.port;
  return sameHost ? stored.hostKeyFingerprint : undefined;
}

/** What's wrong with the form, in the page's words, or null when it can be checked. */
function draftProblem(draft: SshLocationDraft): string | null {
  if (draft.via) {
    if (!LISTENER_KEY_PATTERN.test(normalListenerKey(draft.via.listenerKey))) {
      return 'Paste the listener key from that computer: 64 characters, 0–9 and a–f.';
    }
  } else {
    if (!draft.host.trim()) return 'Enter the host name or address of the other computer.';
    if (!Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535) {
      return 'The port must be a number from 1 to 65535.';
    }
  }
  if (!draft.user.trim()) return 'Enter the user to sign in as on that computer.';
  if (draft.key.kind === 'file' && !draft.key.path.trim()) return 'Choose the key file to sign in with.';
  if (!draft.stackFolder.trim().startsWith('/')) {
    return `The stack folder on that computer must be an absolute path, such as /home/${draft.user.trim() || 'you'}/agent-stack.`;
  }
  return null;
}

function locationFrom(draft: SshLocationDraft, fingerprint: string | undefined): SshStackHostLocation {
  return {
    kind: 'ssh',
    host: draft.host.trim() || (draft.via ? listenerLabel(normalListenerKey(draft.via.listenerKey)) : ''),
    ...(draft.via ? { via: { kind: 'listener' as const, listenerKey: normalListenerKey(draft.via.listenerKey) } } : { port: draft.port }),
    user: draft.user.trim(),
    key: draft.key.kind === 'file' ? { kind: 'file', path: draft.key.path.trim() } : { kind: 'agent' },
    stackFolder: draft.stackFolder.trim(),
    ...(fingerprint ? { hostKeyFingerprint: fingerprint } : {}),
  };
}

/** Polls `url` until it answers or `waitMs` passes. */
async function healthAnswers(deps: StackLocationCheckDeps, url: string): Promise<boolean> {
  const deadline = Date.now() + (deps.healthWaitMs ?? HEALTH_WAIT_MS);
  for (;;) {
    if (await deps.healthOk(url)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, deps.healthIntervalMs ?? HEALTH_INTERVAL_MS));
  }
}

/**
 * **Check connection** on the location page (remote stack plan, phase 5). Connects to the
 * unsaved form's location the way the start flow does, with the fingerprint the user confirmed
 * (or the stored one for the stored host), waits up to 15 seconds for Hermes's health through
 * the forwarded port, and closes the connection. It never stores anything and never touches the
 * host the session has open.
 */
export async function checkStackLocation(
  draft: SshLocationDraft,
  confirmed: string | undefined,
  deps: StackLocationCheckDeps = defaultCheckDeps()
): Promise<StackLocationCheck> {
  const host = draft.host.trim() || (draft.via ? listenerLabel(normalListenerKey(draft.via.listenerKey)) : '');
  const label = sshLocationLabel({ user: draft.user.trim(), host, port: draft.port, via: draft.via });
  const problem = draftProblem(draft);
  if (problem) return { kind: 'failed', reason: 'invalid', label, message: problem };

  const fingerprint = startingFingerprint(draft, deps.stored(), confirmed);
  const location = locationFrom(draft, fingerprint);
  const result = await checkLocation(location, label, host, deps);
  persistDebugLog('stack-location', 'check', {
    result: result.kind,
    reason: result.kind === 'failed' ? result.reason : null,
    hostError: result.kind === 'failed' ? (result.hostError ?? null) : null,
    found: result.kind === 'needs_upgrade' ? result.found : null,
    version: deps.version,
  });
  return result;
}

async function checkLocation(
  location: SshStackHostLocation,
  label: string,
  host: string,
  deps: StackLocationCheckDeps
): Promise<StackLocationCheck> {
  let selection: SshStackSelection;
  try {
    selection = await deps.select(location);
  } catch (error) {
    const message = errorText(error);
    return { kind: 'failed', reason: 'connect_failed', label, message: `Can't connect to ${label}: ${message}` };
  }
  if (selection.ok === false) {
    const failure = selection;
    switch (failure.reason) {
      case 'host_key_unconfirmed':
        return { kind: 'host_key_unconfirmed', label, host, fingerprint: failure.fingerprint ?? '' };
      case 'host_key_changed':
        return {
          kind: 'host_key_changed',
          label,
          host,
          confirmed: location.hostKeyFingerprint ?? '',
          fingerprint: failure.fingerprint ?? '',
        };
      case 'needs_install':
        return { kind: 'needs_install', label, host, folder: location.stackFolder, version: deps.version, location };
      case 'needs_upgrade':
        return {
          kind: 'needs_upgrade',
          label,
          host,
          found: failure.found ?? '',
          version: deps.version,
          checkout: failure.installed?.kind === 'checkout',
          message: failure.message,
          location,
        };
      case 'host_failed':
        return {
          kind: 'failed',
          reason: 'host_failed',
          label,
          // A pin without CR 0037 R7 fails its status script when the engine is down.
          message:
            failure.hostError === 'script_failed'
              ? `${failure.message}. If the stack there is stopped, start it (make up in its folder), then check again.`
              : failure.message,
          ...(failure.hostError ? { hostError: failure.hostError } : {}),
        };
      case 'connect_failed':
      case 'auth_failed':
      case 'key_unavailable':
      case 'not_a_stack':
      case 'listener_not_found':
      case 'listener_unreachable':
      case 'listener_refused':
        return { kind: 'failed', reason: failure.reason, label, message: failure.message };
    }
  }

  const opened = selection.host;
  try {
    const answering = await healthAnswers(deps, opened.endpoints.url('apiServer', '/health'));
    if (answering) return { kind: 'ready', label, host, version: deps.version, location };
    return { kind: 'not_answering', label, host, location };
  } catch (error) {
    const message = errorText(error);
    return { kind: 'failed', reason: 'host_failed', label, message };
  } finally {
    await opened.close();
  }
}

/** What the location page reads when it opens: the stored location and the install job. */
export function getStackLocationState(job: StackInstallJobState | null): StackLocationState {
  const fixedByEnv = stackLocationFixedByEnv();
  const read = readStackHostLocation();
  return {
    location: fixedByEnv ? null : 'location' in read ? read.location : null,
    storedError: !fixedByEnv && 'error' in read ? read.error : null,
    fixedByEnv,
    version: SOVEREIGN_AGENT_STACK_VERSION,
    job,
  };
}
