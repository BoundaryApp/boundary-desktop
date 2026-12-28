/**
 * Pieces every live adapter shares: bounded body reads, JSON parsing, the rate-limit mapping,
 * sending a chat and wrapping its stream, and the methods that differ only in how a model is
 * attested and a chat sent.
 */
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js';
import type { Precision } from '../../../../shared/types/confidential';
import type { AdapterChatResult, AdapterFailure, AttestationResult, ConfidentialAdapter, ListedOffer } from './adapter';
import { transformSse, type SseEvent, type SseOptions } from './sseTransform';
import { isRecord } from '../../../../shared/utils/isRecord';
import { APP_NAME } from '../../../../shared/buildIdentity';

const TOOL_NAME = 'get_current_time';

export function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Request content a confidential provider isn't sent: a non-text part, or a message field Boundary doesn't seal. */
export class UnsupportedContent extends Error {
  constructor() {
    super(`The request has content ${APP_NAME} can’t send confidentially`);
    this.name = 'UnsupportedContent';
  }
}

/** The message fields a confidential provider gets. */
const MESSAGE_FIELDS = new Set(['role', 'content', 'name', 'refusal', 'tool_calls', 'tool_call_id']);

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** A message's content as one string: text parts joined with a blank line. Any other part, or shape, throws. */
function textContent(content: unknown): string | null | undefined {
  if (content === undefined) return undefined;
  if (content === null) return null;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new UnsupportedContent();
  return content
    .map((part: unknown): string => {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
      throw new UnsupportedContent();
    })
    .join('\n\n');
}

/**
 * A tool call as `{ id, type: 'function', function: { name, arguments } }`, with `id` left out
 * when absent. Hermes's own keys (`call_id`, `response_item_id`, `extra_content` and
 * `function.thought_signature`) are dropped: they are pairing ids for other APIs and Gemini
 * signatures, which no confidential model reads. Any other type, a non-object `function` or a
 * non-string `id` throws `UnsupportedContent`. `name` and `arguments` are checked where sealed.
 */
function plainToolCall(call: unknown): Record<string, unknown> {
  if (!isRecord(call) || call.type !== 'function' || !isRecord(call.function)) throw new UnsupportedContent();
  if (isPresent(call.id) && typeof call.id !== 'string') throw new UnsupportedContent();
  const fn: Record<string, unknown> = {};
  if ('name' in call.function) fn.name = call.function.name;
  if ('arguments' in call.function) fn.arguments = call.function.arguments;
  return isPresent(call.id) ? { id: call.id, type: 'function', function: fn } : { type: 'function', function: fn };
}

/**
 * A copy of one chat message holding only `MESSAGE_FIELDS`, with text content joined and each
 * tool call through `plainToolCall`. Every other field is dropped, reasoning from earlier turns
 * included, so nothing outside the list reaches a provider and an unexpected field from Hermes
 * doesn't fail the turn. A non-string `role`, `name`, `refusal` or `tool_call_id`, or `tool_calls`
 * that isn't a list, throws `UnsupportedContent`.
 */
function plainMessage(message: unknown): Record<string, unknown> {
  if (!isRecord(message) || typeof message.role !== 'string') throw new UnsupportedContent();
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(message)) {
    if (!MESSAGE_FIELDS.has(field)) continue;
    out[field] = value;
  }
  for (const field of ['name', 'refusal', 'tool_call_id']) {
    if (isPresent(out[field]) && typeof out[field] !== 'string') throw new UnsupportedContent();
  }
  if (isPresent(out.tool_calls)) {
    if (!Array.isArray(out.tool_calls)) throw new UnsupportedContent();
    out.tool_calls = out.tool_calls.map(plainToolCall);
  }
  if ('content' in out) out.content = textContent(out.content);
  return out;
}

/**
 * A copy of a chat request as every provider gets it: each message through `plainMessage`, and no
 * log probabilities, which NEAR returns unencrypted. Throws `UnsupportedContent` when `messages`
 * is present but isn't a list, or a message is refused.
 */
export function plainRequest(request: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...request };
  delete out.logprobs;
  delete out.top_logprobs;
  if (out.messages !== undefined) {
    if (!Array.isArray(out.messages)) throw new UnsupportedContent();
    out.messages = out.messages.map(plainMessage);
  }
  return out;
}

