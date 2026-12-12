/**
 * The echo mode of the pool's dev stand-ins. It records which `[[rc:<tag>]]` tags each request
 * carried, and answers with reply tags of its own, so a test package can see what reached the
 * model and can stop a slowly streamed reply part-way. Nothing but tags, roles and flags is
 * recorded; message text never is.
 *
 * Two kinds of tag are never the prompt: `file-<name>`, which a test fixture file carries so a
 * run can see the file reached the model, and `write-<n>`, which asks for `n` `write_file` calls
 * into the folder the message names with `[[rc-dir:/opt/projects/<folder>]]`. The writes come
 * first, once per user turn, when the request offers `write_file`; the reply to their results is
 * the usual tags.
 */

import { TOOLS_OFF_TURN_CONTEXT } from '../../../../shared/toolsSwitch';

export interface EchoRecord {
  seq: number;
  at: number;
  tools: boolean;
  messages: { role: string; tags: string[] }[];
  /** The last tag of the last user message that has one, other than `slow`. */
  prompt: string | null;
  voiceTurn: boolean;
  voiceSession: boolean;
  /** The Tools switch's off note is in a user message after the last assistant message. */
  toolsOffTurn: boolean;
  /** How many tools the request offered. */
  toolCount: number;
  /** The offered tools' function names, sorted and comma-joined, so two requests' tool sets compare as strings. */
  toolNames: string;
  streamed: number;
  ended: 'running' | 'complete' | 'cancelled';
  /** How many `write_file` calls this request's reply made; 0 for a reply of tags. */
  wrote: number;
}

export interface EchoClock {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Reads the globals at call time, so fake timers installed later still apply. */
export const globalEchoClock: EchoClock = {
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const RING_SIZE = 50;
const FAST_TAGS = 3;
const SLOW_TAGS = 40;
const SLOW_INTERVAL_MS = 500;
const TAG_PATTERN = /\[\[rc:([a-z0-9-]{1,24})\]\]/g;
const TURN_VOICE_HEADER = '[Boundary writing voice for this message]';
const SESSION_VOICE_HEADER = '[Boundary writing voice]';
/** The reply-tag prefix when the request had no tagged user message. */
const NO_PROMPT = 'none';
/** Tags that direct the stand-in or mark a fixture file, never the prompt. */
const NOT_PROMPT = /^(slow|file-.*|write-\d+)$/;
const WRITE_TAG = /^write-(\d{1,2})$/;
const MAX_WRITES = 20;
/** The folder `write-<n>` writes into: a project folder in the stack's container, by name. */
const DIR_PATTERN = /\[\[rc-dir:(\/opt\/projects\/[A-Za-z0-9._-]+)\]\]/;
const WRITE_TOOL = 'write_file';

let ring: EchoRecord[] = [];
let nextSeq = 1;

interface ParsedMessage {
  role: string;
  text: string;
  tags: string[];
  /** The `rc-dir` folder the message names, if any. */
  dir: string | null;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const text = (part as { text?: unknown } | null)?.text;
      return typeof text === 'string' ? text : '';
    })
    .join('\n');
}

function parseMessages(body: unknown): ParsedMessage[] {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => {
    const entry = message as { role?: unknown; content?: unknown } | null;
    const text = contentText(entry?.content);
    return {
      role: typeof entry?.role === 'string' ? entry.role : 'unknown',
      text,
      tags: [...text.matchAll(TAG_PATTERN)].map((match) => match[1]),
      dir: DIR_PATTERN.exec(text)?.[1] ?? null,
    };
  });
}

function promptOf(messages: ParsedMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role !== 'user') continue;
    const tags = messages[index].tags.filter((tag) => !NOT_PROMPT.test(tag));
    if (tags.length > 0) return tags[tags.length - 1];
  }
  return null;
}

function toolNamesOf(tools: unknown[]): string {
  return tools
    .map((tool) => {
      const entry = tool as { name?: unknown; function?: { name?: unknown } } | null;
      const name = entry?.function?.name ?? entry?.name;
      return typeof name === 'string' ? name : '';
    })
    .sort()
    .join(',');
}

