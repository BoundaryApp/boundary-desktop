import { broadcast } from '../../windows';
import { meetsLevel, type TrustLevel } from '../../../../shared/types/confidential';
import type { HermesHeldTurn, HermesRunningTurn } from '../../../../shared/types/hermesChat';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { distinctIds } from './hermesSessionIds';
import { admittedTurns } from './workloadScheduler';

// The one registry of chat turns, by request id. A turn is held here from the moment its send
// reaches main, with the controller that stops it, and listed once it begins (its chat is
// resolved and it is about to be submitted or held). A turn outlives the chat screen that
// started it (leaving the chat detaches the runtime but leaves the turn running), and any
// window can stop it (decision D4), so every window learns about listed turns from here: the
// working dot in lists and the "still working" line when a chat is reopened mid-turn.
// A stopped turn stays listed until its task ends, so windows see it wind down.

/** A turn's entry. `openTurn` returns it, and the turn's task ends it with `endRunningTurn`. */
export interface ChatTurn {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  /** Every id the turn's chat goes by, without repeats. */
  sessionIds: string[];
  /** The time the turn's end event carried, which also ends its turn window. */
  endedAt?: number;
  /** Set once the turn begins: what windows are told about it. */
  listed: HermesRunningTurn | null;
  /** Requests of this turn waiting at the router's gate. */
  gateWaits?: number;
}

const turns = new Map<string, ChatTurn>();
/** The tool each running turn started last, by request id (ADR 0028 §7's busy check). */
const lastTools = new Map<string, string>();
const stopWatching = new Map<string, () => void>();
/**
 * The pool floor a private chat's last send was planned at, by session. A running turn keeps the
 * chain it was sent with, so this is its floor even if the project allows a lower one since.
 */
const sentPoolFloors = new Map<string, TrustLevel>();
/**
 * How long after its turn a chat can still send requests: Hermes titles the chat and reviews its
 * memory then, and caps those calls at 600 s.
 */
const LATE_CALLS_MS = 600_000;
const RECENT_SENDER_LIMIT = 500;
/** Chats that sent lately, with the router key their requests carry, oldest send or turn end first. */
const recentSenders = new Map<string, { routerKey: string; until: number }>();
const endedListeners = new Set<() => void>();
/** Agents being deleted: they take no new turns. */
const held = new Set<string>();
const stoppedListeners = new Set<(requestId: string) => void>();

/** Called with a turn's request id each time one is stopped. Returns the unsubscribe. */
export function onTurnStopped(listener: (requestId: string) => void): () => void {
  stoppedListeners.add(listener);
  return () => stoppedListeners.delete(listener);
}

function stopTurn(requestId: string, turn: ChatTurn, reason?: unknown): void {
  turn.controller.abort(reason);
  for (const listener of [...stoppedListeners]) listener(requestId);
}

/**
 * Note the floor a send for `sessionId` was planned at. While a turn of that session runs, its
 * chain stays in use, so a later send (a queued prompt, say) can only raise the note, not lower it.
 */
export function notePoolFloorSent(sessionId: string, floor: TrustLevel): void {
  const before = sentPoolFloors.get(sessionId);
  const turnRunning = listSubmittedTurns().some((turn) => turn.sessionIds.includes(sessionId));
  sentPoolFloors.set(sessionId, before && turnRunning && meetsLevel(before, floor) ? before : floor);
}

export function poolFloorSent(sessionId: string): TrustLevel | undefined {
  return sentPoolFloors.get(sessionId);
}

function setRecentSender(chatId: string, routerKey: string): void {
  recentSenders.delete(chatId);
  recentSenders.set(chatId, { routerKey, until: Date.now() + LATE_CALLS_MS });
}

/**
 * Note that `chatId` sent under `routerKey`. Kept until ten minutes after its turn ends, apart
 * from the chain the router has for the key, which a branch or its parent can replace.
 */
export function noteChatSent(chatId: string, routerKey: string): void {
  setRecentSender(chatId, routerKey);
  const running = new Set(listSubmittedTurns().flatMap((turn) => turn.sessionIds));
  for (const [id, { until }] of recentSenders) {
    if (running.has(id)) continue;
    if (until <= Date.now() || recentSenders.size > RECENT_SENDER_LIMIT) recentSenders.delete(id);
  }
}

/** The chat's requests carry another key from now on, because its session was replaced. */
export function forgetChatSent(chatId: string): void {
  recentSenders.delete(chatId);
}

/** Chats whose send under `routerKey`, or its turn's end, is less than ten minutes ago. */
export function recentChatsFor(routerKey: string): string[] {
  const now = Date.now();
  return [...recentSenders].flatMap(([id, sent]) => (sent.routerKey === routerKey && sent.until > now ? [id] : []));
}

/** Stored sends that wait without a turn yet, as `heldSends.ts` lists them. */
let storedHeld: () => HermesRunningTurn[] = () => [];

export function setStoredHeldSource(source: () => HermesRunningTurn[]): void {
  storedHeld = source;
}