/** Top-level fields a provider gets as numbers or booleans. A value of another type is dropped. */
const NUMBER_FIELDS = ['temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'n', 'presence_penalty', 'frequency_penalty', 'seed'];
const BOOLEAN_FIELDS = ['stream', 'parallel_tool_calls'];
/** An effort level such as `high`: one lowercase word, so free text can't pass as one. */
const EFFORT_RE = /^[a-z]{1,16}$/;
/** `response_format` types that carry no text, so they go out as asked. */
const PLAIN_RESPONSE_FORMATS = new Set(['text', 'json_object']);
/** String `tool_choice` values. Any other string is dropped. */
export const TOOL_CHOICE_MODES = new Set(['auto', 'none', 'required']);

function isEffort(value: unknown): value is string {
  return typeof value === 'string' && EFFORT_RE.test(value);
}

/** The entries of `value` whose values are booleans or finite numbers, or undefined when there are none. */
function primitiveFlags(value: unknown): Record<string, boolean | number> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, boolean | number> = {};
  for (const [key, flag] of Object.entries(value)) {
    if (typeof flag === 'boolean' || (typeof flag === 'number' && Number.isFinite(flag))) out[key] = flag;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The `response_format` a provider gets. A `json_schema` goes out as `json_object`: a schema's
 * names and descriptions can hold text, so it stays on this computer, and the reply is JSON
 * without the shape enforced. Any other format, or a malformed one, throws `UnsupportedContent`.
 */
function plainResponseFormat(format: unknown): { type: string } {
  if (!isRecord(format) || typeof format.type !== 'string') throw new UnsupportedContent();
  if (format.type === 'json_schema' && isRecord(format.json_schema)) return { type: 'json_object' };
  if (!PLAIN_RESPONSE_FORMATS.has(format.type)) throw new UnsupportedContent();
  return { type: format.type };
}

/**
 * The top-level fields a provider gets besides `messages`, `tools` and `tool_choice`.
 * Only values that can't carry text pass: listed numbers and booleans, a
 * one-word `reasoning_effort`, `stream_options.include_usage`, `reasoning` as `enabled` and
 * `effort`, the boolean and number entries of `chat_template_kwargs`, and `response_format`
 * through `plainResponseFormat`. Everything else is dropped, so an unexpected field from Hermes
 * doesn't fail the turn. `stop` and a `response_format` other than `text`, `json_object` or
 * `json_schema` throw `UnsupportedContent`, since dropping them would change the reply without
 * saying so. Every other provider gets the same list, so they all see the same request.
 */
function plainTopLevel(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.model !== 'string') throw new UnsupportedContent();
  if (isPresent(body.stop)) throw new UnsupportedContent();
  const out: Record<string, unknown> = { model: body.model };
  for (const field of NUMBER_FIELDS) {
    if (typeof body[field] === 'number' && Number.isFinite(body[field])) out[field] = body[field];
  }
  for (const field of BOOLEAN_FIELDS) {
    if (typeof body[field] === 'boolean') out[field] = body[field];
  }
  if (isEffort(body.reasoning_effort)) out.reasoning_effort = body.reasoning_effort;
  if (isRecord(body.stream_options) && typeof body.stream_options.include_usage === 'boolean') {
    out.stream_options = { include_usage: body.stream_options.include_usage };
  }
  if (isRecord(body.reasoning)) {
    const reasoning: Record<string, unknown> = {};
    if (typeof body.reasoning.enabled === 'boolean') reasoning.enabled = body.reasoning.enabled;
    if (isEffort(body.reasoning.effort)) reasoning.effort = body.reasoning.effort;
    if (Object.keys(reasoning).length > 0) out.reasoning = reasoning;
  }
  const templateFlags = primitiveFlags(body.chat_template_kwargs);
  if (templateFlags) out.chat_template_kwargs = templateFlags;
  if (isPresent(body.response_format)) out.response_format = plainResponseFormat(body.response_format);
  return out;
}

/** Text fields a reply message or delta carries. */
const REPLY_TEXT_FIELDS = ['content', 'reasoning_content', 'reasoning', 'refusal'] as const;
/** A reply's top-level fields Boundary passes on; they carry no model output. */
const REPLY_TOP_LEVEL = ['id', 'object', 'created', 'model', 'system_fingerprint', 'service_tier', 'usage'] as const;

/** The listed fields of `record` that are present. */
function picked(record: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (field in record) out[field] = record[field];
  return out;
}

/** Runs `open` on a non-empty text field; a field that isn't a string throws. */
function openField(record: Record<string, unknown>, field: string, open: (value: string) => string): void {
  const value = record[field];
  if (value === undefined || value === null || value === '') return;
  if (typeof value !== 'string') throw new Error(`Reply field ${field} isn’t a string`);
  record[field] = open(value);
}

/**
 * A reply message or delta reduced to `role`, the text fields (through `open`) and tool calls as
 * `index`, `id`, `type` and `function.{name, arguments}`. Anything else (`function_call`,
 * `nearai_tool_result`, `audio`) is dropped rather than passed on as if the model had sent it.
 */
function replyMessage(message: unknown, open: (value: string) => string): unknown {
  if (!isRecord(message)) return message;
  const out = picked(message, ['role', ...REPLY_TEXT_FIELDS]);
  for (const field of REPLY_TEXT_FIELDS) openField(out, field, open);
  if (Array.isArray(message.tool_calls)) {
    out.tool_calls = message.tool_calls.map((call: unknown): unknown => {
      if (!isRecord(call)) return call;
      const kept = picked(call, ['index', 'id', 'type']);
      if (!isRecord(call.function)) return kept;
      const fn = picked(call.function, ['name', 'arguments']);
      openField(fn, 'name', open);
      openField(fn, 'arguments', open);
      return { ...kept, function: fn };
    });
  }
  return out;
}

const asIs = (value: string): string => value;

/**
 * A copy of a completion or stream chunk keeping only the fields listed here, with each text
 * field through `open` (NEAR decrypts there; a provider whose channel is already private passes
 * text as is). Each choice keeps `index`, `finish_reason` and its message or delta; `logprobs`,
 * `stop_reason` and other fields are dropped. A text field that isn't a string, or that `open`
 * refuses, throws.
 */
export function replyObject(obj: Record<string, unknown>, open: (value: string) => string = asIs): Record<string, unknown> {
  const out = picked(obj, REPLY_TOP_LEVEL);
  if (!Array.isArray(obj.choices)) return out;
  out.choices = obj.choices.map((choice: unknown): unknown => {
    if (!isRecord(choice)) return choice;
    const kept = picked(choice, ['index', 'finish_reason']);
    if ('message' in choice) kept.message = replyMessage(choice.message, open);
    if ('delta' in choice) kept.delta = replyMessage(choice.delta, open);
    return kept;
  });
  return out;
}

/** A tool as `{ type: 'function', function: { name, description, parameters } }`; any other shape throws. */
function plainTool(tool: unknown): Record<string, unknown> {
  if (!isRecord(tool) || tool.type !== 'function' || !isRecord(tool.function)) throw new UnsupportedContent();
  return { type: 'function', function: picked(tool.function, ['name', 'description', 'parameters']) };
}

/**
 * A chat request reduced by `plainRequest` (`plain`) and its top level by `plainTopLevel` (`out`,
 * which callers fill with messages, tools and `tool_choice`). Throws `UnsupportedContent` for
 * top-level `functions` or `prediction`, and for `tools` that isn't a list.
 */
export function reducedRequest(body: Record<string, unknown>): { plain: Record<string, unknown>; out: Record<string, unknown> } {
  if (isPresent(body.functions) || isPresent(body.prediction)) throw new UnsupportedContent();
  if (isPresent(body.tools) && !Array.isArray(body.tools)) throw new UnsupportedContent();
  const plain = plainRequest(body);
  return { plain, out: plainTopLevel(plain) };
}

/**
 * A chat request for a provider that takes the plain request over a channel ending in the attested
 * enclave (Tinfoil's pinned TLS), or whose adapter seals it afterwards (Prem and Privatemode the
 * whole body, Venice its messages), cut to the same fields NEAR gets: messages
 * through `plainRequest`, the top level through `plainTopLevel`, tools as name, description and
 * parameters, and `tool_choice` as a listed mode or a function name. Nothing is sealed field by
 * field. Throws `UnsupportedContent` where NEAR's `innerRequest` does.
 */
export function plainChatRequest(body: Record<string, unknown>): Record<string, unknown> {
  const { plain, out } = reducedRequest(body);
  if (Array.isArray(plain.messages)) out.messages = plain.messages;
  if (Array.isArray(plain.tools)) out.tools = plain.tools.map(plainTool);
  if (typeof plain.tool_choice === 'string' && TOOL_CHOICE_MODES.has(plain.tool_choice)) out.tool_choice = plain.tool_choice;
  else if (isRecord(plain.tool_choice)) {
    const choice = plain.tool_choice;
    if (choice.type !== 'function' || !isRecord(choice.function)) throw new UnsupportedContent();
    if (isPresent(choice.function.name) && typeof choice.function.name !== 'string') throw new UnsupportedContent();
    out.tool_choice = { type: 'function', function: picked(choice.function, ['name']) };
  }
  return out;
}

/**
 * Resolves with `work`'s result, or with `aborted` as soon as `signal` aborts. Never rejects. For
 * verifiers that take no signal: `work` carries on after an abort.
 */
export function settleOrAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<{ kind: 'done'; value: T } | { kind: 'failed' } | { kind: 'aborted' }> {
  return new Promise((resolve) => {
    const onAbort = (): void => resolve({ kind: 'aborted' });
    if (signal.aborted) {
      // `work` may still reject later; it is the caller's to clean up.
      work.catch((): undefined => undefined);
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve({ kind: 'done', value });
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve({ kind: 'failed' });
      },
    );
  });
}

