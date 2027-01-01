import { beforeEach, describe, expect, it } from 'vitest';
import { answeredWithCalls, echoReply, globalEchoClock, recordEchoRequest, resetEchoForTests } from '../devEcho';
import { cueEchoTask, ECHO_TASK, HOLD_LIMIT_MS, taskCallOf } from '../devEchoTasks';

const turn = (prompt: string, tags: string[], now = 0) => taskCallOf({ prompt, tags: new Set(tags), now });
const HOLD = { tool: 'kanban_heartbeat', args: {}, hold: true };
const ACK = { tool: 'kanban_heartbeat', args: { note: 'Test note received' }, hold: false };
const BLOCK = { tool: 'kanban_block', args: { reason: 'Test question?', kind: 'needs_input' }, hold: false };
const DONE = { tool: 'kanban_complete', args: { summary: 'Test task finished.' }, hold: false };

describe('the stand-in working a board task', () => {
  beforeEach(resetEchoForTests);

  it('a held task heartbeats after slow text', () => {
    expect(turn('a', [ECHO_TASK.hold])).toEqual(HOLD);
  });

  it('a note is acknowledged once, in the next request', () => {
    turn('a', [ECHO_TASK.hold]);
    expect(turn('a', [ECHO_TASK.hold, ECHO_TASK.note])).toEqual(ACK);
    expect(turn('a', [ECHO_TASK.hold, ECHO_TASK.note])).toEqual(HOLD);
  });

  it('an asking task holds until its cue, then blocks', () => {
    expect(turn('b', [ECHO_TASK.ask])).toEqual(HOLD);
    cueEchoTask('b');
    expect(turn('b', [ECHO_TASK.ask])).toEqual(BLOCK);
  });

  it('a blocked task makes no more calls until the reply, then finishes once', () => {
    cueEchoTask('b');
    turn('b', [ECHO_TASK.ask]);
    expect(turn('b', [ECHO_TASK.ask])).toBeNull();
    expect(turn('b', [ECHO_TASK.ask, ECHO_TASK.reply])).toEqual(DONE);
    expect(turn('b', [ECHO_TASK.ask, ECHO_TASK.reply])).toBeNull();
  });

  it.each([ECHO_TASK.hold, ECHO_TASK.ask])('a %s nobody ends completes after 20 minutes', (tag) => {
    expect(turn('a', [tag], 1_000)).toEqual(HOLD);
    expect(turn('a', [tag], 999 + HOLD_LIMIT_MS)).toEqual(HOLD);
    expect(turn('a', [tag], 1_000 + HOLD_LIMIT_MS)).toEqual(DONE);
    expect(turn('a', [tag], 2_000 + HOLD_LIMIT_MS)).toBeNull();
  });

  it('a cue for one task leaves another holding', () => {
    cueEchoTask('b');
    expect(turn('c', [ECHO_TASK.ask])).toEqual(HOLD);
  });

  it('a request with no task tag, or no prompt tag, gets no call', () => {
    expect(turn('a', [])).toBeNull();
    expect(taskCallOf({ prompt: null, tags: new Set([ECHO_TASK.hold]), now: 0 })).toBeNull();
  });
});

describe('a board task’s requests', () => {
  beforeEach(resetEchoForTests);
  const tools = (...names: string[]) => names.map((name) => ({ type: 'function', function: { name } }));
  const body = { role: 'user', content: 'Work it. [[rc:a-1]] [[rc:task-hold]]' };
  const later = [body, { role: 'assistant', content: 'x' }, { role: 'tool', content: '{}' }, { role: 'user', content: 'Note [[rc:task-note]]' }];

  it('a note keeps the record’s prompt, and the call is counted', () => {
    const record = recordEchoRequest({ messages: later, tools: tools('kanban_heartbeat') }, 0);
    expect(record.prompt).toBe('a-1');
    expect(answeredWithCalls({ ...record, taskCalls: 1 })).toBe(true);
  });

  it('a request that isn’t offered the board’s tools holds nothing', async () => {
    const record = recordEchoRequest({ messages: [body], tools: [] }, 0);
    const reply = echoReply(record, { stream: false }, new AbortController().signal, globalEchoClock);
    const { choices } = (await reply.json()) as { choices: { finish_reason: string }[] };
    expect(choices[0].finish_reason).toBe('stop');
    expect(record.taskCalls).toBe(0);
  });

  it('the acknowledgement is one heartbeat with the note', async () => {
    const record = recordEchoRequest({ messages: later, tools: tools('kanban_heartbeat') }, 0);
    const reply = echoReply(record, { stream: false }, new AbortController().signal, globalEchoClock);
    const { choices } = (await reply.json()) as { choices: { message: { tool_calls: { function: unknown }[] } }[] };
    expect(choices[0].message.tool_calls.map((call) => call.function)).toEqual([
      { name: 'kanban_heartbeat', arguments: '{"note":"Test note received"}' },
    ]);
    expect(record.taskCalls).toBe(1);
  });
});
