import { errorText } from '../../../shared/utils/errorText';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../shared/assistantStackConstants';
import { sshLocationLabel, type SshStackHostLocation } from '../../../shared/types/stackHostLocation';
import { persistDebugLog } from '../../persistDebugLog';
import { getStoredAssistantPorts } from '../assistant/AssistantStackStore';
import { resolveAssistantUserContentRoot } from '../assistant/assistantPaths';
import { resolveActiveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { callbackOffText, type CallbackState } from '../../../shared/stackCapabilities';
import { APP_NAME } from '../../../shared/buildIdentity';
import { probeCallbacks } from './callbackProbe';
import { publishCallbackState } from './callbackState';
import { localStackEndpoints, localStackFiles } from './localStackHost';
import { reconnectDelayMs, stopsReconnecting } from './reconnectPolicy';
import type { PortForwards } from './sshPortForwards';
import type { ReverseForwards } from './sshReverseForwards';
import type { SshStackHost } from './sshStackHost';
import {
  connectSshStackLocation,
  type SshStackSelection,
  type SshStackSelectionDeps,
  type SshStackSelectionFailure,
} from './stackHostSelection';
import { isRemoteStackLocation, readStackHostLocation } from './stackHostLocation';
import type { StackEndpoints, StackFiles } from './types';
import { isFeatureFlagOn } from '../../featureFlags';

/** Thrown when the stack is on another computer and no connection to it is open. */
export class StackHostNotConnected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StackHostNotConnected';
  }
}

/** The connection to an SSH stack host, as the ready shell shows it. */
export type StackLinkState =
  | { state: 'open' }
  | {
      state: 'reconnecting';
      host: string;
      /** When the connection dropped (ms since the epoch). */
      since: number;
      /** Attempts that failed since the drop, or since {@link reconnectStackHostNow}. */
      attempts: number;
      /** Why the last attempt failed; null before the first. */
      reason: SshStackSelectionFailure | null;
    }
  | { state: 'stopped'; host: string; reason: SshStackSelectionFailure; message: string };

/**
 * The SSH host for the stored location it was made from. `host` is null while reconnecting
 * (then `forwards` and `reverse` hold the dropped host's forwards for the next one) and once
 * stopped.
 */
interface Link {
  key: string;
  location: SshStackHostLocation;
  deps: SshStackSelectionDeps;
  host: SshStackHost | null;
  forwards: PortForwards | null;
  reverse: ReverseForwards | null;
  state: StackLinkState;
  timer: ReturnType<typeof setTimeout> | null;
  /** The attempt running now; null between attempts. */
  attempt: Promise<void> | null;
  /**
   * Whether the host's containers reach this computer, from the last callback probe. Kept while
   * reconnecting; null before the first probe, while the `BOUNDARY_STACK_CALLBACKS` feature flag
   * is off, and once
   * stopped.
   */
  callbacks: CallbackState | null;
  /** The callback probe running now; null between probes. */
  probe: Promise<void> | null;
}

let connected: Link | null = null;
let connecting: { key: string; promise: Promise<SshStackSelection> } | null = null;
const linkListeners = new Set<(state: StackLinkState | null) => void>();

/**
 * Callbacks from an SSH host stay off until 6c maps callback URLs, unless
 * the `BOUNDARY_STACK_CALLBACKS` feature flag turns the probe on (remote stack plan, phase 6b
 * step 7).
 */
const callbacksEnabled = () => isFeatureFlagOn('BOUNDARY_STACK_CALLBACKS');

const locationKey = (location: SshStackHostLocation) => JSON.stringify(location);

const gapMessage = (label: string) =>
  `${APP_NAME} lost its connection to the agent stack on ${label} and is reconnecting.`;

function setLinkState(link: Link, state: StackLinkState): void {
  link.state = state;
  if (connected === link) for (const listener of linkListeners) listener(state);
}

function emitNoLink(): void {
  for (const listener of linkListeners) listener(null);
  publishCallbackState(null);
}

function setCallbackState(link: Link, state: CallbackState | null): void {
  if (JSON.stringify(link.callbacks) === JSON.stringify(state)) return;
  link.callbacks = state;
  if (connected === link) publishCallbackState(state);
}

/**
 * Runs the callback probe against `host`, the link's open host, after any probe already
 * running. A result for a host the link no longer holds is dropped.
 */
