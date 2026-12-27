import type { HermesChatStartErrorCode } from '../../../../shared/types/hermesChat';
import { chatIdsFor } from './hermesSessionIds';
import { listRunningTurns } from './hermesRunningTurns';
import { onInferenceNoted } from './hermesSessionsChanged';

/** A send the turn gate stopped before anything reached the model. */
export interface TurnGated {
  sessionId: string | undefined;
  errorCode: HermesChatStartErrorCode;
}

const gatedListeners = new Set<(e: TurnGated) => void>();

/** Recent notes and refusals, so a wait that starts just after a fast turn still sees it. */
type Recent = { at: number; ids: string[]; code?: HermesChatStartErrorCode };
const RECENT_MAX = 50;
const recent: Recent[] = [];
function remember(entry: Recent): void {
  recent.push(entry);
  if (recent.length > RECENT_MAX) recent.splice(0, recent.length - RECENT_MAX);
}
onInferenceNoted((ids) => remember({ at: Date.now(), ids: [...ids] }));

export function onTurnGated(listener: (e: TurnGated) => void): () => void {
  gatedListeners.add(listener);
  return () => gatedListeners.delete(listener);
}

/**
 * The ids a gate refusal is kept under: every id its chat goes by. The gate sees the runtime id
 * a send resolved to, while a caller may hold the stored id, as a new chat's does.
 */
const gatedIds = (e: TurnGated): string[] => chatIdsFor(e.sessionId);

/** Called by the chat start path when its gate refuses a send. */
export function noteTurnGated(e: TurnGated): void {
  const ids = gatedIds(e);
  if (ids.length > 0) remember({ at: Date.now(), ids, code: e.errorCode });
  for (const listener of gatedListeners) {
    try {
      listener(e);
    } catch {
      /* one listener must not stop the rest */
    }
  }
}

export type TurnOutcome =
  | { outcome: 'noted' }
  | { outcome: 'refused'; code: HermesChatStartErrorCode }
  | { outcome: 'timeout'; stage: 'not-started' | 'running' | 'not-noted' };

interface WaitOptions {
  timeoutMs: number;
  /** Also counts notes and refusals from this time (ms) on that came before the call. */
  since?: number;
  pollMs?: number;
  /** Ends the wait early with a timeout outcome and releases its timers and listeners. */
  signal?: AbortSignal;
  clock: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void };
}

const DEFAULT_POLL_MS = 250;

/**
 * Waits for a chat's next turn to finish: noted (its inference record written, which happens
 * after the turn ends) and no longer listed as running. A send the gate refuses settles at once
 * with the gate's code. Matches the chat by its runtime or stored id. Never waits past `timeoutMs`.
 */
export function waitForTurnOutcome(
  sessionId: string,
  { timeoutMs, since, pollMs = DEFAULT_POLL_MS, clock, signal }: WaitOptions
): Promise<TurnOutcome> {
  const ids = new Set(chatIdsFor(sessionId));
  const ours = (list: ReadonlyArray<string | null | undefined>): boolean => list.some((id) => typeof id === 'string' && ids.has(id));
  return new Promise((resolve) => {
    let started = false;
    let ended = false;
    let noted = false;
    let poll: unknown = null;
    const cleanups: (() => void)[] = [];
    const settle = (outcome: TurnOutcome): void => {
      for (const stop of cleanups.splice(0)) stop();
      resolve(outcome);
    };
    const check = (): void => {
      const running = listRunningTurns().some((turn) => ours(turn.sessionIds));
      if (running) started = true;
      else if (started) ended = true;
      if (noted && !running) settle({ outcome: 'noted' });
    };
    const tick = (): void => {
      check();
      if (cleanups.length > 0) poll = clock.setTimeout(tick, pollMs);
    };
    cleanups.push(
      onInferenceNoted((noteIds) => {
        if (!ours(noteIds)) return;
        noted = true;
        check();
      }),
      onTurnGated((e) => {
        if (ours(gatedIds(e))) settle({ outcome: 'refused', code: e.errorCode });
      }),
      () => clock.clearTimeout(poll),
    );
    const timeout = (): void => {
      check();
      if (cleanups.length === 0) return;
      settle({ outcome: 'timeout', stage: !started ? 'not-started' : ended ? 'not-noted' : 'running' });
    };
    const deadline = clock.setTimeout(timeout, timeoutMs);
    cleanups.push(() => clock.clearTimeout(deadline));
    if (signal) {
      signal.addEventListener('abort', timeout, { once: true });
      cleanups.push(() => signal.removeEventListener('abort', timeout));
      if (signal.aborted) return timeout();
    }
    if (since !== undefined) {
      const missed = recent.filter((entry) => entry.at >= since && ours(entry.ids));
      const refused = missed.find((entry) => entry.code);
      if (refused?.code) return settle({ outcome: 'refused', code: refused.code });
      if (missed.length > 0) {
        noted = true;
        check();
        if (cleanups.length === 0) return;
      }
    }
    poll = clock.setTimeout(tick, pollMs);
  });
}