/**
 * One attestation at a time for an adapter. A call while one runs joins it instead of starting
 * another, so concurrent chats that find no key or secret share one check; `arg` is the first
 * caller's. Each caller waits with its own signal and gets `aborted()` when it leaves; the
 * attestation itself runs with a signal that aborts once every caller has left, and the next call
 * starts a new one.
 */
function singleFlight<A, T>(run: (arg: A, signal: AbortSignal) => Promise<T>, aborted: () => T): (arg: A, signal: AbortSignal) => Promise<T> {
  let current: { promise: Promise<T>; controller: AbortController; waiting: number } | null = null;
  return async (arg, signal) => {
    if (signal.aborted) return aborted();
    if (current === null) {
      const controller = new AbortController();
      const promise = run(arg, controller.signal);
      const entry = { promise, controller, waiting: 0 };
      current = entry;
      const clear = (): void => {
        if (current === entry) current = null;
      };
      promise.then(clear, clear);
    }
    const entry = current;
    entry.waiting += 1;
    const settled = await settleOrAbort(entry.promise, signal);
    entry.waiting -= 1;
    if (settled.kind === 'done') return settled.value;
    // Rejects with the attestation's own error.
    if (settled.kind === 'failed') return entry.promise;
    if (entry.waiting === 0) {
      entry.controller.abort();
      if (current === entry) current = null;
    }
    return aborted();
  };
}

/** A verification an adapter caches: when it was made and when it stops being used. */
export interface CachedVerification {
  verifiedAt: number;
  usableUntil: number;
}

export type Attested<T> = { ok: true; value: T } | { ok: false; failure: AdapterFailure };

/**
 * One cached verification for an adapter whose enclave serves every model, so one check covers
 * them all. `attest` makes a check and builds the value (what to verify and how long it lives);
 * this keeps the result and the ordering rules:
 *
 * - Checks run one at a time (`singleFlight`). Each is numbered when it starts, so an older
 *   check's result never replaces a newer one's. An older success returns the cached value while
 *   it is usable, else its own.
 * - A failure drops the cached value unless a later check installed it, or the check was aborted
 *   (every caller left, which says nothing about the enclave). The value stays usable while a
 *   check runs, so chats that still have it keep sending.
 * - After `close`, a success serves the callers that waited for it and is not kept.
 *
 * `release` runs on each value the cache lets go of or never keeps: one replaced or dropped, an
 * older check's, or one made after `close`.
 */
