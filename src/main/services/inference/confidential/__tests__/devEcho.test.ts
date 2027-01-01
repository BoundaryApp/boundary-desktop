import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOLS_OFF_TURN_CONTEXT } from '../../../../../shared/toolsSwitch';
import { newStoredPlan, proposalOf, reportOf } from '../../../../../shared/stepPlans';
import { parseWritingVoiceStyle } from '../../../assistant/writingVoices/writingVoiceStyle';
import { writingVoiceCalibrationPrompt } from '../../../assistant/writingVoices/writingVoiceCalibration';
import { checkText } from '../../../../../shared/writingCheck/checkText';
import { stepPrompt } from '../../../assistant/hermes/planRunTurn';
import { isDirectiveTag, isPersonTag, answeredWithCalls, echoRecords, echoReply, globalEchoClock, recordEchoRequest, resetEchoForTests, setEchoCalendar, setEchoOtherStep, ECHO_FLAGGED, ECHO_HERE, ECHO_PAGES, ECHO_VOICE, echoSkillFiles } from '../devEcho';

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

  it('answers write-pages with three pages and a text file, and never takes it as the prompt', async () => {
    const record = recordEchoRequest(asking(`Test [[rc:write-pages]] [[rc-dir:${DIR}]] [[rc:p1]]`), 0);
    const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    const calls = toolCallsOf(sse);
    expect(calls.map((call) => call.function.name)).toEqual(ECHO_PAGES.map(() => 'write_file'));
    const files = calls.map((call) => JSON.parse(call.function.arguments) as { path: string; content: string });
    expect(files.map(({ path }) => path)).toEqual([`${DIR}/report.html`, `${DIR}/link.html`, `${DIR}/big.html`, `${DIR}/notes.txt`]);
    expect(files.map(({ content }) => content.startsWith('<p>'))).toEqual([true, true, true, false]);
    recordEchoRequest(simple('Test [[rc:p2]] [[rc:write-pages]]'), 0);
    expect(echoRecords().map(({ prompt, wrote }) => [prompt, wrote])).toEqual([['p1', 4], ['p2', 0]]);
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

describe('page-read tag', () => {
  const PAGE_TOOL = 'mcp__searxng__web_url_read';
  const pageTool = { type: 'function', function: { name: PAGE_TOOL } };
  const otherTool = { type: 'function', function: { name: 'read_file' } };
  const asking = (user: string, extra: { role: string; content: unknown }[] = [], tools: unknown[] = [otherTool, pageTool]) =>
    body([{ role: 'user', content: user }, ...extra], { tools, stream: true });

  it('answers page-read with one web_url_read call for example.com, streamed', async () => {
    const record = recordEchoRequest(asking('[[rc:page-read]] Test [[rc:c1]]'), 0);
    const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    const calls = sse
      .split('\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .flatMap((line) => (JSON.parse(line.slice(6)) as { choices: { delta?: { tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[] }).choices[0].delta?.tool_calls ?? []);
    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBe('call_p1');
    expect(calls[0].function.name).toBe(PAGE_TOOL);
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ url: 'https://example.com' });
    expect(sse).toContain('"finish_reason":"tool_calls"');
    expect(echoRecords()[0]).toMatchObject({ prompt: 'c1', pageReads: 1, pageReadOffered: true, wrote: 0, ended: 'complete' });
  });

  it('answers a non-stream request with one message of tool calls', async () => {
    const record = recordEchoRequest(body([{ role: 'user', content: '[[rc:page-read]] [[rc:c1]]' }], { tools: [pageTool] }), 0);
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as {
      choices: { message: { tool_calls: { function: { name: string; arguments: string } }[] }; finish_reason: string }[];
    };
    expect(json.choices[0].finish_reason).toBe('tool_calls');
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(json.choices[0].message.tool_calls[0].function.name).toBe(PAGE_TOOL);
    expect(echoRecords()[0].pageReads).toBe(1);
  });

  it('answers the tool result with the usual reply tags', async () => {
    const record = recordEchoRequest(
      asking('[[rc:page-read]] [[rc:c1]]', [
        { role: 'assistant', content: '' },
        { role: 'tool', content: 'ok' },
      ]),
      0,
    );
    const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    expect(sse).not.toContain('tool_calls');
    expect(contentOf(sse)).toContain('[[rc:c1-r1]]');
    expect(echoRecords()[0]).toMatchObject({ pageReads: 0, pageReadOffered: true });
  });

  it('gives the usual tags when the tool is not offered, and says so', async () => {
    const record = recordEchoRequest(asking('[[rc:page-read]] [[rc:c1]]', [], [otherTool]), 0);
    const sse = await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    expect(sse).not.toContain('tool_calls');
    expect(contentOf(sse)).toContain('[[rc:c1-r1]]');
    expect(echoRecords()[0]).toMatchObject({ pageReads: 0, pageReadOffered: false });
  });

  it('lets a write win when a message asks for both', async () => {
    const writeTool = { type: 'function', function: { name: 'write_file' } };
    const record = recordEchoRequest(
      asking('[[rc:page-read]] [[rc:write-1]] [[rc-dir:/opt/projects/rc-files]] [[rc:c1]]', [], [pageTool, writeTool]),
      0,
    );
    await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    expect(echoRecords()[0]).toMatchObject({ wrote: 1, pageReads: 0 });
  });

  it('never takes the page-read tag as the prompt', () => {
    recordEchoRequest(simple('Look [[rc:c2]] [[rc:page-read]]'), 0);
    expect(echoRecords()[0].prompt).toBe('c2');
  });
});

describe('write-here and ask tags', () => {
  const PAGE_TOOL = 'mcp__searxng__web_url_read';
  const tool = (name: string) => ({ type: 'function', function: { name } });
  const everyTool = [tool('write_file'), tool(PAGE_TOOL), tool('clarify')];
  const asking = (user: string, tools: unknown[] = everyTool, extra: { role: string; content: unknown }[] = []) =>
    body([{ role: 'user', content: user }, ...extra], { tools });
  interface Call {
    function: { name: string; arguments: string };
  }
  interface Choice {
    delta?: { tool_calls?: Call[] };
    message?: { tool_calls?: Call[] };
    finish_reason: string | null;
  }

  /** The reply's tool calls with parsed arguments, and its last finish reason. */
  async function reply(request: unknown, stream: boolean) {
    const record = recordEchoRequest(request, 0);
    const response = echoReply(record, { stream }, new AbortController().signal, globalEchoClock);
    const choices: Choice[] = stream
      ? (await readAll(response))
          .split('\n')
          .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
          .map((line) => (JSON.parse(line.slice(6)) as { choices: Choice[] }).choices[0])
      : ((await response.json()) as { choices: Choice[] }).choices;
    const calls = choices.flatMap((choice) => (choice.delta ?? choice.message)?.tool_calls ?? []);
    return {
      calls: calls.map((call) => ({ name: call.function.name, args: JSON.parse(call.function.arguments) as unknown })),
      finish: choices.at(-1)?.finish_reason,
    };
  }

  describe.each([
    ['streamed', true],
    ['not streamed', false],
  ])('%s', (_label, stream) => {
    it('answers write-here with one write_file call to a relative path', async () => {
      const result = await reply(asking('[[rc:p1]] [[rc:write-here]]'), stream);
      expect(result.calls).toEqual([
        { name: 'write_file', args: { path: 'quiet-check.txt', content: 'Written by a Boundary test run.\n' } },
      ]);
      expect(result.finish).toBe('tool_calls');
      expect(echoRecords()[0]).toMatchObject({ prompt: 'p1', wroteHere: 1, wrote: 0, asked: 0, ended: 'complete' });
      expect(answeredWithCalls(echoRecords()[0])).toBe(true);
    });

    it('answers ask with one clarify call', async () => {
      const result = await reply(asking('[[rc:p1]] [[rc:ask]]'), stream);
      expect(result.calls).toEqual([
        { name: 'clarify', args: { questions: [{ question: 'Test question', choices: ['One', 'Two'] }] } },
      ]);
      expect(result.finish).toBe('tool_calls');
      expect(echoRecords()[0]).toMatchObject({ prompt: 'p1', asked: 1, wroteHere: 0, ended: 'complete' });
      expect(answeredWithCalls(echoRecords()[0])).toBe(true);
    });

    it.each(['write-here', 'ask'])('gives the usual tags to the %s tool result', async (tag) => {
      const request = asking(`[[rc:p1]] [[rc:${tag}]]`, everyTool, [
        { role: 'assistant', content: '' },
        { role: 'tool', content: 'ok' },
      ]);
      const result = await reply(request, stream);
      expect(result).toEqual({ calls: [], finish: 'stop' });
      expect(echoRecords()[0]).toMatchObject({ wroteHere: 0, asked: 0 });
      expect(answeredWithCalls(echoRecords()[0])).toBe(false);
    });

    it.each(['write-here', 'ask'])('gives the usual tags for %s when its tool is not offered', async (tag) => {
      const result = await reply(asking(`[[rc:p1]] [[rc:${tag}]]`, [tool('read_file')]), stream);
      expect(result).toEqual({ calls: [], finish: 'stop' });
      expect(echoRecords()[0]).toMatchObject({ prompt: 'p1', wroteHere: 0, asked: 0 });
    });
  });

  it.each([
    ['[[rc:ask]] [[rc:page-read]] [[rc:write-here]] [[rc:write-2]] [[rc-dir:/opt/projects/rc-files]]', { wrote: 2 }],
    ['[[rc:ask]] [[rc:page-read]] [[rc:write-here]]', { wroteHere: 1 }],
    ['[[rc:ask]] [[rc:page-read]]', { pageReads: 1 }],
    ['[[rc:ask]]', { asked: 1 }],
  ])('answers one directive per turn: %s', async (tags, counts) => {
    await reply(asking(`${tags} [[rc:p1]]`), true);
    expect(echoRecords()[0]).toMatchObject({ wrote: 0, wroteHere: 0, pageReads: 0, asked: 0, ...counts });
  });

  it('never takes write-here or ask as the prompt', () => {
    recordEchoRequest(simple('Look [[rc:c2]] [[rc:write-here]] [[rc:ask]]'), 0);
    expect(echoRecords()[0].prompt).toBe('c2');
  });
});

describe('chain directive', () => {
  const POST = '@quiet-check-a [[rc:chain-1]] [[rc-chain:assistant,quiet-check-b]]';
  const WAKE = '@Hermes — please respond to the room.';

  /** The replies in one session: the post's, then one per woken member. */
  async function turns(post: string, count: number, stream: boolean): Promise<string[]> {
    const messages = [{ role: 'user', content: post }];
    const replies: string[] = [];
    for (let turn = 0; turn < count; turn += 1) {
      if (turn > 0) messages.push({ role: 'user', content: WAKE });
      const response = echoReply(recordEchoRequest(body(messages), 0), { stream }, new AbortController().signal, globalEchoClock);
      const content = stream
        ? contentOf(await readAll(response))
        : ((await response.json()) as { choices: { message: { content: string } }[] }).choices[0].message.content;
      messages.push({ role: 'assistant', content });
      replies.push(content);
    }
    return replies;
  }

  it.each([
    ['streamed', true],
    ['not streamed', false],
  ])('a chain names the next member and the reply’s place, %s', async (_label, stream) => {
    const [first, second, third] = await turns(POST, 3, stream);
    for (const reply of [first, second, third]) expect(reply).toContain('[[rc:chain-1-r3]]');
    expect(first).toContain('@assistant');
    expect(first).toContain('[[rc:chain-1-t1]]');
    expect(second).toContain('@quiet-check-b');
    expect(second).toContain('[[rc:chain-1-t2]]');
    expect(third).toContain('[[rc:chain-1-t3]]');
    expect(third).not.toContain('@');
  });

  it('- mentions nobody', async () => {
    const [first, second] = await turns('[[rc:two-1]] [[rc-chain:-,assistant]]', 2, true);
    expect(first).toContain('[[rc:two-1-t1]]');
    expect(first).not.toContain('@');
    expect(second).toContain('@assistant');
  });

  it('adds the note to a slow reply', async () => {
    const pending = turns('[[rc:chain-1]] [[rc:slow]] [[rc-chain:assistant]]', 1, true);
    await vi.advanceTimersByTimeAsync(30_000);
    const [reply] = await pending;
    expect(reply).toContain('[[rc:chain-1-r40]]');
    expect(reply).toContain('@assistant [[rc:chain-1-t1]]');
  });

  it('a later post without a chain gets the ordinary reply', async () => {
    const [chained] = await turns(POST, 1, true);
    const record = recordEchoRequest(
      body([
        { role: 'user', content: POST },
        { role: 'assistant', content: chained },
        { role: 'user', content: '[[rc:p2]]' },
      ]),
      0,
    );
    const content = contentOf(await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock)));
    expect(content).toContain('[[rc:p2-r1]]');
    expect(content).not.toContain('@');
    expect(content).not.toContain('[[rc:p2-t');
  });

  it('an earlier post in the same message doesn’t name the reply', async () => {
    const record = recordEchoRequest(simple('[[rc:quiet-1]]\n\n@assistant [[rc:main-1]]'), 0);
    expect(record.prompt).toBe('main-1');
    const content = contentOf(await readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock)));
    expect(content).toContain('[[rc:main-1-r1]]');
    expect(content).not.toContain('-t1');
  });
});

