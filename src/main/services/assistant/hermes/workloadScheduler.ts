import type { HermesHeldTurn } from '../../../../shared/types/hermesChat';
import { persistDebugLog } from '../../../persistDebugLog';

// One waiting line for turns (workload scheduling plan, Phase 1). A send takes its place when it
// reaches main and keeps it until its turn ends. It waits here, before `prompt.submit`, for one of
// three reasons:
//
// - Its local model server is full. A local server answers only as many requests at once as it has
//   parallel slots; the rest wait in its queue, where Hermes's stale timer runs and the waiting
//   request evicts the running chat's prompt cache. Servers are keyed by origin: two models on one
//   server share its slots.
// - It needs another model than the one Hermes uses. Applying that can restart Hermes, which cuts
//   off every running reply, so it waits until none runs, and nothing starts until it is done.
// - A plan step's turn has its chat.
//
// A turn counts as running from `enter`, before it checks which model it uses, until `leave`. So
// no send or change in Settings moves the model between a turn's check and its submit. An apply that
// can't wait, such as new bridge tokens, makes a turn that is checking check again. The router's
// gate counts requests; this counts turns, and neither reads the other's number.
//
// No turn waits for good: a turn waits only for turns that run, for an apply, or for sends that
// came before it, and none of those waits for a turn after it.
//
// Logs carry ids, the server origin, counts, times and reasons only, never text, titles or models.

/** What a turn needs before it may start, from its own check of the model it uses. */
export type TurnNeed =
  /** The model Hermes uses already, on no local server. */
  | { kind: 'none' }
  /** A free turn slot on a local model server. Each request carries the server's current limit. */
  | { kind: 'server'; server: string; limit: number }
  /** Another model than the one in use, which waits for every running reply. */
  | { kind: 'switch'; model: string }
  /**
   * Another chain than turns whose requests carry the same router key, such as a branch and its
   * parent. `turns` gives the request ids of those it waits for, as they are now: running turns,
   * or ones before it in line.
   */
  | { kind: 'chat'; model: string; turns: () => string[] };

export interface TurnLineRequest {
  requestId: string;
  /** Every id the turn's chat goes by; the first is the one logs name. */
  sessionIds: string[];
  /** When it was sent (ms): its place in line. */
  sentAt: number;
  /** Aborting it while the turn waits withdraws the turn. */
  signal: AbortSignal;
  /** Its session is in no chat list (a calibration), so it is counted but never named. */
  hidden?: boolean;
  /**
   * A plan step's turn: other sends to its chat wait until it ends, so that neither turn hears the
   * other's events or has its prompt redirected into the other.
   */
  alone?: boolean;
}

export type TurnSlot =
  | { kind: 'admitted'; waitedMs: number }
  | { kind: 'withdrawn'; waitedMs: number; reason: unknown };

export interface LineTurn {
  requestId: string;
  sessionIds: string[];
}

/** A turn's place in line. Whoever joined must call `leave` on every way the turn can end. */
export interface TurnPlace {
  /** The chat goes by these ids now. */
  chat(sessionIds: string[]): void;
  /** Counts the turn as running while it checks its model. False while a model is being applied. */
  enter(): boolean;
  /** Resolves when the apply `enter` was refused for ends. `onRestart` fires if it restarts Hermes. */
  applyEnded(onRestart?: () => void): Promise<void>;
  /**
   * What the check found. True: the turn goes on, and for a `switch` nothing else starts until it
   * claims what it needs after it. False: it no longer counts as running, and has to `wait`, for
   * others or only to check again because an apply that wasn't its own ran since its check began.
   */
  claim(need: TurnNeed): boolean;
  /**
   * After a refused claim: resolves when the turn may check again (`admitted`), which it must,
   * because a model may have been applied meanwhile, or when its signal aborts (`withdrawn`).
   * `onHeld` is called when it starts waiting and whenever its place changes.
   */
  wait(onHeld?: (held: HermesHeldTurn) => void): Promise<TurnSlot>;
  /** False once an apply that wasn't its own has run, or begun, since the turn's last check. */
  checkStands(): boolean;
  /** The turns before it that wait with a `chat` need, or were let go from one and check again. */
  aheadForChain(): LineTurn[];
  /** The apply this turn claimed is restarting Hermes. */
  restarting(): void;
  leave(): void;
}