export function attestationCache<T extends CachedVerification>(opts: {
  attest: (model: string, signal: AbortSignal) => Promise<Attested<T>>;
  now: () => number;
  release?: (value: T) => void;
}): {
  /** The cached value while usable, else a check (joining one already running). `model` is for the log only. */
  get: (model: string, signal: AbortSignal) => Promise<Attested<T>>;
  /** `verifyAttestation`'s check: a value verified in the last minute stands, so adding a provider doesn't attest again right after `checkKey`. */
  getUnlessRecent: (model: string, signal: AbortSignal) => Promise<Attested<T>>;
  /** Drops `used` if it is still the cached value; a newer one from another chat's check stays. */
  drop: (used: T) => void;
  close: () => void;
} {
  const { now } = opts;
  const release = opts.release ?? ((): void => undefined);
  let cached: T | null = null;
  /** The number of the check whose result `cached` holds; 0 before the first. */
  let cachedSeq = 0;
  /** Checks started, numbered from 1. */
  let started = 0;
  let closed = false;

  function set(next: T | null): void {
    if (cached && cached !== next) release(cached);
    cached = next;
  }

  function usable(): T | null {
    return cached && now() < cached.usableUntil ? cached : null;
  }

  async function attestNow(model: string, signal: AbortSignal): Promise<Attested<T>> {
    const seq = (started += 1);
    const result = await opts.attest(model, signal);
    if (result.ok === false) {
      if (!signal.aborted && seq > cachedSeq) set(null);
      return result;
    }
    const value = result.value;
    if (closed) release(value);
    else if (seq > cachedSeq) {
      set(value);
      cachedSeq = seq;
    } else {
      release(value);
      const current = usable();
      if (current) return { ok: true, value: current };
    }
    return result;
  }

  const attest = singleFlight(attestNow, (): Attested<T> => ({ ok: false, failure: { kind: 'unreachable', detail: 'aborted' } }));

  return {
    async get(model, signal) {
      const current = usable();
      return current ? { ok: true, value: current } : attest(model, signal);
    },
    async getUnlessRecent(model, signal) {
      const current = usable();
      if (current && now() - current.verifiedAt < RECENT_CHECK_MS) return { ok: true, value: current };
      return attest(model, signal);
    },
    drop(used) {
      if (cached === used) set(null);
    },
    close() {
      closed = true;
      set(null);
    },
  };
}

/**
 * Wordings of a context-length refusal: OpenAI's code and message, vLLM's (which NEAR's models run
 * on) and a few common gateways'. A subset of what Hermes's `error_classifier.py` matches, so a
 * refusal read here is one Hermes would compress on had it seen the provider's own text.
 */
const CONTEXT_OVERFLOW_PATTERNS = [
  'context_length_exceeded',
  'maximum context length',
  'context length',
  'context window',
  'max_model_len',
  'prompt is too long',
  'input is too long',
  'too many tokens',
];

/** Whether a request error (400, 413 or 422) says the request is longer than the model's context. */
export function readsAsContextOverflow(status: number, body: string): boolean {
  if (status !== 400 && status !== 413 && status !== 422) return false;
  const text = body.toLowerCase();
  return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => text.includes(pattern));
}

/**
 * The OpenAI-style error statuses most providers send: 401 a bad key, 402 no credit, 429 a rate
 * limit, anything else through `serverFailure`. The body is read only for a context overflow and
 * never logged.
 */
export function mapAccountError(status: number, body: string, headers: Headers): AdapterFailure {
  if (status === 401) return { kind: 'bad-key' };
  if (status === 402) return { kind: 'no-balance' };
  if (status === 429) return rateLimited(headers);
  return serverFailure(status, body);
}

/** A verified key or session is used for this long, then the provider is attested again. */
export const KEY_LIFETIME_MS = 30 * 60 * 1000;
/** `verifyAttestation` takes a verification this recent as checked. */
const RECENT_CHECK_MS = 60 * 1000;
/** The most of a reply an adapter reads. */
export const REPLY_LIMIT = 16 * 1024 * 1024;
/** The most of a failed response's body an adapter reads. */
export const ERROR_BODY_LIMIT = 64 * 1024;
/** The most of a model list an adapter reads. */
export const MODELS_LIMIT = 8 * 1024 * 1024;

const ACCOUNT_FAILURES = new Set<AdapterFailure['kind']>(['bad-key', 'no-balance', 'rate-limited']);
const REQUEST_ERRORS = new Set([400, 413, 422]);

/**
 * Whether a failed chat leaves an adapter's cached verification in place: a bad key, no credit or
 * a rate limit is about the account, and a 400, 413 or 422 about the request, so neither says the
 * enclave changed.
 */
export function failureKeepsVerification(failure: AdapterFailure): boolean {
  return ACCOUNT_FAILURES.has(failure.kind) || (failure.kind === 'server' && REQUEST_ERRORS.has(failure.status));
}

/** A provider's other non-2xx head as a failure, marked when it reads as a context overflow. */
export function serverFailure(status: number, body: string): AdapterFailure {
  return readsAsContextOverflow(status, body) ? { kind: 'server', status, contextOverflow: true } : { kind: 'server', status };
}