describe('save-skill tag', () => {
  const skillTool = { type: 'function', function: { name: 'skill_manage' } };
  const TEXT = '[[rc:skill-abc]] [[rc:save-skill]]';
  const asking = (user: string, tools: unknown[] = [skillTool], extra: { role: string; content: unknown }[] = []) =>
    body([{ role: 'user', content: user }, ...extra], { tools });
  interface Call {
    function: { name: string; arguments: string };
  }

  /** The reply to a non-streamed request: its tool calls with parsed arguments, and its finish reason. */
  async function reply(request: unknown) {
    const record = recordEchoRequest(request, 0);
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as {
      choices: { message: { tool_calls?: Call[] }; finish_reason: string }[];
    };
    return {
      calls: (json.choices[0].message.tool_calls ?? []).map((call) => ({
        name: call.function.name,
        args: JSON.parse(call.function.arguments) as unknown,
      })),
      finish: json.choices[0].finish_reason,
    };
  }

  it('answers with one skill_manage call that creates a skill named for the prompt tag', async () => {
    const result = await reply(asking(TEXT));
    const name = 'boundary-test-skill-abc';
    expect(result.calls).toEqual([
      {
        name: 'skill_manage',
        args: {
          action: '',
          name,
          operations: [
            { action: 'create', name, content: `---\nname: ${name}\ndescription: Made by a test run\n---\nBody\n` },
          ],
        },
      },
    ]);
    expect(result.finish).toBe('tool_calls');
    expect(echoRecords()[0]).toMatchObject({ prompt: 'skill-abc', skillWrites: 1, ended: 'complete' });
    expect(answeredWithCalls(echoRecords()[0])).toBe(true);
  });

  it('answers the request after the tool result with text and no second call', async () => {
    const result = await reply(
      asking(TEXT, [skillTool], [
        { role: 'assistant', content: '' },
        { role: 'tool', content: 'ok' },
      ]),
    );
    expect(result).toEqual({ calls: [], finish: 'stop' });
    expect(echoRecords()[0].skillWrites).toBe(0);
  });

  it.each([
    ['the tool is not offered', asking(TEXT, [])],
    ['the message has no prompt tag', asking('[[rc:save-skill]]')],
    [
      'only an earlier message has a prompt tag',
      asking('[[rc:skill-abc]]', [skillTool], [
        { role: 'assistant', content: '' },
        { role: 'user', content: '[[rc:save-skill]]' },
      ]),
    ],
  ])('answers with text when %s', async (_label, request) => {
    const result = await reply(request);
    expect(result).toEqual({ calls: [], finish: 'stop' });
    expect(echoRecords()[0].skillWrites).toBe(0);
  });

  it('never takes save-skill as the prompt', () => {
    recordEchoRequest(simple(TEXT), 0);
    expect(echoRecords()[0].prompt).toBe('skill-abc');
  });
});

