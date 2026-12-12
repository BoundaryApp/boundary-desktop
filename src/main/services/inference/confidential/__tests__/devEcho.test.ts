import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOLS_OFF_TURN_CONTEXT } from '../../../../../shared/toolsSwitch';
import { echoRecords, echoReply, globalEchoClock, recordEchoRequest, resetEchoForTests } from '../devEcho';

const SESSION = '[Boundary writing voice]';
const TURN = '[Boundary writing voice for this message]';

function body(messages: { role: string; content: unknown }[], extra: Record<string, unknown> = {}): unknown {
  return { messages, ...extra };
}

function simple(user: string): unknown {
  return body([{ role: 'user', content: user }]);
}

async function readAll(response: Response): Promise<string> {
  return await response.text();
}

function contentOf(sse: string): string {
  return sse
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => (JSON.parse(line.slice(6)) as { choices: { delta?: { content?: string } }[] }).choices[0].delta?.content ?? '')
    .join('');
}

beforeEach(() => {
  resetEchoForTests();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('recordEchoRequest', () => {
  it('records tags per message by role', () => {
    recordEchoRequest(
      body([
        { role: 'system', content: `${SESSION}\nbe brief` },
        { role: 'user', content: 'Test x [[rc:p1]] [[rc:slow]]' },
        { role: 'assistant', content: '[[rc:p1-r1]] [[rc:p1-r2]]' },
        { role: 'user', content: [{ type: 'text', text: `${TURN}\n[[rc:p2]]` }] },
      ]),
      10,
    );
    const [record] = echoRecords();
    expect(record.messages).toEqual([
      { role: 'system', tags: [] },
      { role: 'user', tags: ['p1', 'slow'] },
      { role: 'assistant', tags: ['p1-r1', 'p1-r2'] },
      { role: 'user', tags: ['p2'] },
    ]);
    expect(record).toMatchObject({ prompt: 'p2', voiceTurn: true, voiceSession: true, tools: false, at: 10, seq: 1 });
  });

  it('does not take slow as the prompt', () => {
    recordEchoRequest(simple('[[rc:p1]] [[rc:slow]]'), 0);
    expect(echoRecords()[0].prompt).toBe('p1');
  });

  it('counts a turn header only after the last assistant message', () => {
    recordEchoRequest(
      body([
        { role: 'user', content: `${TURN} [[rc:p1]]` },
        { role: 'assistant', content: '[[rc:p1-r1]]' },
        { role: 'user', content: '[[rc:p2]]' },
      ]),
      0,
    );
    expect(echoRecords()[0].voiceTurn).toBe(false);
  });

  it('counts the session header only in system messages', () => {
    recordEchoRequest(simple(`${SESSION} [[rc:p1]]`), 0);
    expect(echoRecords()[0].voiceSession).toBe(false);
  });

  it('records empty lists for a request without tags or messages', () => {
    expect(() => recordEchoRequest({}, 0)).not.toThrow();
    expect(() => recordEchoRequest({ messages: 'x' }, 0)).not.toThrow();
    for (const record of echoRecords()) expect(record).toMatchObject({ messages: [], prompt: null });
  });

  it('notes whether the request offered tools', () => {
    recordEchoRequest(body([], { tools: [{ type: 'function' }] }), 0);
    expect(echoRecords()[0].tools).toBe(true);
  });

  it('sees the tools-off note in the latest user turn', () => {
    recordEchoRequest(simple(`${TOOLS_OFF_TURN_CONTEXT}\n\nTest [[rc:a2]]`), 0);
    expect(echoRecords()[0].toolsOffTurn).toBe(true);
  });

  it('ignores the tools-off note in an earlier turn', () => {
    recordEchoRequest(
      body([
        { role: 'user', content: `${TOOLS_OFF_TURN_CONTEXT}\n\n[[rc:a2]]` },
        { role: 'assistant', content: '[[rc:a2-r1]]' },
        { role: 'user', content: '[[rc:a3]]' },
      ]),
      0,
    );
    expect(echoRecords()[0].toolsOffTurn).toBe(false);
  });

  it('records tool names sorted, whatever order they came in', () => {
    const tool = (name: string): unknown => ({ type: 'function', function: { name } });
    recordEchoRequest(body([], { tools: [tool('web_search'), tool('terminal'), tool('browser')] }), 0);
    recordEchoRequest(body([], { tools: [tool('terminal'), tool('browser'), tool('web_search')] }), 0);
    recordEchoRequest(simple('[[rc:p1]]'), 0);
    const [first, second, none] = echoRecords();
    expect(first).toMatchObject({ toolCount: 3, toolNames: 'browser,terminal,web_search' });
    expect(second.toolNames).toBe(first.toolNames);
    expect(none).toMatchObject({ toolCount: 0, toolNames: '', toolsOffTurn: false });
  });

  it('keeps the last 50', () => {
    for (let i = 0; i < 55; i += 1) recordEchoRequest(simple('[[rc:p1]]'), i);
    const records = echoRecords();
    expect(records).toHaveLength(50);
    expect(records[0].seq).toBe(6);
  });

  it('records nothing but tags', () => {
    recordEchoRequest(simple('Test words [[rc:p1]]'), 0);
    expect(JSON.stringify(echoRecords())).not.toContain('Test');
  });

  it('returns copies', () => {
    recordEchoRequest(simple('[[rc:p1]]'), 0);
    echoRecords()[0].messages[0].tags.push('x');
    expect(echoRecords()[0].messages[0].tags).toEqual(['p1']);
  });
});

describe('echoReply', () => {
  it('sends three reply tags in one chunk and completes', async () => {
    const record = recordEchoRequest(simple('[[rc:p2]]'), 0);
    const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    const content = contentOf(sse);
    for (const n of [1, 2, 3]) expect(content).toContain(`[[rc:p2-r${n}]]`);
    expect(content).not.toContain('[[rc:p2-r4]]');
    expect(echoRecords()[0]).toMatchObject({ streamed: 3, ended: 'complete' });
    expect(sse).toContain('[DONE]');
  });

  it('answers a non-stream request with one body holding the tags', async () => {
    const record = recordEchoRequest(simple('[[rc:p2]]'), 0);
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as { choices: { message: { content: string } }[] };
    expect(json.choices[0].message.content).toContain('[[rc:p2-r3]]');
    expect(echoRecords()[0].ended).toBe('complete');
  });

  it('uses a fixed name when the request had no prompt', async () => {
    const record = recordEchoRequest(simple('hello'), 0);
    const content = contentOf(await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock)));
    expect(content).toContain('[[rc:none-r1]]');
    expect(echoRecords()[0].prompt).toBeNull();
  });

  it('paces slow replies at 500 ms per tag', async () => {
    const record = recordEchoRequest(simple('[[rc:p1]] [[rc:slow]]'), 0);
    const response = echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock);
    expect(echoRecords()[0].streamed).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(echoRecords()[0].streamed).toBe(4);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(echoRecords()[0]).toMatchObject({ streamed: 40, ended: 'complete' });
    const content = contentOf(await readAll(response));
    expect(content).toContain('[[rc:p1-r40]]');
  });

  it('stops the stream when the signal aborts', async () => {
    const controller = new AbortController();
    const record = recordEchoRequest(simple('[[rc:p1]] [[rc:slow]]'), 0);
    echoReply(record, { stream: true }, controller.signal, globalEchoClock);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    const streamed = echoRecords()[0].streamed;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(echoRecords()[0]).toMatchObject({ streamed, ended: 'cancelled' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops the stream when the reader cancels', async () => {
    const record = recordEchoRequest(simple('[[rc:p1]] [[rc:slow]]'), 0);
    const response = echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock);
    await vi.advanceTimersByTimeAsync(1_000);
    await response.body?.cancel();
    const streamed = echoRecords()[0].streamed;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(echoRecords()[0]).toMatchObject({ streamed, ended: 'cancelled' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops at once when the signal is already aborted', () => {
    const controller = new AbortController();
    controller.abort();
    const record = recordEchoRequest(simple('[[rc:p1]] [[rc:slow]]'), 0);
    echoReply(record, { stream: true }, controller.signal, globalEchoClock);
    expect(echoRecords()[0]).toMatchObject({ streamed: 0, ended: 'cancelled' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('puts no bracketed tags in the summary line', async () => {
    const record = recordEchoRequest(body([{ role: 'user', content: '[[rc:p1]]' }, { role: 'assistant', content: '[[rc:p1-r1]]' }, { role: 'user', content: '[[rc:p2]]' }]), 0);
    const content = contentOf(await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock)));
    const summary = content.slice(content.indexOf('\n') + 1);
    expect(summary).toBe('user p1 · assistant p1-r1 · user p2');
    expect(summary).not.toMatch(/\[\[rc:/);
  });
});

describe('write tags', () => {
  const DIR = '/opt/projects/rc-files';
  const writeTool = { type: 'function', function: { name: 'write_file' } };
  const readTool = { type: 'function', function: { name: 'read_file' } };
  const asking = (user: string, extra: { role: string; content: unknown }[] = [], tools: unknown[] = [readTool, writeTool]) =>
    body([{ role: 'user', content: user }, ...extra], { tools, stream: true });

  function toolCallsOf(sse: string): { index: number; function: { name: string; arguments: string } }[] {
    return sse
      .split('\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .flatMap((line): { index: number; function: { name: string; arguments: string } }[] => (JSON.parse(line.slice(6)) as { choices: { delta?: { tool_calls?: never[] } }[] }).choices[0].delta?.tool_calls ?? []);
  }

  it('answers write-<n> with that many write_file calls into the named folder', async () => {
    const record = recordEchoRequest(asking(`[[rc:write-3]] [[rc-dir:${DIR}]] Test [[rc:c1]]`), 0);
    const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    const calls = toolCallsOf(sse);
    expect(calls.map((call) => call.index)).toEqual([0, 1, 2]);
    expect(calls.map((call) => call.function.name)).toEqual(['write_file', 'write_file', 'write_file']);
    expect(calls.map((call) => (JSON.parse(call.function.arguments) as { path: string }).path)).toEqual([
      `${DIR}/w01.txt`,
      `${DIR}/w02.txt`,
      `${DIR}/w03.txt`,
    ]);
    expect(sse).toContain('"finish_reason":"tool_calls"');
    expect(sse.trimEnd().endsWith('data: [DONE]')).toBe(true);
    expect(echoRecords()[0]).toMatchObject({ prompt: 'c1', wrote: 3, ended: 'complete', streamed: 0 });
  });

  it('answers a non-stream request with one message of tool calls', async () => {
    const record = recordEchoRequest(body([{ role: 'user', content: `[[rc:write-2]] [[rc-dir:${DIR}]] [[rc:c1]]` }], { tools: [writeTool] }), 0);
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as {
      choices: { message: { tool_calls: unknown[] }; finish_reason: string }[];
    };
    expect(json.choices[0].message.tool_calls).toHaveLength(2);
    expect(json.choices[0].finish_reason).toBe('tool_calls');
  });

  it('answers the tool results with the usual reply tags', async () => {
    const record = recordEchoRequest(
      asking(`[[rc:write-2]] [[rc-dir:${DIR}]] [[rc:c1]]`, [
        { role: 'assistant', content: '' },
        { role: 'tool', content: 'ok' },
      ]),
      0,
    );
    const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    expect(toolCallsOf(sse)).toEqual([]);
    expect(contentOf(sse)).toContain('[[rc:c1-r1]]');
    expect(echoRecords()[0].wrote).toBe(0);
  });

  it('writes nothing when write_file isn’t offered, the folder is missing or outside the projects', async () => {
    for (const request of [
      asking(`[[rc:write-2]] [[rc-dir:${DIR}]] [[rc:c1]]`, [], [readTool]),
      asking('[[rc:write-2]] [[rc:c1]]'),
      asking('[[rc:write-2]] [[rc-dir:/etc]] [[rc:c1]]'),
      asking(`[[rc:write-21]] [[rc-dir:${DIR}]] [[rc:c1]]`),
    ]) {
      const record = recordEchoRequest(request, 0);
      const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
      expect(toolCallsOf(sse)).toEqual([]);
    }
  });

  it('never takes a fixture file’s tag or a write tag as the prompt', () => {
    recordEchoRequest(simple('Look [[rc:c2]] @file:notes/readme.md\n# Readme [[rc:file-readme]] [[rc:write-1]]'), 0);
    expect(echoRecords()[0].prompt).toBe('c2');
    expect(echoRecords()[0].messages[0].tags).toEqual(['c2', 'file-readme', 'write-1']);
  });
});