/** Cancels a body that won't be read. */
export function discard(res: Response): void {
  void res.body?.cancel().catch((): undefined => undefined);
}

/** A 429 as a failure, with `Retry-After` when it is a whole number of seconds. */
export function rateLimited(headers: Headers): AdapterFailure {
  const retryAfter = headers.get('retry-after');
  const seconds = retryAfter !== null && /^\s*\d+\s*$/.test(retryAfter) ? Number(retryAfter) : NaN;
  return Number.isFinite(seconds) ? { kind: 'rate-limited', retryAfterMs: seconds * 1000 } : { kind: 'rate-limited' };
}

/**
 * An adapter's attestation result as `verifyAttestation` reports it: the failure's detail, else
 * its kind, marked `unreachable` when the check couldn't run.
 */
export function attestationOutcome(result: { ok: true } | { ok: false; failure: AdapterFailure }): AttestationResult {
  if (result.ok === true) return { ok: true };
  const failure = result.failure;
  const detail = 'detail' in failure && failure.detail ? failure.detail : failure.kind;
  return failure.kind === 'unreachable' ? { ok: false, detail, unreachable: true } : { ok: false, detail };
}

/** A non-streamed request with one tool, for `testToolCall`. */
function toolProbeRequest(model: string): string {
  return JSON.stringify({
    model,
    stream: false,
    max_tokens: 512,
    messages: [{ role: 'user', content: `What time is it? Answer by calling ${TOOL_NAME}.` }],
    tools: [
      {
        type: 'function',
        function: {
          name: TOOL_NAME,
          description: 'Returns the current time.',
          parameters: { type: 'object', properties: {} },
        },
      },
    ],
    tool_choice: 'auto',
  });
}

/** Whether the probe's (decrypted) reply calls the probe's tool. */
async function replyHasToolCall(result: AdapterChatResult): Promise<boolean> {
  if (result.ok === false) return false;
  const reply = parseJson(await result.response.text().catch((): null => null));
  const choices = isRecord(reply) && Array.isArray(reply.choices) ? reply.choices : [];
  const message = isRecord(choices[0]) && isRecord(choices[0].message) ? choices[0].message : null;
  const calls = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
  return calls.some((call: unknown) => isRecord(call) && isRecord(call.function) && call.function.name === TOOL_NAME);
}

/**
 * Reads a body up to `limit` bytes. Null when it is longer (the rest is cancelled) or the read
 * fails. Honours `signal`.
 */
export async function readBoundedBytes(res: Response, limit: number, signal: AbortSignal): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const onAbort = (): void => {
    void reader.cancel().catch((): undefined => undefined);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (signal.aborted) return null;
      if (read.done) break;
      size += read.value.length;
      if (size > limit) {
        void reader.cancel().catch((): undefined => undefined);
        return null;
      }
      chunks.push(read.value);
    }
  } catch {
    return null;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return all;
}

/** `readBoundedBytes` as text. */
export async function readBounded(res: Response, limit: number, signal: AbortSignal): Promise<string | null> {
  const bytes = await readBoundedBytes(res, limit, signal);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}


/**
 * Posts a chat. A thrown fetch is `unreachable` (`aborted` when the signal fired), and a non-2xx
 * head goes through `mapError` with at most 64 KiB of its body.
 */
export async function postChat(
  fetchImpl: typeof fetch,
  url: string,
  init: { headers: Record<string, string>; body: string },
  signal: AbortSignal,
  mapError: (status: number, body: string, headers: Headers) => AdapterFailure
): Promise<{ ok: true; res: Response } | { ok: false; failure: AdapterFailure }> {
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: init.headers, body: init.body, signal });
  } catch {
    return { ok: false, failure: { kind: 'unreachable', detail: signal.aborted ? 'aborted' : 'chat' } };
  }
  if (!res.ok) {
    const errorBody = (await readBounded(res, ERROR_BODY_LIMIT, signal)) ?? '';
    return { ok: false, failure: mapError(res.status, errorBody, res.headers) };
  }
  return { ok: true, res };
}

/**
 * The plain stream Hermes reads. `drop` clears what the adapter cached for the model; it runs
 * when the stream ends in the error event, or here when the reply has no body. `failed` settles
 * at that same point, so the pool sender can count the break against the provider. `options`
 * goes to `transformSse`.
 */
export function streamReply(
  res: Response,
  mapEvent: (event: SseEvent) => string | null | 'fail',
  signal: AbortSignal,
  drop: () => void,
  options: SseOptions = {}
): AdapterChatResult {
  if (!res.body) {
    drop();
    return { ok: false, failure: { kind: 'mid-stream', detail: 'empty reply' } };
  }
  let broke: (failure: AdapterFailure) => void = () => undefined;
  const failed = new Promise<AdapterFailure>((resolve) => {
    broke = resolve;
  });
  const stream = transformSse(
    res.body,
    mapEvent,
    signal,
    () => {
      drop();
      broke({ kind: 'mid-stream', detail: 'stream' });
    },
    options
  );
  return {
    ok: true,
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    failed,
  };
}

/** A non-streamed reply's JSON object, read up to `limit` bytes. */
async function readReplyObject(
  res: Response,
  limit: number,
  signal: AbortSignal
): Promise<{ ok: true; reply: Record<string, unknown> } | { ok: false; failure: AdapterFailure }> {
  const reply = parseJson(await readBounded(res, limit, signal));
  if (signal.aborted) return { ok: false, failure: { kind: 'unreachable', detail: 'aborted' } };
  if (!isRecord(reply)) return { ok: false, failure: { kind: 'mid-stream', detail: 'unreadable reply' } };
  return { ok: true, reply };
}