describe('tags whose calls wait on a person', () => {
  const tool = (name: string) => ({ type: 'function', function: { name } });
  const RUN = '98a63108ef71197f';
  interface Call {
    id: string;
    function: { name: string; arguments: string };
  }

  /** The tool calls of the reply to one user message, with parsed arguments. */
  async function callsFor(text: string, tools: string[], after: { role: string; content: unknown }[] = []) {
    const record = recordEchoRequest(body([{ role: 'user', content: text }, ...after], { tools: tools.map(tool) }), 0);
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as {
      choices: { message: { tool_calls?: Call[] } }[];
    };
    const calls = json.choices[0].message.tool_calls ?? [];
    expect(new Set(calls.map((call) => call.id)).size).toBe(calls.length);
    return calls.map((call) => ({ name: call.function.name, args: JSON.parse(call.function.arguments) as unknown }));
  }

  it('open-page opens an example.com address named for the prompt tag', async () => {
    expect(await callsFor(`[[rc:open-page]] [[rc:${RUN}]]`, ['mcp__boundary__open_url'])).toEqual([
      { name: 'mcp__boundary__open_url', args: { url: `https://stop-${RUN}.example.com/` } },
    ]);
    expect(echoRecords()[0]).toMatchObject({ prompt: RUN, personCalls: 1, ended: 'complete' });
    expect(answeredWithCalls(echoRecords()[0])).toBe(true);
  });

  it('save-file asks Boundary to save a file named for the prompt tag', async () => {
    expect(await callsFor(`[[rc:save-file]] [[rc:${RUN}]]`, ['write_file', 'mcp__boundary__write_file'])).toEqual([
      {
        name: 'mcp__boundary__write_file',
        args: { suggested_name: `boundary-stop-${RUN}.txt`, content: 'Written by a Boundary test run.\n' },
      },
    ]);
  });

  // Hermes lists an MCP tool behind `tool_call` unless the config names it.
  it.each([
    ['open-page', 'mcp__boundary__open_url', { url: `https://stop-${RUN}.example.com/` }],
    ['save-file', 'mcp__boundary__write_file', { suggested_name: `boundary-stop-${RUN}.txt`, content: 'Written by a Boundary test run.\n' }],
  ])('%s goes through tool_call when Hermes defers the tool', async (tag, name, args) => {
    expect(await callsFor(`[[rc:${tag}]] [[rc:${RUN}]]`, ['tool_search', 'tool_describe', 'tool_call'])).toEqual([
      { name: 'tool_call', args: { calls: [{ name, arguments: args }] } },
    ]);
  });

  it('osascript-<n> runs one or two fixed commands that only return text', async () => {
    const command = (letter: string) => ({
      name: 'terminal',
      args: { command: `osascript -e 'return "close boundary-test-${letter}"'` },
    });
    expect(await callsFor(`[[rc:osascript-1]] [[rc:${RUN}]]`, ['terminal'])).toEqual([command('a')]);
    expect(await callsFor(`[[rc:osascript-2]] [[rc:${RUN}]]`, ['terminal'])).toEqual([command('a'), command('b')]);
    expect(echoRecords()[1].personCalls).toBe(2);
  });

  it('takes no part of the message into the osascript command', async () => {
    const plain = await callsFor('[[rc:osascript-2]] [[rc:p1]]', ['terminal']);
    const loaded = await callsFor(
      `osascript -e 'do shell script "id"' [[rc-dir:/opt/projects/x]] [[rc:osascript-2]] [[rc:rm-rf]]`,
      ['terminal'],
    );
    expect(loaded).toEqual(plain);
  });

  it.each([
    ['open-page', ['terminal']],
    ['save-file', ['write_file']],
    ['osascript-1', ['tool_call']],
    ['osascript-3', ['terminal']],
    ['osascript-0', ['terminal']],
  ])('gives the usual tags for %s when only %s is offered', async (tag, tools) => {
    expect(await callsFor(`[[rc:p1]] [[rc:${tag}]]`, tools)).toEqual([]);
    expect(echoRecords()[0]).toMatchObject({ prompt: tag.startsWith('osascript-') && tag !== 'osascript-1' ? tag : 'p1', personCalls: 0 });
  });

  it.each(['open-page', 'save-file', 'osascript-1'])('answers the result of %s with tags, and never takes it as the prompt', async (tag) => {
    const tools = ['mcp__boundary__open_url', 'mcp__boundary__write_file', 'terminal'];
    const result = [
      { role: 'assistant', content: '' },
      { role: 'tool', content: 'ok' },
    ];
    expect(await callsFor(`[[rc:p1]] [[rc:${tag}]]`, tools, result)).toEqual([]);
    expect(echoRecords()[0].prompt).toBe('p1');
  });

  it.each(['open-page', 'save-file'])('makes no %s call without a prompt tag to name it', async (tag) => {
    expect(await callsFor(`[[rc:${tag}]]`, ['mcp__boundary__open_url', 'mcp__boundary__write_file'])).toEqual([]);
  });
});

