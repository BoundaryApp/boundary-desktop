import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodingProgressEvent } from '../../../../../shared/types/codingProgress';
import { persistDebugLog } from '../../../../persistDebugLog';
import { mcpToolObject } from '../codingToolResult';
import { CodingTurnProgress, PROGRESS_EVERY_MS } from '../codingTurnProgress';
import type { TaskWatchOptions, WatchedTask } from '../openCodeTaskWatch';

vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const tool = (toolId: string, name: string, args?: Record<string, unknown>, result?: unknown) => ({
  toolId,
  name: `mcp__opencode__${name}`,
  args,
  // As Hermes v1.0.0 sends an MCP result.
  result: result === undefined ? undefined : { result: JSON.stringify(result) },
  durationSec: undefined as number | undefined,
});
const working: WatchedTask = {
  startedAt: 1, lastActivityAt: 2, state: 'working', stepRunning: false, output: '', openCodeSessionId: 'ses_a',
};

function setup() {
  const sent: CodingProgressEvent[] = [];
  const watches: Array<TaskWatchOptions & { stop: ReturnType<typeof vi.fn> }> = [];
  const progress = new CodingTurnProgress({ requestId: 'r', sessionId: 's' }, (event) => void sent.push(event), (options) => {
    const stop = vi.fn<() => void>();
    watches.push({ ...options, stop });
    return stop;
  });
  return { sent, watches, progress };
}

describe('mcpToolObject', () => {
  it('reads each envelope Hermes sends', () => {
    const body = { ok: true };
    expect(mcpToolObject({ result: '{"ok":true}' })).toEqual(body);
    expect(mcpToolObject({ result: 'a note', structuredContent: body })).toEqual(body);
    expect(mcpToolObject({ result: body })).toEqual(body);
    expect(mcpToolObject('{"result":"{\\"ok\\":true}"}')).toEqual(body);
  });
  it('is null for anything else', () => {
    const others: unknown[] = [undefined, null, 'text', { result: 'text' }, { result: 3 }, []];
    for (const value of others) {
      expect(mcpToolObject(value)).toBeNull();
    }
  });
});

describe('a start that gives no task', () => {
  const reasonFor = (result: unknown): unknown => {
    vi.mocked(persistDebugLog).mockClear();
    const { watches, progress } = setup();
    progress.toolCompleted({ ...tool('c1', 'coding_start_task'), result });
    expect(watches).toEqual([]);
    return vi.mocked(persistDebugLog).mock.calls;
  };

  it('logs why, and none of the result’s text', () => {
    const line = (reason: string) => [['coding', 'coding start refused', { kind: 'start_task', reason }]];
    // Hermes v1.0.0's answer when the MCP session had ended (`_handle_session_expired_and_retry`).
    expect(reasonFor(JSON.stringify({ error: 'The MCP transport session to … SECRET', outcome_uncertain: true, server: 'opencode' }))).toEqual(line('outcome-uncertain'));
    expect(reasonFor({ result: JSON.stringify({ ok: false, needs_access: true, path: '/SECRET' }) })).toEqual(line('needs-access'));
    expect(reasonFor({ error: 'SECRET' })).toEqual(line('error'));
    expect(reasonFor('SECRET')).toEqual(line('unreadable'));
  });

  it('logs nothing for a start that worked', () => {
    vi.mocked(persistDebugLog).mockClear();
    setup().progress.toolCompleted(tool('c1', 'coding_start_task', undefined, { ok: true, task_id: 'T' }));
    expect(persistDebugLog).not.toHaveBeenCalled();
  });
});