function runProbe(link: Link, host: SshStackHost): Promise<void> {
  if (!callbacksEnabled()) return Promise.resolve();
  if (!link.callbacks) setCallbackState(link, { state: 'pending' });
  // A failed probe doesn't stop the ones chained after it.
  const previous = (link.probe ?? Promise.resolve()).catch((): void => undefined);
  const run: Promise<void> = previous.then(async () => {
    if (connected !== link || link.host !== host) return;
    const started = Date.now();
    let state: CallbackState;
    try {
      state = await probeCallbacks(host, host.reverse);
    } catch (error) {
      // The probe's own listener on this computer didn't open; the next reconnect tries again.
      persistDebugLog('stack-link', 'callback probe failed', { error: errorText(error) });
      return;
    }
    persistDebugLog('stack-link', 'callback probe', {
      state: state.state,
      reason: state.state === 'off' ? state.reason : null,
      engineKind: host.status().engineKind,
      text: state.state === 'off' ? callbackOffText(state) : null,
      ms: Date.now() - started,
    });
    if (connected === link && link.host === host) setCallbackState(link, state);
  });
  const tracked: Promise<void> = run.finally(() => {
    if (link.probe === tracked) link.probe = null;
  });
  link.probe = tracked;
  return tracked;
}

/** Ends a link: no more attempts, and its host or held forwards are closed. */
async function endLink(link: Link): Promise<void> {
  if (link.timer) clearTimeout(link.timer);
  link.timer = null;
  const { host, forwards, reverse } = link;
  link.host = null;
  link.forwards = null;
  link.reverse = null;
  await Promise.allSettled([host?.close(), forwards?.close(), reverse?.close()]);
}

function watchDrop(link: Link, host: SshStackHost): void {
  void host.dropped.then((forwards) => {
    if (connected !== link || link.host !== host) {
      // A host nobody holds any more: its forwards have no one to hand them to.
      void forwards.close();
      void host.reverse.close();
      return;
    }
    link.host = null;
    link.forwards = forwards;
    link.reverse = host.reverse;
    persistDebugLog('stack-link', 'dropped', {});
    setLinkState(link, {
      state: 'reconnecting',
      host: sshLocationLabel(link.location),
      since: Date.now(),
      attempts: 0,
      reason: null,
    });
    scheduleAttempt(link);
  });
}

function scheduleAttempt(link: Link): void {
  if (link.timer) clearTimeout(link.timer);
  const attempts = link.state.state === 'reconnecting' ? link.state.attempts : 0;
  link.timer = setTimeout(() => {
    link.timer = null;
    void attemptReconnect(link);
  }, reconnectDelayMs(attempts));
}

/** Runs one reconnect attempt for `link`, or waits for the one already running. */
function attemptReconnect(link: Link): Promise<void> {
  link.attempt ??= runAttempt(link).finally(() => {
    link.attempt = null;
  });
  return link.attempt;
}

async function runAttempt(link: Link): Promise<void> {
  if (connected !== link || link.state.state !== 'reconnecting') return;
  const { since, attempts } = link.state;
  persistDebugLog('stack-link', 'reconnect attempt', { attempt: attempts + 1 });
  let selection: SshStackSelection;
  try {
    selection = await connectSshStackLocation(link.location, link.deps, {
      ...(link.forwards ? { forwards: link.forwards } : {}),
      ...(link.reverse ? { reverse: link.reverse } : {}),
    });
  } catch (error) {
    selection = { ok: false, reason: 'connect_failed', message: errorText(error) };
  }

  // Closed or replaced while the attempt ran, or the stored location changed: the loop ends here.
  const now = readStackHostLocation();
  const unchanged = 'location' in now && now.location.kind === 'ssh' && locationKey(now.location) === link.key;
  if (connected !== link || !unchanged) {
    if (selection.ok) await selection.host.close();
    if (connected === link) {
      connected = null;
      await endLink(link);
      emitNoLink();
    }
    return;
  }

  if (selection.ok === true) {
    link.host = selection.host;
    link.forwards = null;
    link.reverse = null;
    persistDebugLog('stack-link', 'reconnected', { attempt: attempts + 1, ms: Date.now() - since });
    setLinkState(link, { state: 'open' });
    watchDrop(link, selection.host);
    void runProbe(link, selection.host);
    return;
  }
  if (stopsReconnecting(selection.reason, selection.hostError)) {
    persistDebugLog('stack-link', 'reconnect stopped', { attempt: attempts + 1, reason: selection.reason, ms: Date.now() - since });
    await endLink(link);
    setCallbackState(link, null);
    setLinkState(link, { state: 'stopped', host: sshLocationLabel(link.location), reason: selection.reason, message: selection.message });
    return;
  }
  setLinkState(link, { ...link.state, attempts: attempts + 1, reason: selection.reason });
  scheduleAttempt(link);
}

