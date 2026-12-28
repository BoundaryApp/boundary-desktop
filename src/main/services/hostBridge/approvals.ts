import { randomUUID } from 'node:crypto';
import type {
  HostBridgeApprovalChoice,
  HostBridgeApprovalEvent,
} from '../../../shared/types/hostBridge';
import type { IpcEventArgs } from '../../ipc';
import { APPROVAL_TIMEOUT_MS } from './callTimeouts';

/**
 * Approvals that Boundary raises for host-bridge calls (ADR 0027 §7). Unlike Hermes's own
 * approvals, these start in main: the card shows Boundary's reading of the call, and the answer
 * never travels through Hermes.
 *
 * A request nobody answers is denied after `APPROVAL_TIMEOUT_MS`, inside the MCP call timeout
 * Boundary sets in Hermes (`callTimeouts.ts`), so Hermes hears "denied" rather than a timeout.
 *
 * Stop settles them too. Hermes sends no chat id with an MCP call (CR 0054 R2), so a request is
 * tied to every chat turn running when it arrives, and stopping any of those turns settles it
 * as `stopped`. A request that arrives once every running turn was stopped, or shortly after the
 * last one ended on a stop, is settled `stopped` without a card: it can only be the stopped
 * turn's call landing late. Requests asked while no turn ran (a scheduled job) are left alone.
 */

/** How long after a stop a request with no turn running still counts as the stopped turn's. */
export const STOPPED_GRACE_MS = 10_000;

export const HOST_BRIDGE_APPROVAL_CHANNEL = 'host-bridge:approval';
export const HOST_BRIDGE_APPROVAL_CLEARED_CHANNEL = 'host-bridge:approval-cleared';

export type ApprovalOutcome = HostBridgeApprovalChoice | 'timeout' | 'stopped';

/** A chat turn main holds, by request id, and whether it was stopped. */
export interface ApprovalTurn {
  requestId: string;
  stopped: boolean;
}

type ApprovalChannel = typeof HOST_BRIDGE_APPROVAL_CHANNEL | typeof HOST_BRIDGE_APPROVAL_CLEARED_CHANNEL;
type Send = <C extends ApprovalChannel>(channel: C, ...args: IpcEventArgs<C>) => void;

interface Pending {
  event: HostBridgeApprovalEvent;
  resolve: (outcome: ApprovalOutcome) => void;
  timer: NodeJS.Timeout;
  /** Request ids of the turns that were running, and not stopped, when the request arrived. */
  turns: readonly string[];
}

const pending = new Map<string, Pending>();
/** Calls asking the user outside a card, with the turns they are tied to. */
const watches = new Set<{ turns: readonly string[]; stopped: boolean; listeners: Set<() => void> }>();
let send: Send = () => {
  /* no window to tell until main sets the sender */
};
let runningTurns: () => ApprovalTurn[] = () => [];
let lastStopAt = Number.NEGATIVE_INFINITY;

/** Main wires this to a broadcast over every window's webContents. */
export function setHostBridgeApprovalSender(sender: Send): void {
  send = sender;
}

/** Main wires this to the chat turns it holds. */
export function setHostBridgeApprovalTurns(source: () => ApprovalTurn[]): void {
  runningTurns = source;
}

export function requestHostBridgeApproval(
  request: Omit<HostBridgeApprovalEvent, 'id' | 'expiresAt' | 'choices'>,
  timeoutMs = APPROVAL_TIMEOUT_MS
): Promise<ApprovalOutcome> {
  const event: HostBridgeApprovalEvent = {
    ...request,
    id: randomUUID(),
    // No "Always allow" for calls that must ask every time (they carry no alwaysDescription).
    choices: request.alwaysDescription ? ['allow', 'always', 'deny'] : ['allow', 'deny'],
    expiresAt: Date.now() + timeoutMs,
  };
  const turns = turnsOfNewRequest();
  if (turns === 'stopped') return Promise.resolve('stopped');
  return new Promise((resolve) => {
    const timer = setTimeout(() => settle(event.id, 'timeout'), timeoutMs);
    timer.unref?.();
    pending.set(event.id, { event, resolve, timer, turns });
    send(HOST_BRIDGE_APPROVAL_CHANNEL, event);
  });
}

/** The turns a request arriving now is tied to, or `stopped` when it can only be a stopped turn's. */
function turnsOfNewRequest(): readonly string[] | 'stopped' {
  const held = runningTurns();
  const turns = held.filter((turn) => !turn.stopped).map((turn) => turn.requestId);
  const fromStoppedTurn =
    turns.length === 0 && (held.length > 0 || Date.now() - lastStopAt < STOPPED_GRACE_MS);
  return fromStoppedTurn ? 'stopped' : turns;
}

export interface HostBridgeStopWatch {
  /** True once a turn the call is tied to was stopped. */
  stopped(): boolean;
  /** Calls `listener` once when a tied turn is stopped (at once if one already was); returns a way to unhook it. */
  onStop(listener: () => void): () => void;
  end(): void;
}

/**
 * Ties a call that asks the user outside a card (the native Save dialog, which main can't close)
 * to the turns running now, the way a card is. `stopped()` turns true when any of them is
 * stopped, and is true from the start for a call that can only be a stopped turn's.
 */
export function watchHostBridgeStop(): HostBridgeStopWatch {
  const turns = turnsOfNewRequest();
  const watch = {
    turns: turns === 'stopped' ? [] : turns,
    stopped: turns === 'stopped',
    listeners: new Set<() => void>(),
  };
  watches.add(watch);
  return {
    stopped: () => watch.stopped,
    onStop: (listener) => {
      if (watch.stopped) {
        listener();
        return () => undefined;
      }
      watch.listeners.add(listener);
      return () => {
        watch.listeners.delete(listener);
      };
    },
    end: () => {
      watches.delete(watch);
    },
  };
}

function settle(id: string, outcome: ApprovalOutcome): boolean {
  const entry = pending.get(id);
  if (!entry) return false;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.resolve(outcome);
  send(HOST_BRIDGE_APPROVAL_CLEARED_CHANNEL, { id });
  return true;
}

export function respondToHostBridgeApproval(id: string, choice: HostBridgeApprovalChoice): boolean {
  const entry = pending.get(id);
  if (!entry || !entry.event.choices.includes(choice)) return false;
  return settle(id, choice);
}

/** For a renderer that mounts after the request went out. */
export function listPendingHostBridgeApprovals(): HostBridgeApprovalEvent[] {
  return [...pending.values()].map((entry) => entry.event);
}

/** A chat turn was stopped: settle every request it may have made as `stopped`. */
export function stopHostBridgeApprovalsForTurn(requestId: string): void {
  lastStopAt = Date.now();
  for (const watch of watches) {
    if (!watch.turns.includes(requestId)) continue;
    watch.stopped = true;
    for (const listener of [...watch.listeners]) listener();
    watch.listeners.clear();
  }
  for (const [id, entry] of [...pending]) {
    if (entry.turns.includes(requestId)) settle(id, 'stopped');
  }
}

/** Deny everything outstanding (bridge stopping). */
export function denyAllHostBridgeApprovals(): void {
  for (const id of [...pending.keys()]) settle(id, 'deny');
}

/** Forgets the last stop and the turn source, as a fresh import would. */
export function resetHostBridgeApprovalsForTests(): void {
  denyAllHostBridgeApprovals();
  watches.clear();
  runningTurns = () => [];
  lastStopAt = Number.NEGATIVE_INFINITY;
}