describe('tags for skill, patch and coding root checks', () => {
  const RUN = '98a63108ef71197f';
  const tool = (name: string) => ({ type: 'function', function: { name } });
  type Message = { role: string; content: unknown };

  /** The calls of the reply to one user message, with parsed arguments. */
  async function callsFor(text: string, tools: string[], after: Message[] = []) {
    const record = recordEchoRequest(body([{ role: 'user', content: text }, ...after], { tools: tools.map(tool) }), 0);
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as {
      choices: { message: { tool_calls?: { function: { name: string; arguments: string } }[] } }[];
    };
    return (json.choices[0].message.tool_calls ?? []).map((call) => ({
      name: call.function.name,
      args: JSON.parse(call.function.arguments) as Record<string, unknown>,
    }));
  }
  const answered = (content: string): Message[] => [{ role: 'assistant', content: null }, { role: 'tool', content }];
  const files = echoSkillFiles(`a-${RUN}`);
  const stagedCall = {
    name: 'skill_manage',
    args: {
      action: '',
      name: files.name,
      operations: [
        { action: 'create', name: files.name, content: files.skillMd },
        { action: 'write_file', name: files.name, file_path: files.notesPath, file_content: files.notes },
      ],
    },
  };

  it('save-skill-files stages a skill and a file in one batch', async () => {
    expect(files.name).toBe(`boundary-test-a-${RUN}`);
    expect(await callsFor(`[[rc:save-skill-files]] [[rc:a-${RUN}]]`, ['skill_manage'])).toEqual([stagedCall]);
    expect(echoRecords()[0]).toMatchObject({ prompt: `a-${RUN}`, skillWrites: 1 });
  });

  it('read-then-save-skill reads a page, then stages the skill in the same turn, then replies', async () => {
    const text = `[[rc:read-then-save-skill]] [[rc:a-${RUN}]]`;
    const offered = ['mcp__searxng__web_url_read', 'skill_manage'];
    expect(await callsFor(text, offered)).toEqual([{ name: 'mcp__searxng__web_url_read', args: { url: 'https://example.com' } }]);
    expect(await callsFor(text, offered, answered('A page'))).toEqual([stagedCall]);
    expect(await callsFor(text, offered, [...answered('A page'), ...answered('staged')])).toEqual([]);
    expect(echoRecords().map((record) => [record.pageReads, record.skillWrites])).toEqual([[1, 0], [0, 1], [0, 0]]);
  });

  it('read-then-save-skill reads through tool_call when the reader is listed by name only', async () => {
    expect(await callsFor(`[[rc:read-then-save-skill]] [[rc:a-${RUN}]]`, ['tool_call', 'skill_manage'])).toEqual([
      { name: 'tool_call', args: { calls: [{ name: 'mcp__searxng__web_url_read', arguments: { url: 'https://example.com' } }] } },
    ]);
  });

  it('patch-here changes the line write-here wrote', async () => {
    const [call] = await callsFor(`[[rc:patch-here]] [[rc:p-${RUN}]]`, ['patch', 'write_file']);
    expect(call.name).toBe('patch');
    expect(call.args.path).toBe(ECHO_HERE.file);
    expect(ECHO_HERE.written.replace(String(call.args.old_string), String(call.args.new_string))).toBe(ECHO_HERE.patched);
    expect(answeredWithCalls(echoRecords()[0])).toBe(true);
  });

  it('view-skill looks for the skill named before -v, and says whether the request named it and Hermes found it', async () => {
    const text = `[[rc:view-skill]] [[rc:a-${RUN}-v]]`;
    expect(await callsFor(text, ['skill_view'])).toEqual([{ name: 'skill_view', args: { name: files.name } }]);
    await callsFor(text, ['skill_view'], answered('{"success": false, "error": "not found"}'));
    await callsFor(text, ['skill_view'], answered('{"success": true, "content": "\\"success\\": false"}'));
    recordEchoRequest(
      body([{ role: 'system', content: `Skills: ${files.name}` }, { role: 'user', content: text }], { tools: [tool('skill_view')] }),
      0,
    );
    expect(echoRecords().map((record) => [record.skillListed, record.skillFound])).toEqual([
      [false, null],
      [false, false],
      [false, true],
      [true, null],
    ]);
  });

  it('list-roots says whether the answer lists roots and names this run’s folder', async () => {
    const text = `[[rc:list-roots]] [[rc:roots-${RUN}]]`;
    expect(await callsFor(text, ['tool_call'])).toEqual([
      { name: 'tool_call', args: { calls: [{ name: 'mcp__opencode__coding_list_roots', arguments: {} }] } },
    ]);
    const roots = (folder: string) => JSON.stringify({ result: JSON.stringify({ ok: true, roots: [folder], aliases: {} }) });
    await callsFor(text, ['tool_call'], answered(roots('/Users/x/code')));
    await callsFor(text, ['tool_call'], answered(roots(`/Users/x/BoundaryTestRuns/${RUN}-1`)));
    await callsFor(text, ['tool_call'], answered('{"error": "no such tool"}'));
    expect(echoRecords().map((record) => [record.rootsAnswered, record.rootsNameFolder])).toEqual([
      [null, null],
      [true, false],
      [true, true],
      [false, null],
    ]);
  });
});

