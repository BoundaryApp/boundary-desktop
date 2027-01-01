import { describe, expect, it } from 'vitest';
import { OpenCodeTaskState, OUTPUT_CHARS, toolStep } from '../openCodeTaskState';

const at = { sessionID: 'ses_a' };
const started = (id: string, name: string, sessionID = 'ses_a') =>
  ({ type: 'session.tool.input.started', data: { sessionID, id, name } }) as const;
const called = (id: string, input: Record<string, unknown>, sessionID = 'ses_a') =>
  ({ type: 'session.tool.called', data: { sessionID, id, input } }) as const;
const text = (type: 'delta' | 'ended', ordinal: number, value: string) => ({
  type: `session.text.${type}`,
  data: { ...at, assistantMessageID: 'msg_1', ordinal, [type === 'delta' ? 'delta' : 'text']: value },
});

describe('toolStep', () => {
  it.each([
    ['shell', { command: 'npm  test\n--run' }, 'npm test --run'],
    ['edit', { path: 'src/a.ts', newString: 'secret body' }, 'src/a.ts'],
    ['grep', { pattern: 'foo', path: 'src' }, 'foo'],
    ['subagent', { description: 'Look at tests', prompt: 'long' }, 'Look at tests'],
    ['patch', { patchText: 'body' }, ''],
    ['some_mcp_tool', { command: 'x' }, ''],
  ])('%s', (tool, input, detail) => expect(toolStep(tool, input)).toEqual({ tool, detail }));

  it('shortens a long command', () => {
    expect(toolStep('shell', { command: 'a'.repeat(200) }).detail).toHaveLength(80);
  });
});

describe('OpenCodeTaskState', () => {
  it('names the running tool, then keeps it as the last step', () => {
    const state = new OpenCodeTaskState('ses_a', 1);
    state.apply(started('t1', 'shell'), 10);
    state.apply(called('t1', { command: 'npm test' }), 20);
    expect(state.snapshot()).toMatchObject({
      state: 'working',
      stepRunning: true,
      step: { tool: 'shell', detail: 'npm test' },
      lastActivityAt: 20,
    });
    state.apply({ type: 'session.tool.success', data: { ...at, id: 't1' } }, 30);
    expect(state.snapshot()).toMatchObject({ stepRunning: false, step: { tool: 'shell', detail: 'npm test' } });
  });

  it('ignores another session', () => {
    const state = new OpenCodeTaskState('ses_a', 1);
    expect(state.apply(started('t1', 'shell', 'ses_z'), 10)).toBe(false);
    expect(state.snapshot().lastActivityAt).toBe(1);
  });

  it('waits for permission until it is answered', () => {
    const state = new OpenCodeTaskState('ses_a', 1);
    state.apply({ type: 'permission.asked', data: { ...at, id: 'per_1' } }, 2);
    expect(state.snapshot().state).toBe('waiting-permission');
    state.apply({ type: 'permission.replied', data: { ...at, requestID: 'per_1' } }, 3);
    expect(state.snapshot().state).toBe('working');
  });

  it('waits for an answer to a form', () => {
    const state = new OpenCodeTaskState('ses_a', 1);
    state.apply({ type: 'form.created', data: { form: { id: 'frm_1', sessionID: 'ses_a' } } }, 2);
    expect(state.snapshot().state).toBe('waiting-answer');
    state.apply({ type: 'form.cancelled', data: { ...at, id: 'frm_1' } }, 3);
    expect(state.snapshot().state).toBe('working');
  });

  it('shows a retry until the next step', () => {
    const state = new OpenCodeTaskState('ses_a', 1);
    state.apply({ type: 'session.retry.scheduled', data: { ...at, attempt: 2, error: { message: 'Overloaded' } } }, 2);
    expect(state.snapshot()).toMatchObject({ state: 'retrying', retryMessage: 'Overloaded' });
    state.apply({ type: 'session.step.started', data: at }, 3);
    expect(state.snapshot().state).toBe('working');
    expect(state.snapshot().retryMessage).toBeUndefined();
  });

  it('streams text by block and keeps the end of it', () => {
    const state = new OpenCodeTaskState('ses_a', 1);
    state.apply(text('delta', 0, 'Look'), 2);
    state.apply(text('delta', 0, 'ing'), 2);
    state.apply(text('ended', 0, 'Looking.'), 2);
    state.apply(text('delta', 1, 'Next'), 2);
    expect(state.snapshot().output).toBe('Looking.\n\nNext');
    state.apply(text('delta', 1, `${'x'.repeat(OUTPUT_CHARS)}END`), 2);
    expect(state.snapshot().output).toHaveLength(OUTPUT_CHARS);
    expect(state.snapshot().output.endsWith('END')).toBe(true);
  });

  it('counts a subagent’s work, and shows its step over the call that started it', () => {
    const state = new OpenCodeTaskState('ses_a', 1);
    state.apply(started('t1', 'subagent'), 2);
    state.apply({ type: 'session.created', data: { sessionID: 'ses_kid', parentID: 'ses_a' } }, 3);
    state.apply({ type: 'session.created', data: { sessionID: 'ses_grandkid', parentID: 'ses_kid' } }, 4);
    state.apply(started('t9', 'read', 'ses_grandkid'), 5);
    state.apply(called('t9', { path: 'a.ts' }, 'ses_grandkid'), 6);
    // The parent idles while a background subagent works.
    state.apply({ type: 'session.execution.succeeded', data: at }, 7);
    expect(state.snapshot()).toMatchObject({ step: { tool: 'read', detail: 'a.ts' }, stepRunning: true, lastActivityAt: 7 });
    expect(state.snapshot().output).toBe('');
  });

  it('restores from messages, up to the last idle, over what it held', () => {
    const state = new OpenCodeTaskState('ses_a', 5);
    state.apply(started('gone', 'shell'), 6);
    state.restore('ses_kid', { messages: null, permissions: null, forms: null }, 100);
    state.restore(
      'ses_a',
      {
        forms: { data: [] },
        permissions: { data: [] },
        messages: {
          data: [
            {
              id: 'msg_2',
              type: 'assistant',
              time: { created: 90 },
              content: [
                { type: 'reasoning', text: 'hidden' },
                { type: 'text', text: 'Now the tests.' },
                { type: 'tool', id: 'a', name: 'edit', time: { created: 91 }, state: { status: 'completed', input: { path: 'a.ts' } } },
                { type: 'tool', id: 'b', name: 'shell', time: { created: 5_000 }, state: { status: 'running', input: { command: 'npm test' } } },
              ],
            },
            { id: 'msg_1', type: 'user', text: 'the prompt', time: { created: 80 } },
            { id: 'idle_1', type: 'idle', time: { created: 70 } },
            { id: 'msg_0', type: 'assistant', time: { created: 60 }, content: [{ type: 'text', text: 'Earlier turn' }] },
          ],
        },
      },
      100
    );
    expect(state.snapshot()).toEqual({
      state: 'working',
      step: { tool: 'shell', detail: 'npm test' },
      stepRunning: true,
      output: 'Now the tests.',
      lastActivityAt: 100,
    });
    expect([...state.sessionIds()]).toEqual(['ses_a', 'ses_kid']);
    state.apply({ type: 'session.tool.failed', data: { ...at, id: 'b' } }, 101);
    expect(state.snapshot().stepRunning).toBe(false);
  });
});