/**
 * The writes the request asks for: `write-<n>` and `rc-dir` in the last user message, with no
 * tool result after it yet, and `write_file` offered. Null when it asks for none.
 */
function writesOf(messages: ParsedMessage[], toolNames: string): { count: number; dir: string } | null {
  const lastUser = messages.map((message) => message.role).lastIndexOf('user');
  if (lastUser < 0 || !toolNames.split(',').includes(WRITE_TOOL)) return null;
  if (messages.slice(lastUser + 1).some((message) => message.role === 'tool')) return null;
  const { tags, dir } = messages[lastUser];
  const count = tags.map((tag) => WRITE_TAG.exec(tag)).find(Boolean)?.[1];
  if (!count || !dir) return null;
  const n = Number(count);
  return n >= 1 && n <= MAX_WRITES ? { count: n, dir } : null;
}

/** The writes each recorded request asked for, by seq; only the reply reads them. */
const pendingWrites = new Map<number, { count: number; dir: string }>();

/** Records one request in the ring and returns the stored record, which a reply keeps updating. */
export function recordEchoRequest(body: unknown, now: number): EchoRecord {
  const messages = parseMessages(body);
  const lastAssistant = messages.map((message) => message.role).lastIndexOf('assistant');
  const rawTools = (body as { tools?: unknown } | null)?.tools;
  const tools = Array.isArray(rawTools) ? rawTools : [];
  const latestTurn = messages.slice(lastAssistant + 1).filter((message) => message.role === 'user');
  const record: EchoRecord = {
    seq: nextSeq,
    at: now,
    tools: tools.length > 0,
    messages: messages.map((message) => ({ role: message.role, tags: message.tags })),
    prompt: promptOf(messages),
    voiceTurn: latestTurn.some((message) => message.text.includes(TURN_VOICE_HEADER)),
    voiceSession: messages.some((message) => message.role === 'system' && message.text.includes(SESSION_VOICE_HEADER)),
    toolsOffTurn: latestTurn.some((message) => message.text.includes(TOOLS_OFF_TURN_CONTEXT)),
    toolCount: tools.length,
    toolNames: toolNamesOf(tools),
    streamed: 0,
    ended: 'running',
    wrote: 0,
  };
  const writes = writesOf(messages, record.toolNames);
  if (writes) pendingWrites.set(record.seq, writes);
  nextSeq += 1;
  ring.push(record);
  if (ring.length > RING_SIZE) {
    for (const old of ring.slice(0, -RING_SIZE)) pendingWrites.delete(old.seq);
    ring = ring.slice(-RING_SIZE);
  }
  return record;
}

/** Copies of the recorded requests, oldest first. */
export function echoRecords(): readonly EchoRecord[] {
  return ring.map((record) => ({ ...record, messages: record.messages.map((message) => ({ ...message, tags: [...message.tags] })) }));
}

export function resetEchoForTests(): void {
  ring = [];
  nextSeq = 1;
  pendingWrites.clear();
}

/** Names the tags the request carried, without brackets so the line is not itself a tag. */
function summaryLine(record: EchoRecord): string {
  const parts = record.messages.filter((message) => message.tags.length > 0).map((message) => `${message.role} ${message.tags.join(', ')}`);
  return parts.length > 0 ? parts.join(' · ') : 'no tags';
}

/** Whether the last user message holds the `slow` directive. */
function isSlow(record: EchoRecord): boolean {
  for (let index = record.messages.length - 1; index >= 0; index -= 1) {
    if (record.messages[index].role === 'user') return record.messages[index].tags.includes('slow');
  }
  return false;
}

const USAGE = { prompt_tokens: 1_000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 600 } };