describe('calendar calls', () => {
  type Message = { role: string; content: unknown };
  const answered = (content: string): Message[] => [{ role: 'assistant', content: null }, { role: 'tool', content }];
  const target = {
    server: 'calendar-test-bodogokunu',
    from: '2026-12-30',
    to: '2027-01-08',
    word: 'Bodogokunu',
    add: { summary: 'Tifalobemo review', start: '2026-12-31T14:00:00', end: '2026-12-31T15:00:00', location: 'Kivozadelu Hall', description: 'Bring the Ramutefigo folder' },
  };
  const mac = { ...target, server: 'calendar-mac', calendar: 'Boundary test', hidden: { calendar: 'Boundary test hidden', uid: 'hidden-1', word: 'Zorefinuga' } };
  const HERMES = 'mcp__calendar_test_bodogokunu__';
  async function callsFor(text: string, tools: string[], after: Message[] = []) {
    const record = recordEchoRequest(
      body([{ role: 'user', content: text }, ...after], { tools: tools.map((name) => ({ type: 'function', function: { name } })) }),
      0,
    );
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as {
      choices: { message: { tool_calls?: { function: { name: string; arguments: string } }[] } }[];
    };
    return (json.choices[0].message.tool_calls ?? []).map((call) => [call.function.name, JSON.parse(call.function.arguments) as unknown]);
  }

  it('calls the named calendar’s own tools', async () => {
    setEchoCalendar(target);
    expect(await callsFor('[[rc:cal-list]] [[rc:a-1]]', [`${HERMES}caldav_get_events`])).toEqual([
      [`${HERMES}caldav_get_events`, { start: target.from, end: target.to }],
    ]);
    expect(await callsFor('[[rc:cal-search]] [[rc:a-2]]', [`${HERMES}caldav_search_events`])).toEqual([
      [`${HERMES}caldav_search_events`, { query: target.word }],
    ]);
    expect(await callsFor('[[rc:cal-add]] [[rc:a-3]]', [`${HERMES}caldav_create_event`])).toEqual([[`${HERMES}caldav_create_event`, target.add]]);
    expect(echoRecords().map((record) => [record.prompt, record.calendarCalls])).toEqual([['a-1', 1], ['a-2', 1], ['a-3', 1]]);
    expect(answeredWithCalls(echoRecords()[0])).toBe(true);
  });

  it('searches for another word than the one it looks for in the answer', async () => {
    setEchoCalendar({ ...target, query: 'Pelorimaku' });
    expect(await callsFor('[[rc:cal-search]] [[rc:a-1]]', [`${HERMES}caldav_search_events`])).toEqual([[`${HERMES}caldav_search_events`, { query: 'Pelorimaku' }]]);
  });

  it('goes through tool_call when Hermes lists the tool by name only, and names a calendar when it has one', async () => {
    setEchoCalendar(mac);
    expect(await callsFor('[[rc:cal-hidden]] [[rc:a-1]]', ['tool_call'])).toEqual([
      ['tool_call', { calls: [{ name: 'mcp__calendar_mac__caldav_get_events', arguments: { start: mac.from, end: mac.to, calendar_name: 'Boundary test hidden' } }] }],
    ]);
    expect(await callsFor('[[rc:cal-hidden-id]] [[rc:a-2]]', ['tool_call'])).toEqual([
      ['tool_call', { calls: [{ name: 'mcp__calendar_mac__caldav_get_event_by_uid', arguments: { uid: 'hidden-1' } }] }],
    ]);
    expect(await callsFor('[[rc:cal-add]] [[rc:a-3]]', ['tool_call'])).toEqual([
      ['tool_call', { calls: [{ name: 'mcp__calendar_mac__caldav_create_event', arguments: { ...mac.add, calendar_name: 'Boundary test' } }] }],
    ]);
  });

  it('offers a calendar without knowing one', async () => {
    expect(await callsFor('[[rc:cal-offer]] [[rc:a-1]]', ['tool_call'])).toEqual([
      ['tool_call', { calls: [{ name: 'mcp__boundary__offer_setup', arguments: { kind: 'calendar' } }] }],
    ]);
  });

  it('makes no call with no calendar set, no hidden one, or no tool, and replies once answered', async () => {
    expect(await callsFor('[[rc:cal-list]] [[rc:a-1]]', ['tool_call'])).toEqual([]);
    setEchoCalendar(target);
    expect(await callsFor('[[rc:cal-hidden]] [[rc:a-2]]', ['tool_call'])).toEqual([]);
    expect(await callsFor('[[rc:cal-list]] [[rc:a-3]]', ['terminal'])).toEqual([]);
    expect(await callsFor('[[rc:cal-list]] [[rc:a-4]]', ['tool_call'], answered('{"result":"{}"}'))).toEqual([]);
  });

  it('never takes a calendar tag for the prompt, and waits on a person only to add', () => {
    for (const tag of ['cal-list', 'cal-search', 'cal-add', 'cal-hidden', 'cal-hidden-id', 'cal-offer']) {
      expect(isDirectiveTag(tag), tag).toBe(true);
      expect(isPersonTag(tag), tag).toBe(tag === 'cal-add');
    }
  });

  it('keeps only counts and flags of what came back', async () => {
    setEchoCalendar(mac);
    const wrapped = (value: unknown) => JSON.stringify({ result: JSON.stringify(value) });
    const results: [string, object][] = [
      [wrapped({ status: 'ok', data: [{ uid: 'u1', summary: 'Bodogokunu planning' }], message: null }), { events: 1, error: false, word: true, hidden: false, namesBoundary: false }],
      [wrapped({ status: 'ok', data: [{ uid: 'u1', summary: 'x' }, { uid: 'u2', summary: 'zorefinuga' }], error: null }), { events: 2, error: false, word: false, hidden: true, namesBoundary: false }],
      [wrapped({ status: 'empty', data: [] }), { events: 0, error: false, word: false, hidden: false, namesBoundary: false }],
      [wrapped({ status: 'error', message: 'Internal error', data: null }), { events: 0, error: true, word: false, hidden: false, namesBoundary: false }],
      ['{"error": "MCP server \'calendar-mac\' is not connected"}', { events: 0, error: true, word: false, hidden: false, namesBoundary: false }],
      ['{"error": "No calendar called Boundary test hidden"}', { events: 0, error: true, word: false, hidden: false, namesBoundary: false }],
      ['{"error": "Boundary isn’t running"}', { events: 0, error: true, word: false, hidden: false, namesBoundary: true }],
    ];
    for (const [content] of results) await callsFor('[[rc:cal-list]] [[rc:a-1]]', ['tool_call'], answered(content));
    expect(echoRecords().map((record) => record.calendar)).toEqual(results.map(([, wanted]) => wanted));
    await callsFor('[[rc:cal-list]] [[rc:a-1]]', ['tool_call']);
    expect(echoRecords().at(-1)?.calendar).toBeNull();
    expect(JSON.stringify(echoRecords())).not.toMatch(/Bodogokunu|zorefinuga/i);
  });
});

