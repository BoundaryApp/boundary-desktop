import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodingTurnStop, endLateCodingEvents, LATE_EVENTS_MS, type ListenToTurn } from '../codingTurnStop';
import * as taskStop from '../openCodeTaskStop';

vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const tool = (toolId: string, name: string, args?: Record<string, unknown>, result?: unknown) => ({
  toolId,
  name: `mcp__opencode__${name}`,
  args,
  // As Hermes v1.0.0 sends an MCP result.
  result: result === undefined ? undefined : { result: JSON.stringify(result) },
});
type Tool = ReturnType<typeof tool>;
const START = { directory: '/d', prompt: 'fix it' };
const started = (task_id: string) => ({ ok: true, task_id, status: 'pending' });

function setup(sessionId = 's') {
  const targets: taskStop.StopTarget[] = [];
  const handlers = new Map<string, (tool: Tool) => void>();
  const listen: ListenToTurn = (name, handler) => {
    handlers.set(name, handler as (tool: Tool) => void);
    return () => void handlers.delete(name);
  };
  const turn = new CodingTurnStop(sessionId, async (target) => void targets.push(target));
  return { targets, turn, handlers, press: () => turn.turnStopped(listen), late: (name: string, t: Tool = tool('', 'x')) => handlers.get(name)?.(t) };
}

beforeEach(() => vi.useFakeTimers({ now: 10_000 }));
afterEach(() => {
  endLateCodingEvents('s');
  vi.useRealTimers();
});

describe('CodingTurnStop', () => {
  it('stops each task the turn started or continued', () => {
    const { targets, turn, press } = setup();
    turn.toolStarted(tool('c1', 'coding_start_task', START));
    turn.toolCompleted(tool('c1', 'coding_start_task', START, started('T')));
    turn.toolStarted(tool('c2', 'coding_continue_task', { task_id: 'old', prompt: 'more' }));
    turn.toolCompleted(tool('c2', 'coding_continue_task', undefined, { ...started('U'), session_id: 'ses_1' }));
    press();
    press();
    expect(targets).toEqual([{ taskId: 'T', sessionId: null }, { taskId: 'U', sessionId: 'ses_1' }]);
  });

  it('leaves a task it only waited on, and one it saw end', () => {
    const { targets, turn, press, late } = setup();
    turn.toolStarted(tool('c1', 'coding_wait_for_task', { task_id: 'earlier' }));
    turn.toolStarted(tool('c2', 'coding_start_task', START));
    turn.toolCompleted(tool('c2', 'coding_start_task', START, started('T')));
    turn.toolCompleted(tool('c3', 'coding_wait_for_task', { task_id: 'T' }, { ok: true, task_id: 'T', status: 'completed', outcome: 'succeeded' }));
    press();
    late('message.complete');
    expect(targets).toEqual([]);
  });

  it('keeps a task whose wait only ran out of time', () => {
    const { targets, turn, press } = setup();
    turn.toolCompleted(tool('c1', 'coding_start_task', START, started('T')));
    turn.toolCompleted(tool('c2', 'coding_wait_for_task', { task_id: 'T' }, { ok: true, task_id: 'T', status: 'running', timed_out: true }));
    press();
    expect(targets).toEqual([{ taskId: 'T', sessionId: null }]);
  });

  it('stops a task whose start answers, or is first heard of, after the stop', () => {
    const { targets, turn, press, late, handlers } = setup();
    turn.toolStarted(tool('c1', 'coding_start_task', START));
    press();
    expect(targets).toEqual([]);
    late('tool.complete', tool('c1', 'coding_start_task', START, started('T')));
    late('tool.start', tool('c2', 'coding_start_task', START));
    late('tool.complete', tool('c2', 'coding_start_task', START, started('U')));
    late('message.complete');
    expect(targets).toEqual([{ taskId: 'T', sessionId: null }, { taskId: 'U', sessionId: null }]);
    expect(handlers.size).toBe(0);
  });

  it('looks for the task by its prompt when Hermes gave up on the call', () => {
    const { targets, turn, press, late } = setup();
    turn.toolStarted(tool('c1', 'coding_start_task', START));
    press();
    late('tool.complete', { ...tool('c1', 'coding_start_task', START), result: { result: 'cancelled' } });
    late('message.complete');
    expect(targets).toEqual([{ prompt: 'fix it', since: 10_000, continues: null }]);
  });

  it('holds stops of a task it continues until the answer, but not once stopped itself', () => {
    const answered = vi.fn();
    const hold = vi.spyOn(taskStop, 'holdTaskStops').mockReturnValue(answered);
    const { turn, press, late } = setup();
    const args = { task_id: 'T', prompt: 'more' };
    turn.toolStarted(tool('c1', 'coding_continue_task', args));
    expect(hold.mock.calls).toEqual([['T']]);
    turn.toolCompleted(tool('c1', 'coding_continue_task', args, { ok: false, error: 'task T is still running' }));
    turn.toolStarted(tool('c2', 'coding_continue_task', args));
    turn.toolCompleted(tool('c2', 'coding_continue_task', args, { ...started('U'), session_id: 'ses_1' }));
    expect(answered.mock.calls).toEqual([[true], [false]]);
    press();
    late('tool.start', tool('c3', 'coding_continue_task', args));
    expect(hold).toHaveBeenCalledTimes(2);
    hold.mockRestore();
  });

  it('does nothing for a refused start', () => {
    const { targets, turn, press, late } = setup();
    turn.toolStarted(tool('c1', 'coding_start_task', START));
    turn.toolCompleted(tool('c1', 'coding_start_task', START, { ok: false, needs_access: true, path: '/x' }));
    press();
    late('message.complete');
    expect(targets).toEqual([]);
  });

  it('stops listening before the session’s next turn, and after a while without an end', () => {
    const next = setup();
    next.press();
    endLateCodingEvents('s');
    expect(next.handlers.size).toBe(0);
    const quiet = setup('q');
    quiet.press();
    vi.advanceTimersByTime(LATE_EVENTS_MS);
    expect(quiet.handlers.size).toBe(0);
  });
});