/**
 * What a posted chat came back as: `done` when the adapter has its answer (a failed head, a
 * stream, a non-streamed reply that couldn't be read), else the non-streamed reply's object to
 * open. `fail` is the adapter's own failed-chat handling, so it decides what to drop.
 */
export async function receiveReply(
  sent: { ok: true; res: Response } | { ok: false; failure: AdapterFailure },
  opts: {
    stream: boolean;
    mapEvent: (event: SseEvent) => string | null | 'fail';
    signal: AbortSignal;
    limit: number;
    drop: () => void;
    fail: (failure: AdapterFailure) => AdapterChatResult;
    sse?: SseOptions;
  }
): Promise<{ done: AdapterChatResult } | { reply: Record<string, unknown> }> {
  if (sent.ok === false) return { done: opts.fail(sent.failure) };
  // A stream that ends in the error event is a failed chat, so it drops what the adapter cached.
  if (opts.stream) return { done: streamReply(sent.res, opts.mapEvent, opts.signal, opts.drop, opts.sse) };
  const read = await readReplyObject(sent.res, opts.limit, opts.signal);
  if (read.ok === false) return { done: opts.fail(read.failure) };
  return { reply: read.reply };
}

/** A chat Boundary refuses to send. Nothing reached the provider. */
export const REFUSED_HERE: { ok: false; failure: AdapterFailure } = { ok: false, failure: { kind: 'server', status: 400, refusedHere: true } };

/** A chat body's JSON object and model id, or null when it isn't an object with a non-empty string `model`. */
function chatRequestOf(body: string): { request: Record<string, unknown>; model: string } | null {
  const request = parseJson(body);
  if (!isRecord(request) || typeof request.model !== 'string' || request.model === '') return null;
  return { request, model: request.model };
}

/**
 * A chat body through `plainChatRequest`, with `extra` fields added and its model id. A
 * body that isn't a chat request or holds content Boundary won't send is `REFUSED_HERE`, and
 * nothing is sent.
 */
export function plainChatOf(
  body: string,
  extra: Record<string, unknown> = {}
): { ok: true; request: Record<string, unknown>; model: string } | { ok: false; failure: AdapterFailure } {
  const parsed = chatRequestOf(body);
  try {
    if (parsed === null) throw new UnsupportedContent();
    return { ok: true, request: { ...plainChatRequest(parsed.request), ...extra }, model: parsed.model };
  } catch {
    return REFUSED_HERE;
  }
}

/**
 * One plain stream chunk through `replyObject`. A named event without data is skipped; an error
 * chunk or anything that isn't a chunk fails the stream.
 */
export function plainChunk(event: SseEvent): string | null | 'fail' {
  if (event.event !== null && event.data === '') return null;
  const chunk = parseJson(event.data);
  if (!isRecord(chunk) || 'error' in chunk) return 'fail';
  return JSON.stringify(replyObject(chunk));
}

/** A non-streamed reply through `replyObject`, or null when it has no `choices` list or a field isn't text. */
export function replyResponse(reply: unknown): Response | null {
  if (!isRecord(reply) || !Array.isArray(reply.choices)) return null;
  try {
    return Response.json(replyObject(reply));
  } catch {
    return null;
  }
}

/**
 * `checkKey` as a one-token chat to the first of `models`, for providers with no free endpoint
 * that takes the key. A 402 means the provider accepted the key and the account has no credit;
 * chats learn that as `no-balance`, so the key passes.
 */
export function oneTokenKeyCheck(models: string[], chat: ConfidentialAdapter['chat']): ConfidentialAdapter['checkKey'] {
  return async (signal) => {
    const model = models[0];
    if (!model) return { ok: false, failure: { kind: 'unreachable', detail: 'no model' } };
    const result = await chat(JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1, stream: false }), signal);
    if (result.ok === false) return result.failure.kind === 'no-balance' ? { ok: true } : { ok: false, failure: result.failure };
    discard(result.response);
    return { ok: true };
  };
}


/**
 * A provider's `{ data: [...] }` model list. Throws "<name>’s model list couldn’t be reached." when
 * the fetch fails and "…couldn’t be read." for a non-2xx head or a body without a `data` list.
 */
export async function fetchModelList(fetchImpl: typeof fetch, url: string, name: string, init: RequestInit, signal: AbortSignal): Promise<unknown[]> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal });
  } catch {
    throw new Error(`${name}’s model list couldn’t be reached.`);
  }
  if (!res.ok) {
    discard(res);
    throw new Error(`${name}’s model list couldn’t be read.`);
  }
  const parsed = parseJson(await readBounded(res, MODELS_LIMIT, signal));
  const data = isRecord(parsed) ? parsed.data : undefined;
  if (!Array.isArray(data)) throw new Error(`${name}’s model list couldn’t be read.`);
  return data;
}

/** The id an entry is listed under: its `id`, unless the adapter reads it from another field. */
type EntryId = (entry: Record<string, unknown>) => string | null;

const byId: EntryId = (entry) => (typeof entry.id === 'string' ? entry.id : null);