/** The connection to the SSH stack host; null for a local stack or before one is opened. */
export function getStackLinkState(): StackLinkState | null {
  return connected?.state ?? null;
}

/** Calls `listener` on each change of {@link getStackLinkState}; returns the unsubscribe. */
export function onStackLinkChange(listener: (state: StackLinkState | null) => void): () => void {
  linkListeners.add(listener);
  return () => linkListeners.delete(listener);
}

/**
 * Probes again when the last probe found Hermes not running, for the start flow once Hermes
 * answers. Waits for a probe already running first, and resolves once the new one is done.
 */
export async function recheckCallbacks(): Promise<void> {
  const link = connected;
  if (!link) return;
  await link.probe;
  if (connected === link && link.host && link.callbacks?.state === 'pending') await runProbe(link, link.host);
}

/**
 * While reconnecting, tries at once instead of waiting, and starts the backoff over. For the
 * system waking or unlocking, and the ready shell's **Try now**.
 */
export function reconnectStackHostNow(): void {
  const link = connected;
  if (!link || link.state.state !== 'reconnecting' || link.attempt) return;
  if (link.timer) clearTimeout(link.timer);
  link.timer = null;
  setLinkState(link, { ...link.state, attempts: 0 });
  void attemptReconnect(link);
}

export const defaultSelectionDeps = (): SshStackSelectionDeps => ({
  connect: async (target, check) => (await import('./sshConnection')).connectSsh(target, check),
  readKeyFile: (file) => fsp.readFile(file, 'utf8'),
  agentSocket: () =>
    process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined),
  openLink: async (key) => (await import('./link/stackLinkClient')).openStackLink(key),
  createHost: async (deps) => (await import('./sshStackHost')).createSshStackHost(deps),
  homeDir: os.homedir(),
  version: SOVEREIGN_AGENT_STACK_VERSION,
});

/** What {@link selectStackHost} found. */
export type StackHostSelectionResult =
  | { kind: 'local' }
  | { kind: 'ssh'; host: SshStackHost }
  | { kind: 'error'; message: string; selection?: Extract<SshStackSelection, { ok: false }> };

/**
 * Opens the stack host the stored location names (remote stack plan, phase 4d). The local
 * stack needs nothing opened. An SSH location connects once and keeps the host until the
 * connection closes or the location changes; a call while connecting waits for that attempt.
 * A host whose stack isn't at the pin isn't opened: the result says it needs an install or
 * upgrade, and nothing installs it from here.
 */
export async function selectStackHost(
  deps: SshStackSelectionDeps = defaultSelectionDeps()
): Promise<StackHostSelectionResult> {
  const read = readStackHostLocation();
  if (!('location' in read)) {
    await closeStackHost();
    return { kind: 'error', message: read.error };
  }
  const { location } = read;
  if (location.kind === 'local') {
    await closeStackHost();
    return { kind: 'local' };
  }
  const key = locationKey(location);
  if (connected?.key === key) {
    const link = connected;
    if (link.host) return { kind: 'ssh', host: link.host };
    if (link.state.state === 'reconnecting') {
      // Try now rather than wait out the backoff, and answer with what the attempt found.
      reconnectStackHostNow();
      await link.attempt;
      if (connected === link && link.host) return { kind: 'ssh', host: link.host };
      if (connected === link && link.state.state === 'reconnecting') {
        // The start-up screen keeps this until Try again, so it doesn't promise to clear itself.
        return {
          kind: 'error',
          message: `${APP_NAME} lost its connection to the agent stack on ${sshLocationLabel(location)} and couldn't reconnect yet. Try again once that computer is reachable.`,
        };
      }
      return selectStackHost(deps);
    }
  }
  await closeStackHost();
  if (connecting?.key !== key) {
    const promise = connectSshStackLocation(location, deps);
    connecting = { key, promise };
    void promise.finally(() => {
      if (connecting?.promise === promise) connecting = null;
    });
  }
  const selection: SshStackSelection = await connecting!.promise;
  if (selection.ok === false) return { kind: 'error', message: selection.message, selection };
  // The location may have changed while connecting; a host for an old one isn't kept.
  const now = readStackHostLocation();
  if (!('location' in now) || now.location.kind !== 'ssh' || locationKey(now.location) !== key) {
    await selection.host.close();
    return selectStackHost(deps);
  }
  if (connected?.host !== selection.host) {
    const link: Link = {
      key,
      location,
      deps,
      host: selection.host,
      forwards: null,
      reverse: null,
      state: { state: 'open' },
      timer: null,
      attempt: null,
      callbacks: null,
      probe: null,
    };
    connected = link;
    setLinkState(link, { state: 'open' });
    watchDrop(link, selection.host);
    void runProbe(link, selection.host);
  }
  return { kind: 'ssh', host: selection.host };
}