/** What windows show: every listed turn, and each stored send that will become one. */
export function listWindowTurns(): HermesRunningTurn[] {
  return [...listRunningTurns(), ...storedHeld().filter((stored) => !turns.get(stored.requestId)?.listed)];
}

export function broadcastRunning(): void {
  broadcast('hermes-chat:running', listWindowTurns());
}

/** Where a held turn stands, kept on its listing for a window that opens its chat later. */
export function noteTurnHeld(requestId: string, held: HermesHeldTurn): void {
  const turn = turns.get(requestId);
  if (turn?.listed?.admission !== 'held') return;
  turn.listed = { ...turn.listed, held };
  broadcastRunning();
}

/**
 * The router's gate made a request with `sessionKey` wait, or let it go. Title and memory calls
 * carry a chat's key after its turn has ended, so a key with no submitted turn is ignored.
 */
export function noteTurnGateWait(sessionKey: string, waiting: boolean, keyOf: (sessionId: string) => string): void {
  let changed = false;
  for (const turn of turns.values()) {
    const { listed } = turn;
    if (!listed || listed.admission === 'held' || !turn.sessionIds.some((id) => keyOf(id) === sessionKey)) continue;
    const before = turn.gateWaits ?? 0;
    turn.gateWaits = Math.max(0, before + (waiting ? 1 : -1));
    if (before > 0 === turn.gateWaits > 0) continue;
    const { atGate: _atGate, ...rest } = listed;
    turn.listed = turn.gateWaits > 0 ? { ...rest, atGate: true } : rest;
    changed = true;
  }
  if (changed) broadcastRunning();
}

/**
 * Hold a turn from the moment its send reaches main. A send under an id already held replaces
 * that turn, which is stopped. Not listed until `beginRunningTurn`.
 */
export function openTurn(requestId: string, sessionIds: ReadonlyArray<string | null | undefined>): ChatTurn {
  const existing = turns.get(requestId);
  if (existing) {
    stopTurn(requestId, existing);
    endRunningTurn(requestId, existing);
  }
  const controller = new AbortController();
  const turn: ChatTurn = { controller, signal: controller.signal, sessionIds: distinctIds(sessionIds), listed: null };
  turns.set(requestId, turn);
  return turn;
}

/**
 * List a turn for every window, under every id its chat goes by. Opens it if it isn't open yet. A
 * turn that waits in line is listed as `held`, and again as `running` once it is about to submit:
 * its chat may go by other ids by then. Kept apart from an approval wait, which the run button
 * calls held.
 */
export function beginRunningTurn(
  requestId: string,
  sessionIds: Array<string | null | undefined>,
  agentSlug: string | null,
  admission?: 'held' | 'running',
  posted = false
): void {
  const ids = distinctIds(sessionIds);
  if (ids.length === 0) return;
  const turn = turns.get(requestId) ?? openTurn(requestId, ids);
  turn.sessionIds = ids;
  if (turn.listed) forgetTools(requestId);
  turn.gateWaits = 0;
  turn.listed = {
    requestId,
    sessionIds: turn.sessionIds,
    agentSlug,
    startedAt: new Date().toISOString(),
    ...(admission ? { admission } : {}),
    ...(posted ? { posted: true as const } : {}),
  };
  watchTurn(requestId, turn.sessionIds);
  broadcastRunning();
}

/**
 * Stop each turn that `match` names, by request id or by any id of its chat, with `reason` on its
 * signal so the turn can note how its reply ended. A turn already stopped is left alone. Returns
 * how many were stopped. Stopped turns stay listed until their task ends.
 */
export function abortTurn(match: { requestId?: string; sessionId?: string }, reason: unknown): number {
  let stopped = 0;
  for (const [requestId, turn] of turns) {
    if (turn.signal.aborted) continue;
    const named = requestId === match.requestId || Boolean(match.sessionId && turn.sessionIds.includes(match.sessionId));
    if (!named) continue;
    stopTurn(requestId, turn, reason);
    stopped += 1;
  }
  return stopped;
}

/** Whether a send under this request id is being handled: opened, and its task not ended. */
export function hasTurn(requestId: string): boolean {
  return turns.has(requestId);
}

/** Keeps an agent from taking new turns, until the returned release is called. */
export function holdAgent(slug: string): () => void {
  held.add(slug);
  return () => void held.delete(slug);
}

export function agentHeld(slug: string): boolean {
  return held.has(slug);
}

/**
 * Stops every turn the agent is running and every turn in the given chats, held or listed, then
 * waits for them to end, for at most `timeoutMs`.
 */
export async function stopTurnsOf(agentSlug: string, sessionIds: readonly string[], timeoutMs: number): Promise<void> {
  const stopping = [...turns].filter(
    ([, turn]) => turn.listed?.agentSlug === agentSlug || turn.sessionIds.some((id) => sessionIds.includes(id))
  );
  const allEnded = () => stopping.every(([requestId, turn]) => turns.get(requestId) !== turn);
  for (const [requestId, turn] of stopping) if (!turn.signal.aborted) stopTurn(requestId, turn, 'stopped');
  if (allEnded()) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      endedListeners.delete(check);
      resolve();
    };
    const check = () => {
      if (allEnded()) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    endedListeners.add(check);
  });
}

