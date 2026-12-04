import type { Duplex } from 'node:stream';
import { MessageChannelMain, utilityProcess, type UtilityProcess } from 'electron';
import { persistDebugLog } from '../../../host/log';
import { stopUtilityProcess } from '../../../host/processes';
import { APP_NAME } from '../../../../shared/buildIdentity';
import {
  LINK_CONNECT_TIMEOUT_MS,
  type LinkPort,
  type LinkToMain,
  type MainToLink,
} from '@boundary/circles/shared';
import { linkFailureReason, StackLinkError } from './linkErrors';
import { LINK_ENTRY } from './linkEntry';
import { portDuplex } from './portDuplex';
import { loadStackLinkKey } from './stackLinkKey';

/**
 * Main's side of the link process: forks it on the first open, opens one `MessageChannelMain`
 * port pair per link and hands ssh2 a Duplex on one end. No TCP listener is involved. The seed
 * goes to the process in `stack-link-open` and is never logged; log lines carry reason codes,
 * DHT error codes, timings and byte counts only.
 */

const TAG = 'stack-link';

/** With no open link for this long the process is asked to stop. */
export const LINK_IDLE_EXIT_MS = 60_000;
/** A process that hasn't exited this long after `stack-link-stop` is killed. */
const STOP_KILL_MS = 5_000;
/** The process's own connect limit plus this, and main gives up on an open. */
const OPEN_GRACE_MS = 5_000;
/**
 * HyperDHT allows one holepunch through a randomized NAT per 20 s in a DHT instance, and the link
 * process is one instance. An open inside that window, with no relay, fails at once with
 * `HOLEPUNCH_ABORTED` (hyperdht `lib/connect.js`, `randomPunchInterval` in `index.js`). A check
 * followed by a switch opens two links seconds apart, so the second open waits this long and
 * tries again.
 */
export const RANDOM_PUNCH_WAIT_MS = 21_000;
/**
 * The listener has the same limit, and hyperdht reports its refusal as `HOLEPUNCH_ABORTED` too.
 * A client that quits mid-connect leaves the listener probing for about 35 s (`_randomProbes` in
 * `lib/holepuncher.js`) before its own 20 s window starts, so three waits cover about 55 s.
 */
export const RANDOM_PUNCH_RETRIES = 3;
const RATE_LIMITED_CODE = 'HOLEPUNCH_ABORTED';

/** The part of a `UtilityProcess` the client uses. */
export interface LinkChild {
  readonly pid?: number;
  postMessage(message: MainToLink, transfer?: unknown[]): void;
  on(event: 'message', fn: (message: LinkToMain) => void): unknown;
  once(event: 'exit', fn: (code: number | null) => void): unknown;
  kill(): boolean;
}

export interface StackLinkClientDeps {
  fork(): LinkChild;
  channel(): { port1: LinkPort; port2: LinkPort };
  key(): Promise<{ seed: Buffer }>;
  now(): number;
}

const defaultDeps: StackLinkClientDeps = {
  fork: () =>
    utilityProcess.fork(LINK_ENTRY, [], { serviceName: `${APP_NAME} Stack Link` }) as unknown as LinkChild,
  channel: () => {
    const { port1, port2 } = new MessageChannelMain();
    return { port1: port1 as unknown as LinkPort, port2: port2 as unknown as LinkPort };
  },
  key: loadStackLinkKey,
  now: () => Date.now(),
};

interface PendingOpen {
  resolve(duplex: Duplex): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  port1: LinkPort;
}

let child: LinkChild | null = null;
let nextId = 1;
const pending = new Map<number, PendingOpen>();
const links = new Map<number, Duplex>();
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let stopping: Promise<void> | null = null;
let shutDown = false;

function post(message: MainToLink, transfer?: unknown[]): void {
  try {
    child?.postMessage(message, transfer);
  } catch {
    // The process is gone; its exit handler cleans up.
  }
}

function clearIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function armIdle(): void {
  clearIdle();
  if (!child || pending.size > 0 || links.size > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size > 0 || links.size > 0) return;
    persistDebugLog(TAG, 'idle stop', {});
    void stopChild();
  }, LINK_IDLE_EXIT_MS);
}

function stopChild(): Promise<void> {
  const proc = child;
  if (!proc) return Promise.resolve();
  clearIdle();
  stopping ??= stopUtilityProcess(proc as unknown as UtilityProcess, () => post({ type: 'stack-link-stop' }), STOP_KILL_MS).finally(
    () => {
      // A kill resolves the stop before `exit` arrives; the process is gone either way.
      if (child === proc) onExit(proc, null);
      stopping = null;
    }
  );
  return stopping;
}