/**
 * - `placed`: finding its chat, or waiting for an apply before its check. Decided nothing yet.
 * - `checking`: counted as running while it finds out which model it needs.
 * - `waiting`: held for `need`.
 * - `applying`: alone, moving Hermes to its model.
 * - `running`: may submit.
 */
type TurnState = 'placed' | 'checking' | 'waiting' | 'applying' | 'running';

interface Turn {
  request: TurnLineRequest;
  sessionIds: string[];
  state: TurnState;
  need: TurnNeed;
  /** The server it holds a slot on, from the moment its wait ends. */
  slot: string | null;
  /** `appliesBegun` when its check began. */
  checkedAt: number;
  heldAt: number | null;
  how: 'free' | 'released' | 'run-now';
  /** Set while it waits. */
  waiter: { grant: () => void; onHeld?: (held: HermesHeldTurn) => void } | null;
  /** The last place `onHeld` reported, so an unchanged place isn't sent again. */
  reported: string;
}

/** Every turn that hasn't ended, in the order they were sent. */
const line: Turn[] = [];
/** Turns each server runs at once, as the newest send read it. */
const limits = new Map<string, number>();
/** Applies that aren't a turn's own, such as a new app default. */
const applies = new Set<symbol>();
/** How many of those have begun. What a turn read before one may not hold after it. */
let appliesBegun = 0;
let applyWatchers: Array<{ ended: () => void; onRestart?: () => void }> = [];

/** Stopped before it said what it needs. It never starts, so nothing waits for it. */
const dropped = (turn: Turn): boolean =>
  turn.request.signal.aborted && (turn.state === 'placed' || turn.state === 'checking');
const admitted = (turn: Turn): boolean =>
  !dropped(turn) && (turn.state === 'checking' || turn.state === 'applying' || turn.state === 'running');
const undecided = (turn: Turn): boolean =>
  !dropped(turn) && (turn.state === 'placed' || turn.state === 'checking');
const sameChat = (a: Turn, b: Turn): boolean => a.sessionIds.some((id) => b.sessionIds.includes(id));
const asLineTurn = (turn: Turn): LineTurn => ({ requestId: turn.request.requestId, sessionIds: turn.sessionIds });
const ahead = (turn: Turn): Turn[] => line.slice(0, Math.max(0, line.indexOf(turn)));
/**
 * The plan step this turn waits for: one ahead of it, or one already going. A message stored over a
 * quit keeps its first place, so it can join ahead of a step that runs.
 */
function stepInChat(turn: Turn): Turn | undefined {
  const before = ahead(turn);
  return line.find(
    (other) =>
      other !== turn &&
      other.request.alone &&
      !dropped(other) &&
      sameChat(other, turn) &&
      (before.includes(other) || admitted(other))
  );
}
const waitsForSwitch = (turn: Turn): boolean => turn.state === 'waiting' && turn.need.kind === 'switch';
const waitsForServer = (turn: Turn, server: string): boolean =>
  turn.state === 'waiting' && turn.need.kind === 'server' && turn.need.server === server;
const onServer = (server: string): Turn[] => line.filter((turn) => turn.slot === server && !dropped(turn));
const limitOf = (server: string): number => limits.get(server) ?? 1;

/** Whether a model is being applied, by a turn other than `but` or by Settings. */
function applying(but?: Turn): boolean {
  return applies.size > 0 || line.some((turn) => turn !== but && turn.state === 'applying');
}