/** The entries of a model list whose id is one of `models`. */
export function knownEntries(data: unknown[], models: string[], idOf: EntryId = byId): Record<string, unknown>[] {
  const known = new Set(models);
  return data.filter((entry: unknown): entry is Record<string, unknown> => {
    if (!isRecord(entry)) return false;
    const id = idOf(entry);
    return id !== null && known.has(id);
  });
}

/**
 * `verifyAttestation`, `readBalance`, `testToolCall` and `chat` from an adapter's own attestation
 * and chat. A null model, and the tool probe, use the first of `models`. Neither provider
 * reports a balance.
 */
export function sharedMethods(
  models: string[],
  attest: (model: string, signal: AbortSignal) => Promise<{ ok: true } | { ok: false; failure: AdapterFailure }>,
  chat: ConfidentialAdapter['chat']
): Pick<ConfidentialAdapter, 'verifyAttestation' | 'readBalance' | 'testToolCall' | 'chat'> {
  return {
    async verifyAttestation(providerModelId, signal) {
      const model = providerModelId ?? models[0];
      if (!model) return { ok: false, detail: 'no model' };
      return attestationOutcome(await attest(model, signal));
    },
    async readBalance() {
      return null;
    },
    async testToolCall(signal) {
      const model = models[0];
      if (!model) return false;
      return replyHasToolCall(await chat(toolProbeRequest(model), signal));
    },
    chat,
  };
}

/**
 * A model list entry as an offer. `context` counts only as a positive finite number, and the
 * price only when both `input` and `output` are known.
 */
export function listedOfferOf(
  entry: Record<string, unknown>,
  fields: { context: unknown; precision: Precision | null; input: number | null; cachedInput: number | null; output: number | null }
): ListedOffer {
  const { context, input, output } = fields;
  return {
    providerModelId: entry.id as string,
    contextLength: typeof context === 'number' && Number.isFinite(context) && context > 0 ? context : null,
    precision: fields.precision,
    price: input === null || output === null ? null : { inputPerM: input, cachedInputPerM: fields.cachedInput, outputPerM: output },
  };
}

/**
 * Verified values (a key, a session) by provider model id, for an adapter whose check covers one
 * model, and the failed-chat rule that decides when one is dropped. `attest` makes a check and
 * builds the value; it reports a failure rather than throwing. The model's old value is dropped
 * when a check starts, so a failed check leaves none. Every outcome is logged as `confidential
 * attestation` with the provider, model, outcome and TCB status.
 */
export function perModelCache<T extends object>(opts: {
  provider: string;
  now: () => number;
  log: (message: string, data: Record<string, unknown>) => void;
  /** `tcbStatus` is for the log only. */
  attest: (model: string, signal: AbortSignal) => Promise<Attested<T> & { tcbStatus?: string | null }>;
}): {
  /** The model's value while it is under 30 minutes old, else a fresh check. */
  get: (model: string, signal: AbortSignal) => Promise<Attested<T>>;
  /**
   * `verifyAttestation`'s check: a value verified in the last minute stands, so adding a provider
   * doesn't attest again right after `checkKey`'s chat did. Anything older is checked anew.
   */
  getUnlessRecent: (model: string, signal: AbortSignal) => Promise<Attested<T>>;
  drop: (model: string) => void;
  /**
   * A failed chat drops the model's value, in case the provider's node (and its key) changed. A
   * failure `failureKeepsVerification` puts down to the account or the request keeps it, and so
   * does an abort, which is the caller leaving.
   */
  failChat: (model: string, failure: AdapterFailure, signal: AbortSignal) => AdapterChatResult;
} {
  const { provider, now, log } = opts;
  const verified = new Map<string, { value: T; verifiedAt: number }>();

  async function attest(model: string, signal: AbortSignal): Promise<Attested<T>> {
    verified.delete(model);
    const { tcbStatus = null, ...result } = await opts.attest(model, signal);
    let outcome = 'verified';
    if (result.ok === true) verified.set(model, { value: result.value, verifiedAt: now() });
    else outcome = result.failure.kind === 'attestation-failed' ? `failed:${result.failure.detail}` : result.failure.kind;
    log('confidential attestation', { provider, model, outcome, tcbStatus });
    return result;
  }

  function within(lifetime: number): (model: string, signal: AbortSignal) => Promise<Attested<T>> {
    return async (model, signal) => {
      const cached = verified.get(model);
      if (cached && now() - cached.verifiedAt < lifetime) return { ok: true, value: cached.value };
      return attest(model, signal);
    };
  }

  return {
    get: within(KEY_LIFETIME_MS),
    getUnlessRecent: within(RECENT_CHECK_MS),
    drop: (model) => void verified.delete(model),
    failChat(model, failure, signal) {
      if (!failureKeepsVerification(failure) && !signal.aborted) verified.delete(model);
      return { ok: false, failure };
    },
  };
}

/** The most of a provider's attestation evidence an adapter reads. */
const EVIDENCE_LIMIT = 8 * 1024 * 1024;

/** A model key's evidence after an adapter's checks. A failure after the quote verified carries its TCB status. */
export type ModelKeyCheck = { ok: true; keyHex: string; tcbStatus: string | null } | { ok: false; detail: string; tcbStatus: string | null };

export type ModelKeyResult = { ok: true; keyHex: string } | { ok: false; failure: AdapterFailure };

/**
 * `perModelCache` of keys, for an adapter that seals each chat to a key its model's enclave
 * attested, and the chat handling around it.
 *
 * An attestation fetches fresh evidence with a new 32-byte nonce through `fetchEvidence` and
 * checks it with `verify`. A thrown fetch is `unreachable` with detail `attestation report`
 * (`aborted` when the signal fired), and so is a 5xx or a 429, since the report couldn't be had;
 * a thrown `verify` is `unreachable` with detail `attestation service`.
 */