/** One server-sent event of a streamed chat completion. */
const sseChunk = (model: string, choice: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
  `data: ${JSON.stringify({ id: 'dev-echo', object: 'chat.completion.chunk', model, choices: [{ index: 0, ...choice }], ...extra })}\n\n`;

/** `w01.txt`, `w02.txt`… so a listing sorts them in the order they were written. */
const writtenName = (n: number): string => `w${String(n).padStart(2, '0')}.txt`;

/** The `write_file` calls for `writes`, each with a short fixed line and no tag. */
function writeCalls(writes: { count: number; dir: string }) {
  return Array.from({ length: writes.count }, (_, index) => ({
    id: `call_w${index + 1}`,
    type: 'function' as const,
    function: {
      name: WRITE_TOOL,
      arguments: JSON.stringify({ path: `${writes.dir}/${writtenName(index + 1)}`, content: 'Written by a Boundary test run.\n' }),
    },
  }));
}

/** A reply of `write_file` calls, streamed or not; it ends at once with finish reason `tool_calls`. */
function writeReply(record: EchoRecord, writes: { count: number; dir: string }, stream: boolean, model: string): Response {
  const calls = writeCalls(writes);
  record.wrote = calls.length;
  record.ended = 'complete';
  if (!stream) {
    return Response.json({
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
      usage: USAGE,
    });
  }
  const chunk = (choice: Record<string, unknown>, extra?: Record<string, unknown>): string => sseChunk(model, choice, extra);
  const text =
    chunk({ delta: { role: 'assistant', content: null, tool_calls: calls.map((call, index) => ({ index, ...call })) }, finish_reason: null }) +
    chunk({ delta: {}, finish_reason: 'tool_calls' }, { usage: USAGE }) +
    'data: [DONE]\n\n';
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}

export function echoReply(
  record: EchoRecord,
  request: { stream?: boolean; model?: string },
  signal: AbortSignal,
  clock: EchoClock,
): Response {
  const writes = pendingWrites.get(record.seq);
  pendingWrites.delete(record.seq);
  if (writes) return writeReply(record, writes, Boolean(request.stream), request.model ?? 'dev');
  const prompt = record.prompt ?? NO_PROMPT;
  const slow = isSlow(record);
  const total = slow ? SLOW_TAGS : FAST_TAGS;
  const tag = (n: number): string => `[[rc:${prompt}-r${n}]]`;
  const summary = summaryLine(record);
  const model = request.model ?? 'dev';

  if (!request.stream) {
    const tags = Array.from({ length: total }, (_, index) => tag(index + 1)).join(' ');
    record.streamed = total;
    record.ended = 'complete';
    return Response.json({
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: `${tags}\n${summary}` }, finish_reason: 'stop' }],
      usage: USAGE,
    });
  }

  const chunk = (choice: Record<string, unknown>, extra?: Record<string, unknown>): string => sseChunk(model, choice, extra);
  const encoder = new TextEncoder();
  let timer: unknown = null;
  let stopped = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    signal.removeEventListener('abort', onAbort);
  };
  const cancel = (): void => {
    if (stopped) return;
    stop();
    record.ended = 'cancelled';
    try {
      streamController?.close();
    } catch {
      // Already closed or cancelled by the reader.
    }
  };
  function onAbort(): void {
    cancel();
  }
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    controller.enqueue(encoder.encode(chunk({ delta: { content: `\n${summary}` }, finish_reason: null })));
    controller.enqueue(encoder.encode(chunk({ delta: {}, finish_reason: 'stop' }, { usage: USAGE })));
    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
    record.ended = 'complete';
    stop();
    controller.close();
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal.aborted) {
        cancel();
        return;
      }
      signal.addEventListener('abort', onAbort);
      if (!slow) {
        const tags = Array.from({ length: total }, (_, index) => tag(index + 1)).join(' ');
        controller.enqueue(encoder.encode(chunk({ delta: { role: 'assistant', content: tags }, finish_reason: null })));
        record.streamed = total;
        finish(controller);
        return;
      }
      const emit = (n: number): void => {
        timer = null;
        if (stopped) return;
        const first = n === 1;
        controller.enqueue(
          encoder.encode(chunk({ delta: first ? { role: 'assistant', content: tag(n) } : { content: ` ${tag(n)}` }, finish_reason: null })),
        );
        record.streamed = n;
        if (n >= total) finish(controller);
        else timer = clock.setTimeout(() => emit(n + 1), SLOW_INTERVAL_MS);
      };
      emit(1);
    },
    cancel() {
      cancel();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}