function blocked(turn: Turn, need: TurnNeed): boolean {
  if (applying(turn)) return true;
  // It is alone: what it moved Hermes to is its own.
  if (turn.state === 'applying') return false;
  if (stepInChat(turn)) return true;
  const before = ahead(turn);
  // A switch lets nothing sent after it start, or a steady run of sends would hold it back for good.
  if (before.some(waitsForSwitch)) return true;
  // One chat's sends reach the router and Hermes in the order they were sent.
  if (before.some((other) => (undecided(other) || other.state === 'waiting') && sameChat(other, turn))) return true;
  if (need.kind === 'switch') {
    return line.some((other) => other !== turn && admitted(other)) || before.some((other) => !admitted(other) && !dropped(other));
  }
  if (need.kind === 'chat') return need.turns().length > 0;
  if (need.kind === 'server' && turn.slot !== need.server) {
    const { server } = need;
    // An earlier send that hasn't said what it needs may need this server.
    return (
      before.some((other) => undecided(other) || waitsForServer(other, server)) ||
      onServer(server).length >= limitOf(server)
    );
  }
  return false;
}

function logFields(turn: Turn): Record<string, unknown> {
  const { need } = turn;
  return {
    requestId: turn.request.requestId,
    sessionId: turn.sessionIds[0] ?? null,
    need: need.kind,
    ...(need.kind === 'server'
      ? { server: need.server, limit: limitOf(need.server), running: onServer(need.server).length }
      : { running: line.filter(admitted).length }),
  };
}

function waitedMs(turn: Turn): number {
  return turn.heldAt === null ? 0 : Date.now() - turn.heldAt;
}

function heldInfo(turn: Turn): HermesHeldTurn {
  const before = ahead(turn);
  const waiting = before.filter((other) => other.state === 'waiting');
  const place = (turns: Turn[], inLine: Turn[], limit: number) => ({
    position: inLine.length + 1,
    ahead: turns.length + inLine.length,
    limit,
    runningSessionIds: turns.flatMap((other) => (other.request.hidden ? [] : other.sessionIds.slice(0, 1))),
  });
  const step = stepInChat(turn);
  if (step) return { ...place([step], [], 1), waitingFor: 'step' };
  const { need } = turn;
  if (need.kind === 'chat') {
    const ids = need.turns();
    const turns = line.filter((other) => ids.includes(other.request.requestId));
    return { ...place(turns, [], 1), waitingFor: 'switch', model: need.model };
  }
  const change = need.kind === 'switch' ? need : before.find(waitsForSwitch)?.need;
  if (need.kind === 'server' && !change) {
    const inLine = waiting.filter((other) => waitsForServer(other, need.server));
    return { ...place(onServer(need.server), inLine, limitOf(need.server)), waitingFor: 'server' };
  }
  const running = line.filter((other) => other !== turn && admitted(other));
  return {
    ...place(running, waiting, 1),
    // Without a switch, it waits for its own chat's earlier send.
    ...(change?.kind === 'switch' ? { waitingFor: 'switch', model: change.model } : { waitingFor: 'server' }),
  };
}

function grant(turn: Turn, how: Turn['how']): void {
  const { waiter } = turn;
  turn.waiter = null;
  turn.how = how;
  // It may still find it needs something else, so a switch is alone from here and a server's slot
  // is taken, though the turn checks again first.
  turn.state = turn.need.kind === 'switch' ? 'applying' : 'checking';
  turn.checkedAt = appliesBegun;
  if (turn.need.kind === 'server') turn.slot = turn.need.server;
  waiter?.grant();
}

/** Starts what may start, tells those waiting for an apply when none runs, and reports places. */
function advance(): void {
  for (const turn of [...line]) {
    if (turn.state === 'waiting' && turn.waiter && !blocked(turn, turn.need)) grant(turn, 'released');
  }
  if (!applying()) for (const watcher of applyWatchers.splice(0)) watcher.ended();
  for (const turn of line) {
    if (turn.state !== 'waiting' || !turn.waiter?.onHeld) continue;
    const info = heldInfo(turn);
    const key = JSON.stringify(info);
    if (key === turn.reported) continue;
    turn.reported = key;
    turn.waiter.onHeld(info);
  }
}

