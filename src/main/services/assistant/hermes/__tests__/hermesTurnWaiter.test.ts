import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesRunningTurn } from '../../../../../shared/types/hermesChat';

const turns = vi.hoisted(() => ({ list: [] as HermesRunningTurn[] }));
vi.mock('../hermesRunningTurns', () => ({ listRunningTurns: () => turns.list }));
vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({ storedSessionId: (id: string) => (id === 'rt' ? 'st' : id) }),
}));
vi.mock('../../../windows', () => ({ broadcast: vi.fn() }));

import { broadcastInferenceNoted } from '../hermesSessionsChanged';
import { noteTurnGated, onTurnGated, waitForTurnOutcome } from '../hermesTurnWaiter';

const turn = (sessionIds: string[]): HermesRunningTurn =>
  ({ requestId: 'r1', sessionIds, agentSlug: null, startedAt: new Date(0).toISOString() }) as HermesRunningTurn;

const clock = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (t: unknown) => clearTimeout(t as never) };

beforeEach(() => {
  vi.useFakeTimers();
  turns.list = [];
});
afterEach(() => vi.useRealTimers());

describe('waitForTurnOutcome', () => {
  it('ends with a timeout and releases its timers when the signal aborts', async () => {
    const stop = new AbortController();
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 60_000, clock, signal: stop.signal });
    await vi.advanceTimersByTimeAsync(300);
    stop.abort();
    await expect(outcome).resolves.toEqual({ outcome: 'timeout', stage: 'not-started' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves noted after the turn is listed, ends, and is noted', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 10_000, clock });
    turns.list = [turn(['rt', 'st'])];
    await vi.advanceTimersByTimeAsync(300);
    turns.list = [];
    await vi.advanceTimersByTimeAsync(300);
    broadcastInferenceNoted(['st']);
    await expect(outcome).resolves.toEqual({ outcome: 'noted' });
  });

  it('counts a note that arrives before the turn is seen ending', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 10_000, clock });
    turns.list = [turn(['rt'])];
    await vi.advanceTimersByTimeAsync(300);
    broadcastInferenceNoted(['rt']);
    turns.list = [];
    await vi.advanceTimersByTimeAsync(300);
    await expect(outcome).resolves.toEqual({ outcome: 'noted' });
  });

  it('resolves noted for a turn that ran between two polls', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 10_000, clock });
    broadcastInferenceNoted(['rt']);
    await vi.advanceTimersByTimeAsync(300);
    await expect(outcome).resolves.toEqual({ outcome: 'noted' });
  });

  it('counts a note and a refusal from after `since` that came before it was called', async () => {
    const since = Date.now();
    broadcastInferenceNoted(['fast']);
    noteTurnGated({ sessionId: 'gated', errorCode: 'private-refused' });
    await expect(waitForTurnOutcome('fast', { timeoutMs: 10_000, since, clock })).resolves.toEqual({ outcome: 'noted' });
    await expect(waitForTurnOutcome('gated', { timeoutMs: 10_000, since, clock })).resolves.toEqual({ outcome: 'refused', code: 'private-refused' });
  });

  it('ignores signals from before `since`, and earlier ones when it has no `since`', async () => {
    broadcastInferenceNoted(['old']);
    await vi.advanceTimersByTimeAsync(1_000);
    const since = Date.now();
    const late = waitForTurnOutcome('old', { timeoutMs: 1_000, since, clock });
    const none = waitForTurnOutcome('old', { timeoutMs: 1_000, clock });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(late).resolves.toEqual({ outcome: 'timeout', stage: 'not-started' });
    await expect(none).resolves.toEqual({ outcome: 'timeout', stage: 'not-started' });
  });

  it('resolves refused with the gate code', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 10_000, clock });
    noteTurnGated({ sessionId: 'st', errorCode: 'private-refused' });
    await expect(outcome).resolves.toEqual({ outcome: 'refused', code: 'private-refused' });
  });

  // A new chat is named by its stored id (createHermesChat) and sent under its runtime id, so the
  // gate refuses under the runtime id. Waiting on the stored id alone ran out the timeout.
  it('resolves refused for a chat waited on by its stored id and refused under its runtime id', async () => {
    const outcome = waitForTurnOutcome('st', { timeoutMs: 10_000, clock });
    noteTurnGated({ sessionId: 'rt', errorCode: 'apply-failed' });
    await expect(outcome).resolves.toEqual({ outcome: 'refused', code: 'apply-failed' });
  });

  it('counts a refusal under the runtime id that came before a wait on the stored id', async () => {
    // Past the refusals earlier tests kept, which share this fake clock.
    await vi.advanceTimersByTimeAsync(1_000);
    const since = Date.now();
    noteTurnGated({ sessionId: 'rt', errorCode: 'private-refused' });
    await expect(waitForTurnOutcome('st', { timeoutMs: 10_000, since, clock })).resolves.toEqual({
      outcome: 'refused',
      code: 'private-refused',
    });
  });

  it('ignores a gate refusal for another chat', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 1_000, clock });
    noteTurnGated({ sessionId: 'other', errorCode: 'private-refused' });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toEqual({ outcome: 'timeout', stage: 'not-started' });
  });

  it('times out with stage not-noted when the turn ends with no note', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 2_000, clock });
    turns.list = [turn(['rt'])];
    await vi.advanceTimersByTimeAsync(300);
    turns.list = [];
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(outcome).resolves.toEqual({ outcome: 'timeout', stage: 'not-noted' });
  });

  it('times out with stage running while the turn is still listed', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 2_000, clock });
    turns.list = [turn(['rt'])];
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(outcome).resolves.toEqual({ outcome: 'timeout', stage: 'running' });
  });

  it('unsubscribes and clears its timers when it settles', async () => {
    const outcome = waitForTurnOutcome('rt', { timeoutMs: 10_000, clock });
    noteTurnGated({ sessionId: 'rt', errorCode: 'apply-failed' });
    await outcome;
    expect(vi.getTimerCount()).toBe(0);
    const listener = vi.fn();
    const off = onTurnGated(listener);
    noteTurnGated({ sessionId: 'rt', errorCode: 'apply-failed' });
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });
});