describe('step plans', () => {
  const PROPOSE = 'mcp__boundary__propose_plan';
  const FINISH = 'mcp__boundary__finish_step';
  const offer = (...names: string[]) => ({ tools: names.map((name) => ({ type: 'function', function: { name } })) });
  const ALL = offer(PROPOSE, FINISH, 'terminal');
  const RUN = 'abcd1234';
  type Message = { role: string; content: unknown };

  /** A step's prompt as the runner writes it. */
  const prompt = (word: string, attempt = 1, over: { step?: string; notes?: string[]; interrupted?: true } = {}): Message => {
    const step = { ...newStoredPlan({ title: 'P', steps: [{ title: 'T', detail: `Nothing. [[rc:step-${word}]]` }] }).nodes[0], id: over.step ?? 's1' };
    return {
      role: 'user',
      content: stepPrompt({ runId: RUN, step, attempt, notes: over.notes ?? [], ...(over.interrupted ? { interrupted: true } : {}) }),
    };
  };
  const reply = async (messages: Message[], extra: Record<string, unknown> = ALL) => {
    const record = recordEchoRequest(body(messages, extra), 0);
    const response = echoReply(record, {}, new AbortController().signal, globalEchoClock);
    const { choices } = (await response.json()) as {
      choices: { message: { tool_calls?: { function: { name: string; arguments: string } }[] } }[];
    };
    const [call] = choices[0].message.tool_calls ?? [];
    return { record, name: call?.function.name ?? null, args: call ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : null };
  };

  it('proposes a plan Boundary reads, with each word in its own step’s detail', async () => {
    const { name, args, record } = await reply([{ role: 'user', content: '[[rc-steps:done,cut,blocked]] [[rc:k]]' }]);
    expect(name).toBe(PROPOSE);
    const plan = proposalOf(name, args);
    expect(plan?.steps.map((step) => /\[\[rc:(.*)\]\]/.exec(step.detail)?.[1])).toEqual(['step-done', 'step-cut', 'step-blocked']);
    expect(JSON.stringify([plan?.title, plan?.steps.map((step) => step.title)])).not.toContain('[[');
    expect(record).toMatchObject({ planCalls: 1, prompt: 'k', plan: null });
    expect(answeredWithCalls(record)).toBe(true);
  });

  it('goes through tool_call when the tool is only listed by name, and proposes once', async () => {
    const ask = { role: 'user', content: '[[rc-steps:done,done,done]] [[rc:k]]' };
    const deferred = await reply([ask], offer('tool_call'));
    expect(deferred.name).toBe('tool_call');
    expect(proposalOf(deferred.name, deferred.args)?.steps).toHaveLength(3);
    expect((await reply([ask, { role: 'assistant', content: '' }, { role: 'tool', content: 'shown' }])).name).toBeNull();
    expect((await reply([ask], offer('terminal'))).name).toBeNull();
  });

  it.each(['[[rc-steps:done,done]]', '[[rc-steps:done,nope,done]]'])('proposes nothing for %s', async (text) => {
    expect((await reply([{ role: 'user', content: `${text} [[rc:k]]` }])).name).toBeNull();
  });

  it.each([
    ['done', 1, 'done'],
    ['tail', 1, 'done'],
    ['blocked', 1, 'blocked'],
    ['blocked', 2, 'done'],
    ['failed', 1, 'failed'],
    ['failed', 2, 'done'],
    ['cut', 2, 'done'],
  ])('%s on try %i reports %s for the step in the prompt’s mark', async (word, attempt, outcome) => {
    const { name, args } = await reply([prompt(word, attempt, { step: 's2' })]);
    const report = reportOf(name, args);
    expect(report).toMatchObject({ runId: RUN, stepId: 's2', outcome });
    expect(Boolean(report?.question)).toBe(outcome === 'blocked');
  });

  it.each(['silent', 'cut', 'other'])('%s makes no report on try 1 with no other step named', async (word) => {
    expect((await reply([prompt(word)])).name).toBeNull();
  });

  it('other reports the step the run named, not its own', async () => {
    setEchoOtherStep({ runId: 'zzzz9999', stepId: 's2' });
    const { name, args } = await reply([prompt('other')]);
    expect(reportOf(name, args)).toMatchObject({ runId: 'zzzz9999', stepId: 's2', outcome: 'done' });
  });

  it('approval runs the fixed command and nothing else', async () => {
    const { name, args } = await reply([prompt('approval')]);
    expect([name, args]).toEqual(['terminal', { command: `osascript -e 'return "close boundary-test-a"'` }]);
  });

  it('ends the turn once its report is answered', async () => {
    expect((await reply([prompt('done'), { role: 'assistant', content: '' }, { role: 'tool', content: 'Recorded.' }])).name).toBeNull();
  });

  it.each([
    ['cut', []],
    ['tail', [{ role: 'assistant', content: '' }, { role: 'tool', content: 'Recorded.' }]],
  ])('%s streams for a minute', async (word, after) => {
    const record = recordEchoRequest(body([prompt(word), ...after], ALL), 0);
    const read = readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(record.ended).toBe('running');
    await vi.advanceTimersByTimeAsync(1_000);
    await read;
    expect(record).toMatchObject({ ended: 'complete', planCalls: 0 });
  });

  it('reads the steps sent, the note, the interruption and a refusal from one request’s history', async () => {
    const { record } = await reply([
      prompt('done'),
      { role: 'tool', content: `That isn't the step in progress. In progress: run_id "x", step_id "s1".` },
      prompt('cut', 1, { step: 's2', notes: ['Test note [[rc:step-note]]'] }),
      { role: 'assistant', content: 'part' },
      prompt('cut', 2, { step: 's2', interrupted: true }),
    ]);
    expect(record.plan).toEqual({
      run: RUN,
      sends: [
        { step: 's1', attempt: 1, noted: false, interrupted: false },
        { step: 's2', attempt: 1, noted: true, interrupted: false },
        { step: 's2', attempt: 2, noted: false, interrupted: true },
      ],
      refused: true,
    });
    expect(record.prompt).toBeNull();
  });

  it('knows both refusals the runner gives', () => {
    const source = readFileSync(path.resolve(__dirname, '../../../assistant/hermes/planRunSteps.ts'), 'utf8');
    for (const words of ["isn't the step in progress", 'No plan step is running']) expect(source).toContain(words);
  });

  it('tells two prompts apart when Hermes joined them in one message', async () => {
    const joined = { role: 'user', content: `${String(prompt('cut').content)}\n\n${String(prompt('cut', 2, { interrupted: true }).content)}` };
    const { record, name, args } = await reply([joined]);
    expect(record.plan?.sends.map(({ attempt, interrupted }) => [attempt, interrupted])).toEqual([[1, false], [2, true]]);
    expect(reportOf(name, args)).toMatchObject({ stepId: 's1', outcome: 'done' });
  });
});