/**
 * Resolves once no turn of these chat ids is held or listed, or `signal` aborts. A caller that then
 * opens its own turn without awaiting anything more lets no other turn get in between.
 */
export async function whenChatIdle(sessionIds: readonly string[], signal: AbortSignal): Promise<void> {
  const busy = () => [...turns.values()].some((turn) => turn.sessionIds.some((id) => sessionIds.includes(id)));
  // A loop: a turn can open between one ending and this resuming.
  while (!signal.aborted && busy()) {
    await new Promise<void>((resolve) => {
      const finish = () => {
        endedListeners.delete(check);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const check = () => {
        if (!busy()) finish();
      };
      endedListeners.add(check);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}

/**
 * The time a finished turn's end event carries. Kept on the turn too, so its window ends at the
 * same instant and a reply stamped with it falls inside that window.
 */
export function markEnded(requestId: string): number {
  const endedAt = Date.now();
  const turn = turns.get(requestId);
  if (turn) turn.endedAt = endedAt;
  return endedAt;
}

/** Events that show a turn is going: its model is answering, or one of its tools is. */
const PROGRESS_EVENTS = ['message.delta', 'reasoning.delta', 'tool.start', 'tool.complete'] as const;

/**
 * The router knows a request by its chat's key only, so a title or memory call that waits marks
 * the chat's running turn. The turn's own progress takes the mark off.
 */
function noteTurnProgress(requestId: string): void {
  const turn = turns.get(requestId);
  if (!turn?.listed?.atGate) return;
  turn.gateWaits = 0;
  const { atGate: _atGate, ...rest } = turn.listed;
  turn.listed = rest;
  broadcastRunning();
}

function watchTurn(requestId: string, sessionIds: readonly string[]): void {
  try {
    const stops = PROGRESS_EVENTS.map((type) =>
      getHermesGatewaySession().on(type, (event) => {
        if (!event.session_id || !sessionIds.includes(event.session_id)) return;
        noteTurnProgress(requestId);
        if (type !== 'tool.start') return;
        const name = (event.payload as { name?: unknown } | undefined)?.name;
        if (typeof name === 'string') lastTools.set(requestId, name);
      })
    );
    stopWatching.set(requestId, () => stops.forEach((stop) => stop()));
  } catch {
    /* no gateway yet: the busy check still asks the coding agent itself */
  }
}

function forgetTools(requestId: string): void {
  stopWatching.get(requestId)?.();
  stopWatching.delete(requestId);
  lastTools.delete(requestId);
}

/**
 * The turn has ended: drop it and tell windows if it was listed. Given the turn its task holds,
 * a turn that has since replaced it under the same id is left alone.
 */
export function endRunningTurn(requestId: string, turn?: ChatTurn): void {
  const current = turns.get(requestId);
  if (!current || (turn && turn !== current)) return;
  turns.delete(requestId);
  for (const listener of [...endedListeners]) listener();
  if (!current.listed) return;
  forgetTools(requestId);
  // A held turn sent nothing, so what is noted for its chat belongs to another turn.
  for (const id of current.listed.admission === 'held' ? [] : current.sessionIds) {
    sentPoolFloors.delete(id);
    const sent = recentSenders.get(id);
    if (sent) setRecentSender(id, sent.routerKey);
  }
  broadcastRunning();
}

/** The last tool each running turn started, for turns that started one. */
export function runningTurnToolNames(): string[] {
  return listRunningTurns().flatMap(({ requestId }) => {
    const name = lastTools.get(requestId);
    return name ? [name] : [];
  });
}

/**
 * Submitted turns by request id, and whether each was stopped (it stays listed while it winds
 * down). A held turn has called no tool, so nothing asked now can be its own.
 */
export function runningTurnStates(): Array<{ requestId: string; stopped: boolean }> {
  return [...turns].flatMap(([requestId, turn]) =>
    turn.listed && turn.listed.admission !== 'held' ? [{ requestId, stopped: turn.signal.aborted }] : []
  );
}

/** Every listed turn, held ones included. */
export function listRunningTurns(): HermesRunningTurn[] {
  return [...turns.values()].flatMap((turn) => (turn.listed ? [turn.listed] : []));
}

/** Listed turns that aren't waiting in line. */
export function listSubmittedTurns(): HermesRunningTurn[] {
  return listRunningTurns().filter((turn) => turn.admission !== 'held');
}

/**
 * Every id of the chats a reply runs in, or is starting in: a turn counts from its check of the
 * chat's project and model, before it is listed. A held turn doesn't, since it checks again.
 */
export function busyChatIds(): string[] {
  return [...listSubmittedTurns(), ...admittedTurns()].flatMap((turn) => turn.sessionIds);
}

/** Drops every turn without stopping it, as discarding the module would. */
export function resetRunningTurnsForTests(): void {
  for (const requestId of [...stopWatching.keys()]) forgetTools(requestId);
  turns.clear();
  held.clear();
  sentPoolFloors.clear();
  recentSenders.clear();
}