function onMessage(message: LinkToMain): void {
  switch (message.type) {
    case 'stack-link-opened': {
      const open = pending.get(message.id);
      if (!open) return; // main gave up on this id
      pending.delete(message.id);
      clearTimeout(open.timer);
      persistDebugLog(TAG, 'opened', { ms: message.ms });
      const duplex = portDuplex(open.port1);
      links.set(message.id, duplex);
      duplex.once('close', () => {
        // The child already closed its side if it reported `stack-link-closed`.
        if (links.delete(message.id)) post({ type: 'stack-link-close', id: message.id });
        armIdle();
      });
      open.resolve(duplex);
      return;
    }
    case 'stack-link-failed': {
      const open = pending.get(message.id);
      if (!open) return;
      pending.delete(message.id);
      clearTimeout(open.timer);
      const reason = linkFailureReason(message.code);
      persistDebugLog(TAG, 'failed', { code: message.code, reason, ms: message.ms });
      open.port1.close();
      open.reject(new StackLinkError(reason, message.code));
      armIdle();
      return;
    }
    case 'stack-link-closed':
      persistDebugLog(TAG, 'closed', { sent: message.sent, received: message.received });
      links.delete(message.id);
      armIdle();
      return;
    case 'stack-link-ready':
      if (message.addonsMissing.length > 0) persistDebugLog(TAG, 'native addons missing', { addons: message.addonsMissing });
      return;
    default:
      // The process also posts the shared network-process messages. An uncaught error is logged
      // by kind and name only; its message and stack can quote a host or key.
      reportProcessLog(message as unknown as { type?: unknown; message?: unknown; data?: Record<string, unknown> });
  }
}

function reportProcessLog(message: { type?: unknown; message?: unknown; data?: Record<string, unknown> }): void {
  if (message.type !== 'log' || message.message !== 'uncaught error') return;
  const { kind, name } = message.data ?? {};
  persistDebugLog(TAG, 'process error', {
    kind: typeof kind === 'string' ? kind : null,
    name: typeof name === 'string' ? name : null,
  });
}

function onExit(proc: LinkChild, code: number | null): void {
  if (child !== proc) return;
  child = null;
  clearIdle();
  persistDebugLog(TAG, 'exited', { code });
  for (const [id, open] of [...pending]) {
    pending.delete(id);
    clearTimeout(open.timer);
    open.port1.close();
    open.reject(new StackLinkError('listener_unreachable', 'LINK_PROCESS_EXITED'));
  }
  for (const [id, duplex] of [...links]) {
    links.delete(id);
    duplex.destroy(Object.assign(new Error('The link process exited'), { code: 'LINK_PROCESS_EXITED' }));
  }
}

function ensureChild(deps: StackLinkClientDeps): LinkChild {
  if (child) return child;
  const proc = deps.fork();
  child = proc;
  persistDebugLog(TAG, 'forked', { pid: proc.pid ?? null });
  proc.on('message', onMessage);
  proc.once('exit', (code) => onExit(proc, code));
  return proc;
}

/**
 * Opens a link to the stack listener with this public key and resolves a Duplex for ssh2.
 * Rejects with a StackLinkError (`listener_not_found`, `listener_unreachable` or
 * `listener_refused`); a StackLinkKeyError from the key store passes through unchanged. A link
 * whose process exits errors with code `LINK_PROCESS_EXITED`. An open refused by HyperDHT's
 * random-punch limit is tried again after `RANDOM_PUNCH_WAIT_MS`, up to `RANDOM_PUNCH_RETRIES`
 * times.
 */
export async function openStackLink(listenerKey: string, deps: StackLinkClientDeps = defaultDeps): Promise<Duplex> {
  if (shutDown) throw refusedOpen();
  const { seed } = await deps.key();
  for (let attempt = 1; ; attempt++) {
    try {
      return await openOnce(listenerKey, seed, deps);
    } catch (error) {
      if (!(error instanceof StackLinkError) || error.code !== RATE_LIMITED_CODE) throw error;
      if (attempt > RANDOM_PUNCH_RETRIES) throw error;
      persistDebugLog(TAG, 'retry after punch limit', { attempt, waitMs: RANDOM_PUNCH_WAIT_MS });
      await new Promise((resolve) => setTimeout(resolve, RANDOM_PUNCH_WAIT_MS));
      if (shutDown) throw refusedOpen();
    }
  }
}

function refusedOpen(): StackLinkError {
  return new StackLinkError('listener_unreachable', 'SHUTDOWN');
}

async function openOnce(listenerKey: string, seed: Buffer, deps: StackLinkClientDeps): Promise<Duplex> {
  while (stopping) await stopping;
  if (shutDown) throw refusedOpen();
  const proc = ensureChild(deps);
  clearIdle();
  const id = nextId++;
  const { port1, port2 } = deps.channel();
  const startedAt = deps.now();
  return new Promise<Duplex>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      persistDebugLog(TAG, 'failed', { code: 'TIMEOUT', reason: 'listener_unreachable', ms: deps.now() - startedAt });
      post({ type: 'stack-link-close', id });
      port1.close();
      reject(new StackLinkError('listener_unreachable', 'TIMEOUT'));
      armIdle();
    }, LINK_CONNECT_TIMEOUT_MS + OPEN_GRACE_MS);
    pending.set(id, { resolve, reject, timer, port1 });
    try {
      proc.postMessage({ type: 'stack-link-open', id, listenerKey, seed: seed.toString('hex') }, [port2]);
    } catch {
      clearTimeout(timer);
      pending.delete(id);
      port1.close();
      reject(new StackLinkError('listener_unreachable', 'LINK_PROCESS_EXITED'));
      armIdle();
    }
  });
}

/** Stops the link process, if one is running, and refuses later opens. Called on app quit. */
export async function stopStackLink(): Promise<void> {
  shutDown = true;
  await stopChild();
}