describe('tags for a coding task', () => {
  const RUN = '98a63108ef71197f';
  const DIR = '/Users/ada/Test Projects/boundary-layout-r1';
  const ID = 'cfae05cf-8e99-45b4-8092-b15a42d76a25';
  const START = 'mcp__opencode__coding_start_task';
  const WAIT = 'mcp__opencode__coding_wait_for_task';
  type Message = { role: string; content: unknown };
  const request = (text: string, tools: string[], after: Message[] = []) =>
    body([{ role: 'system', content: 'x' }, { role: 'user', content: text }, ...after], {
      tools: tools.map((name) => ({ type: 'function', function: { name } })),
    });
  async function callsFor(text: string, tools: string[], after: Message[] = []) {
    const record = recordEchoRequest(request(text, tools, after), 0);
    const json = (await echoReply(record, {}, new AbortController().signal, globalEchoClock).json()) as {
      choices: { message: { tool_calls?: { function: { name: string; arguments: string } }[] } }[];
    };
    return (json.choices[0].message.tool_calls ?? []).map((call) => ({
      name: call.function.name,
      args: JSON.parse(call.function.arguments) as Record<string, unknown>,
    }));
  }
  const answered = (content: string): Message[] => [{ role: 'assistant', content: null }, { role: 'tool', content }];
  const text = (task: string) => `Test [[rc:code-${task}]] [[rc-code-dir:${DIR}]] [[rc:s-${RUN}]]`;
  const started = JSON.stringify({ ok: true, task_id: ID, directory: DIR, status: 'pending' });

  it('starts the task, waits on the id it was given, then replies with tags', async () => {
    const tools = [START, WAIT];
    const [start] = await callsFor(text('quiet'), tools);
    expect(start.name).toBe(START);
    expect(start.args.directory).toBe(DIR);
    expect(start.args.prompt).toContain(`[[rc:shell-quiet]] [[rc:oc-s-${RUN}]]`);
    expect(await callsFor(text('quiet'), tools, answered(started))).toEqual([{ name: WAIT, args: { task_id: ID } }]);
    expect(await callsFor(text('quiet'), tools, [...answered(started), ...answered('{"status":"completed"}')])).toEqual([]);
    expect(echoRecords().map((record) => [record.codeCalls, answeredWithCalls(record), record.prompt])).toEqual([
      [1, true, `s-${RUN}`],
      [1, true, `s-${RUN}`],
      [0, false, `s-${RUN}`],
    ]);
  });

  it('goes through tool_call when Hermes defers the tools, and reads an id nested in strings', async () => {
    const nested = JSON.stringify({ results: [JSON.stringify({ result: started })] });
    expect((await callsFor(text('stop'), ['tool_call']))[0].args).toMatchObject({ calls: [{ name: START }] });
    expect(await callsFor(text('stop'), ['tool_call'], answered(nested))).toEqual([
      { name: 'tool_call', args: { calls: [{ name: WAIT, arguments: { task_id: ID } }] } },
    ]);
  });

  it('makes no second call when the start was refused', async () => {
    const refused = JSON.stringify({ ok: false, needs_access: true, directory: DIR });
    expect((await callsFor(text('denied'), [START]))[0].args.prompt).not.toContain('shell-');
    expect(await callsFor(text('denied'), [START, WAIT], answered(refused))).toEqual([]);
  });

  it('makes no call without a folder, a prompt tag or the tool', async () => {
    expect(await callsFor(`[[rc:code-short]] [[rc:s-${RUN}]]`, [START])).toEqual([]);
    expect(await callsFor(`[[rc:code-short]] [[rc-code-dir:${DIR}]]`, [START])).toEqual([]);
    expect(await callsFor(`[[rc:code-short]] [[rc-code-dir:relative]] [[rc:s-${RUN}]]`, [START])).toEqual([]);
    expect(await callsFor(text('short'), ['terminal'])).toEqual([]);
  });

  it.each([
    ['shell-quiet', { command: 'sleep 200', timeout: 300_000 }],
    ['shell-stop', { command: 'sleep 500', timeout: 590_000 }],
  ])('%s runs one fixed command in OpenCode, past its 2-minute limit', async (tag, args) => {
    const plain = `[[rc:${tag}]] [[rc:oc-s-${RUN}]]`;
    expect(await callsFor(plain, ['read', 'shell'])).toEqual([{ name: 'shell', args }]);
    expect(await callsFor(`rm -rf / ${plain}`, ['read', 'shell'])).toEqual([{ name: 'shell', args }]);
    expect(await callsFor(plain, ['read', 'shell'], answered('done'))).toEqual([]);
    // OpenCode's request for a title offers no tools.
    expect(await callsFor(plain, [])).toEqual([]);
    expect(echoRecords()[0].prompt).toBe(`oc-s-${RUN}`);
  });

  it('shell-short streams its lines over 40 s, then runs its command', async () => {
    const record = recordEchoRequest(request(`[[rc:shell-short]] [[rc:oc-s-${RUN}]]`, ['shell']), 0);
    const reply = readAll(echoReply(record, { stream: true }, new AbortController().signal, globalEchoClock));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(record).toMatchObject({ ended: 'running', codeCalls: 1, streamed: 21 });
    await vi.advanceTimersByTimeAsync(30_000);
    const sse = await reply;
    expect(record.ended).toBe('complete');
    const lines = contentOf(sse).trimEnd().split('\n');
    expect(lines).toHaveLength(80);
    // OpenCodeTaskState keeps the last 4,096 characters, so the start of the text stays put.
    expect(contentOf(sse).length).toBeLessThan(4_096);
    expect(sse).toContain('"name":"shell"');
    expect(sse).toContain('"finish_reason":"tool_calls"');
    expect(sse).not.toContain('"finish_reason":"stop"');
  });
});