function watchApply(onRestart?: () => void, but?: Turn): Promise<void> {
  if (!applying(but)) return Promise.resolve();
  return new Promise((ended) => applyWatchers.push({ ended, onRestart }));
}

function applyRestarts(): void {
  for (const { onRestart } of applyWatchers) onRestart?.();
}

function leave(turn: Turn): void {
  const index = line.indexOf(turn);
  if (index < 0) return;
  line.splice(index, 1);
  advance();
}

function wait(turn: Turn, onHeld?: (held: HermesHeldTurn) => void): Promise<TurnSlot> {
  const { signal } = turn.request;
  const withdrawn = (): TurnSlot => {
    persistDebugLog('chat-turn', 'turn withdrawn', { ...logFields(turn), waitedMs: waitedMs(turn) });
    leave(turn);
    return { kind: 'withdrawn', waitedMs: waitedMs(turn), reason: signal.reason };
  };
  if (signal.aborted) return Promise.resolve(withdrawn());
  return new Promise((resolve) => {
    const onAbort = (): void => {
      turn.waiter = null;
      resolve(withdrawn());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    turn.waiter = {
      grant: () => {
        signal.removeEventListener('abort', onAbort);
        resolve({ kind: 'admitted', waitedMs: waitedMs(turn) });
      },
      onHeld,
    };
    if (blocked(turn, turn.need)) {
      const { position } = heldInfo(turn);
      persistDebugLog('chat-turn', 'turn held', { ...logFields(turn), position });
    }
    advance();
  });
}

/** **Replies at once** was changed: turns that already wait start under the new limit. */
export function setTurnLimit(server: string, limit: number): void {
  limits.set(server, Math.max(1, Math.floor(limit)));
  advance();
}

function claim(turn: Turn, need: TurnNeed): boolean {
  if (need.kind === 'server') limits.set(need.server, Math.max(1, Math.floor(need.limit)));
  const free = !dropped(turn) && turn.checkedAt === appliesBegun && !blocked(turn, need);
  turn.need = need;
  if (free) {
    turn.slot = need.kind === 'server' ? need.server : null;
    turn.state = need.kind === 'switch' ? 'applying' : 'running';
    if (turn.state === 'running') {
      persistDebugLog('chat-turn', 'turn admitted', { ...logFields(turn), waitedMs: waitedMs(turn), how: turn.how });
    }
  } else {
    turn.slot = null;
    turn.state = 'waiting';
    turn.heldAt ??= Date.now();
    turn.reported = '';
  }
  advance();
  return free;
}

/** Takes a place in line, by when the turn was sent and then by who joined first. */
export function joinTurnLine(request: TurnLineRequest): TurnPlace {
  const turn: Turn = {
    request,
    sessionIds: request.sessionIds,
    state: 'placed',
    need: { kind: 'none' },
    slot: null,
    checkedAt: appliesBegun,
    heldAt: null,
    how: 'free',
    waiter: null,
    reported: '',
  };
  // Those behind it may go as soon as it is stopped, though its lookups still run.
  request.signal.addEventListener('abort', advance, { once: true });
  const after = line.findIndex((other) => other.request.sentAt > request.sentAt);
  line.splice(after < 0 ? line.length : after, 0, turn);
  return {
    chat: (sessionIds) => {
      turn.sessionIds = sessionIds;
    },
    enter: () => {
      // `checking` again after a wait.
      if (turn.state !== 'placed') return true;
      if (applying()) return false;
      turn.state = 'checking';
      turn.checkedAt = appliesBegun;
      return true;
    },
    applyEnded: (onRestart) => watchApply(onRestart, turn),
    claim: (need) => claim(turn, need),
    wait: (onHeld) => wait(turn, onHeld),
    checkStands: () => turn.checkedAt === appliesBegun,
    aheadForChain: () =>
      ahead(turn)
        .filter((other) => other.need.kind === 'chat' && (other.state === 'waiting' || other.state === 'checking'))
        .filter((other) => !dropped(other))
        .map(asLineTurn),
    restarting: applyRestarts,
    leave: () => leave(turn),
  };
}

/**
 * **Run now**: starts a waiting turn over its server's limit. False when it waits for something
 * else: starting it would cut off or change a running reply, or overtake its own chat.
 */
export function runHeldTurnNow(requestId: string): boolean {
  const turn = line.find((other) => other.request.requestId === requestId);
  if (!turn?.waiter || turn.need.kind !== 'server' || blocked(turn, { kind: 'none' })) return false;
  grant(turn, 'run-now');
  advance();
  return true;
}

/** Request ids of every waiting turn, in line order. */
export function heldTurnRequestIdsForTests(): string[] {
  return line.filter((turn) => turn.state === 'waiting').map((turn) => turn.request.requestId);
}

/**
 * Turns that count as running, with their chats' ids. `decided` turns have their chain at the
 * router and may submit; the others are still checking or applying.
 */
export function admittedTurns(): Array<LineTurn & { decided: boolean }> {
  return line.filter(admitted).map((turn) => ({ ...asLineTurn(turn), decided: turn.state === 'running' }));
}

/**
 * An apply that isn't a turn's own. No turn starts until it is released, and one that was checking
 * its model checks again.
 */
export interface LineHold {
  /** It is restarting Hermes. */
  restarting(): void;
  release(): void;
}

/**
 * Before applying a model from Settings. Null while a turn runs or checks its model: the next send
 * applies the change instead. Turns that wait don't count, since they check again. `always` is for
 * an apply that can't be put off: new bridge tokens, a stack start, a new key for the same model,
 * or the way back from a cancelled switch.
 */
export function holdLineForApply({ always = false }: { always?: boolean } = {}): LineHold | null {
  if (!always && line.some(admitted)) return null;
  const hold = Symbol('apply');
  applies.add(hold);
  appliesBegun += 1;
  return {
    restarting: applyRestarts,
    release: () => {
      if (applies.delete(hold)) advance();
    },
  };
}

/** Runs an apply that can't be put off, with the line held until it ends. */
export async function withLineHeld<T>(apply: (hold: LineHold) => Promise<T>): Promise<T> {
  const hold = holdLineForApply({ always: true })!;
  try {
    return await apply(hold);
  } finally {
    hold.release();
  }
}

/** Resolves once no turn and no change in Settings is applying a model. */
export function turnApplyEnded(): Promise<void> {
  return watchApply();
}

/**
 * Waits after a refused claim and checks again, as often as the check sends the turn back.
 * Resolves with the check's answer, or null when the turn was stopped while it waited.
 */
export async function checkInTurn<T extends object>(
  place: TurnPlace,
  check: () => Promise<T | 'wait'>,
  onHeld?: (held: HermesHeldTurn) => void
): Promise<T | null> {
  for (;;) {
    if ((await place.wait(onHeld)).kind === 'withdrawn') return null;
    const answer = await check();
    if (answer !== 'wait') return answer;
  }
}

let quitWithdraw: (() => Promise<number>) | null = null;

/** The chat module registers how a held turn is withdrawn, so main's quit needn't import it. */
export function setHeldTurnQuitWithdraw(withdraw: () => Promise<number>): void {
  quitWithdraw = withdraw;
}

/** Withdraws every held turn before quitting; resolves with how many there were. */
export function withdrawHeldTurnsForQuit(): Promise<number> {
  return quitWithdraw ? quitWithdraw() : Promise.resolve(0);
}

/** Forgets every turn, without telling those that wait. */
export function resetWorkloadSchedulerForTests(): void {
  line.length = 0;
  limits.clear();
  applies.clear();
  applyWatchers = [];
  appliesBegun = 0;
}