export function modelKeyCache(opts: {
  provider: string;
  now: () => number;
  log: (message: string, data: Record<string, unknown>) => void;
  /** Requests the evidence for `model` bound to `nonce`. May throw. */
  fetchEvidence: (model: string, nonce: string, signal: AbortSignal) => Promise<Response>;
  /** Checks the parsed evidence. Throws when Intel's or NVIDIA's service can't be reached or the signal aborts. */
  verify: (evidence: unknown, model: string, nonce: string, signal: AbortSignal) => Promise<ModelKeyCheck>;
}): {
  /** `perModelCache`'s `get`. */
  keyFor: (model: string, signal: AbortSignal) => Promise<ModelKeyResult>;
  getUnlessRecent: (model: string, signal: AbortSignal) => Promise<ModelKeyResult>;
  /** A request that couldn't be sealed: `REFUSED_HERE` for content Boundary won't send, else the key failed (`model-key`). */
  failSeal: (model: string, err: unknown, signal: AbortSignal) => AdapterChatResult;
  /**
   * The rest of a chat once `postChat` ran: a refusal with a detail is logged, a stream is wrapped
   * (a break drops the key unless `streamAborted` says the model aborted it with a verified frame),
   * and a non-streamed reply goes through `open`. A reply that won't open, or has no `choices`
   * list, fails as `mid-stream` and drops the key.
   */
  settleChat: (
    model: string,
    sent: { ok: true; res: Response } | { ok: false; failure: AdapterFailure },
    chat: {
      stream: boolean;
      mapEvent: (event: SseEvent) => string | null | 'fail';
      signal: AbortSignal;
      open: (reply: Record<string, unknown>) => Record<string, unknown>;
      streamAborted?: () => boolean;
      sse?: SseOptions;
    }
  ) => Promise<AdapterChatResult>;
} {
  const { provider, now, log } = opts;
  const keys = perModelCache<{ keyHex: string }>({
    provider,
    now,
    log,
    /** Fetches and verifies fresh evidence for `model`. */
    async attest(model, signal) {
      const unreachable = (detail: string): { ok: false; failure: AdapterFailure } => ({
        ok: false,
        failure: { kind: 'unreachable', detail: signal.aborted ? 'aborted' : detail },
      });
      const nonce = bytesToHex(randomBytes(32));
      let res: Response;
      try {
        res = await opts.fetchEvidence(model, nonce, signal);
      } catch {
        return unreachable('attestation report');
      }
      // A 5xx or a rate limit means the report couldn't be had, not that the evidence failed.
      if (res.status >= 500 || res.status === 429) {
        discard(res);
        return { ok: false, failure: { kind: 'unreachable', detail: 'attestation report' } };
      }
      const evidence = parseJson(await readBounded(res, EVIDENCE_LIMIT, signal));
      if (signal.aborted) return unreachable('aborted');

      let checked: ModelKeyCheck;
      try {
        checked = await opts.verify(evidence, model, nonce, signal);
      } catch {
        return unreachable('attestation service');
      }
      const { tcbStatus } = checked;
      if (checked.ok === false) return { ok: false, failure: { kind: 'attestation-failed', detail: checked.detail }, tcbStatus };
      return { ok: true, value: { keyHex: checked.keyHex }, tcbStatus };
    },
  });
  const { failChat } = keys;

  const keyResult = async (checked: Promise<Attested<{ keyHex: string }>>): Promise<ModelKeyResult> => {
    const result = await checked;
    return result.ok === true ? { ok: true, keyHex: result.value.keyHex } : result;
  };

  return {
    keyFor: (model, signal) => keyResult(keys.get(model, signal)),
    getUnlessRecent: (model, signal) => keyResult(keys.getUnlessRecent(model, signal)),
    failSeal(model, err, signal) {
      if (err instanceof UnsupportedContent) return REFUSED_HERE;
      return failChat(model, { kind: 'attestation-failed', detail: 'model-key' }, signal);
    },
    async settleChat(model, sent, chat) {
      const { signal } = chat;
      if (sent.ok === false && sent.failure.kind === 'server' && sent.failure.detail) {
        log('confidential chat', { provider, model, outcome: 'refused', status: sent.failure.status, detail: sent.failure.detail });
      }
      const streamAborted = chat.streamAborted ?? ((): boolean => false);
      const received = await receiveReply(sent, {
        stream: chat.stream,
        mapEvent: chat.mapEvent,
        signal,
        limit: REPLY_LIMIT,
        drop: (): void => {
          const aborted = streamAborted();
          log('confidential chat', { provider, model, outcome: aborted ? 'stream-aborted' : 'stream-failed' });
          if (!aborted) keys.drop(model);
        },
        fail: (failure) => failChat(model, failure, signal),
        sse: chat.sse,
      });
      if ('done' in received) return received.done;
      let reply: Record<string, unknown>;
      try {
        reply = chat.open(received.reply);
      } catch {
        return failChat(model, { kind: 'mid-stream', detail: 'undecryptable reply' }, signal);
      }
      if (!Array.isArray(reply.choices)) return failChat(model, { kind: 'mid-stream', detail: 'unreadable reply' }, signal);
      return { ok: true, response: Response.json(reply) };
    },
  };
}