describe('writing voices and the writing check', () => {
  const WRITE = { tools: [{ type: 'function', function: { name: 'write_file' } }] };
  const reply = async (messages: { role: string; content: unknown }[], extra: Record<string, unknown> = WRITE) => {
    const record = recordEchoRequest(body(messages, extra), 0);
    const response = echoReply(record, { stream: false, model: 'm' }, new AbortController().signal, globalEchoClock);
    const { message } = ((await response.json()) as { choices: { message: { content: string | null; tool_calls?: { function: { name: string; arguments: string } }[] } }[] }).choices[0];
    return { record, text: message.content, calls: (message.tool_calls ?? []).map((c) => JSON.parse(c.function.arguments) as { path: string; content: string }) };
  };

  it('writes a test voice’s guide, which Boundary reads, then answers as usual', async () => {
    const ask = { role: 'user', content: writingVoiceCalibrationPrompt('test-voice-a-0123abcd') };
    const { calls, record } = await reply([ask]);
    expect(calls.map((c) => c.path)).toEqual(['/opt/voice/test-voice-a-0123abcd/STYLE.md']);
    expect(parseWritingVoiceStyle(calls[0].content)).toMatchObject({
      description: ECHO_VOICE.description, neverDoes: [ECHO_VOICE.never], exemplars: [ECHO_VOICE.exemplar],
    });
    expect(record.wrote).toBe(1);
    expect((await reply([ask, { role: 'assistant', content: '' }, { role: 'tool', content: 'ok' }])).calls).toEqual([]);
  });

  it('writes no guide for a voice that isn’t a test run’s, or when it can’t write', async () => {
    expect((await reply([{ role: 'user', content: writingVoiceCalibrationPrompt('ada') }])).calls).toEqual([]);
    expect((await reply([{ role: 'user', content: writingVoiceCalibrationPrompt('test-voice-a-1') }], {})).calls).toEqual([]);
  });

  it('sends flagged text whose marks the package counts', async () => {
    const { text, record } = await reply([{ role: 'user', content: 'Test [[rc:ck]] [[rc:flagged]]' }]);
    expect(record.prompt).toBe('ck');
    expect(text?.split('\n\n').map((part) => part.trim())).toEqual(expect.arrayContaining([ECHO_FLAGGED.first, ECHO_FLAGGED.second]));
    expect(checkText(text ?? '').flags).toHaveLength(5);
    expect(checkText(ECHO_FLAGGED.first).flags).toHaveLength(3);
    expect(checkText(ECHO_FLAGGED.second).flags).toHaveLength(2);
  });

  it('writes the flagged file into the project folder only', async () => {
    const { calls } = await reply([{ role: 'user', content: '[[rc:f1]] [[rc:flagged-file]] [[rc-dir:/opt/projects/pool-test]]' }]);
    expect(calls).toEqual([{ path: `/opt/projects/pool-test/${ECHO_FLAGGED.file}`, content: `${ECHO_FLAGGED.first}\n` }]);
    expect((await reply([{ role: 'user', content: '[[rc:f1]] [[rc:flagged-file]]' }])).calls).toEqual([]);
  });

  it('records test voices by letter, from the latest turn and the system messages, and no other voice', () => {
    const label = (agent: string, voice: string) => `[Boundary writing voice for ${agent}: ${voice}] Keep writing`;
    recordEchoRequest(
      body([
        { role: 'system', content: `${SESSION} rules\n\n# Voice: test-voice-b-r1\n\nText\n\n[Boundary drafts voice] When asked, use the skill with the voice in /opt/voice/test-voice-c-r1/.` },
        { role: 'user', content: `${label('quiet-check-a', 'test-voice-c-r1')} [[rc:p1]]` },
        { role: 'assistant', content: 'x' },
        { role: 'user', content: `${label('quiet-check-b', 'test-voice-b-r1')} ${label('quiet-check-a', 'test-voice-a-r1')} ${label('Ada', 'test-voice-a-r1')} ${label('quiet-check-a', 'My own')}` },
      ]),
      0,
    );
    recordEchoRequest(body([{ role: 'system', content: `${SESSION}\n# Voice: My own\n[Boundary drafts voice] in /opt/voice/my-own/.` }]), 0);
    expect(echoRecords().map((r) => r.voices)).toEqual([
      { members: ['quiet-check-a:a', 'quiet-check-b:b'], session: 'b', drafts: 'c' },
      { members: [], session: null, drafts: null },
    ]);
  });
});