/** Closes the open SSH host, if any, and ends a reconnect loop. */
export async function closeStackHost(): Promise<void> {
  const open = connected;
  connected = null;
  if (!open) return;
  await endLink(open);
  emitNoLink();
}

/**
 * The open SSH host when the stored location names one, null when the stack runs here. Throws
 * {@link StackHostNotConnected} when the stack is elsewhere and no connection is open yet, so
 * nothing falls back to the stack on this computer.
 */
export function connectedSshStackHost(): SshStackHost | null {
  const read = readStackHostLocation();
  if (!('location' in read)) throw new StackHostNotConnected(read.error);
  if (read.location.kind === 'local') return null;
  if (connected?.key === locationKey(read.location)) {
    if (connected.host) return connected.host;
    const state = connected.state;
    throw new StackHostNotConnected(state.state === 'stopped' ? state.message : gapMessage(sshLocationLabel(read.location)));
  }
  throw new StackHostNotConnected(`The agent stack is on another computer, and ${APP_NAME} isn't connected to it yet.`);
}

/**
 * Endpoints of the stack this session talks to. Locally they need no stack folder, so they work
 * before the stack is installed. On an SSH host each call goes to the open host, and throws
 * {@link StackHostNotConnected} until it is open.
 */
export function getStackEndpoints(): StackEndpoints {
  if (!isRemoteStackLocation()) return localStackEndpoints(getStoredAssistantPorts);
  return {
    port: (key) => connectedSshStackHost()!.endpoints.port(key),
    url: (key, urlPath) => connectedSshStackHost()!.endpoints.url(key, urlPath),
    portUrl: (stackPort, urlPath, hostname) => connectedSshStackHost()!.endpoints.portUrl(stackPort, urlPath, hostname),
  };
}

/**
 * Files of the stack in the folder `stackRoot`, for code that already holds the folder it is
 * setting up. Other callers use {@link getStackFiles}.
 */
export function stackFilesAt(stackRoot: string): StackFiles {
  return localStackFiles({ stackRoot, userContentRoot: () => resolveAssistantUserContentRoot(stackRoot) });
}

function filesAt(): StackFiles {
  const ssh = connectedSshStackHost();
  return ssh ? ssh.files : stackFilesAt(resolveActiveAssistantRoot());
}

/**
 * Files of the stack this session talks to. The stack is looked up on each call, so the object
 * can be kept; before the local stack is installed it is the managed install's folder, where
 * reads find nothing. On an SSH host the calls go over SFTP, and throw
 * {@link StackHostNotConnected} until the host is open.
 */
export function getStackFiles(): StackFiles {
  return {
    readText: async (location, relPath) => filesAt().readText(location, relPath),
    writeText: async (location, relPath, contents, options) =>
      filesAt().writeText(location, relPath, contents, options),
    writeBytes: async (location, relPath, data, options) => filesAt().writeBytes(location, relPath, data, options),
    exists: async (location, relPath) => filesAt().exists(location, relPath),
    stat: async (location, relPath) => filesAt().stat(location, relPath),
    realpath: async (location, relPath) => filesAt().realpath(location, relPath),
    list: async (location, relPath) => filesAt().list(location, relPath),
    mkdir: async (location, relPath, options) => filesAt().mkdir(location, relPath, options),
    rename: async (location, from, to) => filesAt().rename(location, from, to),
    remove: async (location, relPath) => filesAt().remove(location, relPath),
  };
}