describe('CodingTurnProgress', () => {
  beforeEach(() => vi.useFakeTimers({ now: 10_000 }));
  afterEach(() => vi.useRealTimers());

  it('follows a started task, moves to the card that waits on it and ends with its result', () => {
    const { sent, watches, progress } = setup();
    progress.toolStarted(tool('c1', 'coding_start_task', { directory: '/d', prompt: 'p' }));
    progress.toolCompleted(tool('c1', 'coding_start_task', undefined, { ok: true, task_id: 'T', status: 'pending' }));
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ taskId: 'T', openCodeSessionId: null, startedAt: 10_000 });
    watches[0].onChange(working);
    expect(sent.at(-1)).toMatchObject({ requestId: 'r', sessionId: 's', taskId: 'T', toolId: 'c1' });

    vi.advanceTimersByTime(1_000);
    progress.toolStarted(tool('c2', 'coding_wait_for_task', { task_id: 'T' }));
    expect(sent.at(-1)?.toolId).toBe('c2');
    progress.toolCompleted(tool('c2', 'coding_wait_for_task', undefined, { ok: true, task_id: 'T', status: 'running', timed_out: true }));
    expect(watches[0].stop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    progress.toolCompleted(tool('c3', 'coding_wait_for_task', undefined, { ok: true, task_id: 'T', status: 'completed', outcome: 'succeeded' }));
    expect(sent.at(-1)).toMatchObject({ state: 'done', endedAt: 16_000 });
    expect(watches[0].stop).toHaveBeenCalled();
    const count = sent.length;
    watches[0].onChange(working);
    vi.advanceTimersByTime(5_000);
    expect(sent).toHaveLength(count);
  });

  it.each([
    [{ ok: true, status: 'failed' }, 'failed'],
    [{ ok: true, status: 'completed', outcome: 'timed_out' }, 'failed'],
    [{ ok: true, status: 'completed', outcome: 'interrupted' }, 'stopped'],
    [{ ok: false, error: 'unknown task_id: T' }, 'stopped'],
  ])('ends on %j as %s', (result, state) => {
    const { sent, watches, progress } = setup();
    progress.toolStarted(tool('c1', 'coding_wait_for_task', { task_id: 'T' }));
    expect(watches[0].startedAt).toBeNull();
    watches[0].onChange(working);
    progress.toolCompleted(tool('c1', 'coding_wait_for_task', undefined, result), { task_id: 'T' });
    expect(sent.at(-1)?.state).toBe(state);
  });

  it('takes the session of a continued task', () => {
    const { watches, progress } = setup();
    progress.toolStarted(tool('c1', 'coding_continue_task', { task_id: 'T' }));
    progress.toolCompleted(tool('c1', 'coding_continue_task', undefined, { ok: true, task_id: 'T2', session_id: 'ses_1' }));
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ taskId: 'T2', openCodeSessionId: 'ses_1' });
  });

  it('follows nothing for a refused start or another tool', () => {
    const { watches, progress } = setup();
    progress.toolCompleted(tool('c1', 'coding_start_task', undefined, { ok: false, needs_access: true, path: '/x' }));
    progress.toolStarted({ ...tool('c2', 'x', { task_id: 'T' }), name: 'web_search' });
    expect(watches).toHaveLength(0);
  });

  it('sends at most once per interval, and always the last state', () => {
    const { sent, watches, progress } = setup();
    progress.toolStarted(tool('c1', 'coding_wait_for_task', { task_id: 'T' }));
    for (let i = 0; i < 20; i += 1) watches[0].onChange({ ...working, output: String(i) });
    expect(sent.map((event) => event.output)).toEqual(['0']);
    vi.advanceTimersByTime(PROGRESS_EVERY_MS);
    expect(sent.map((event) => event.output)).toEqual(['0', '19']);
  });

  it('stops every task with the turn, two at once included', () => {
    const { sent, watches, progress } = setup();
    progress.toolStarted(tool('c1', 'coding_wait_for_task', { task_id: 'T' }));
    progress.toolStarted(tool('c2', 'coding_wait_for_task', { task_id: 'U' }));
    watches[0].onChange(working);
    watches[1].onChange(working);
    expect(sent.map((event) => [event.taskId, event.toolId])).toEqual([['T', 'c1'], ['U', 'c2']]);
    watches[0].onChange(working);
    progress.turnEnded();
    expect(watches.every((w) => w.stop.mock.calls.length === 1)).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(sent).toHaveLength(2);
  });
});
