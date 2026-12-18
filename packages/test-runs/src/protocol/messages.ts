import { z } from 'zod';
import { MAX_PART_TEXT, type CardAsk } from '../core';

/** Most characters in one reply part. Parts are also capped by encoded size, see `replyChunkBytes`. */
export const REPLY_CHUNK_CHARS = 3000;
/** Bytes a reply message takes around its part: the envelope is about 110, this leaves room to spare. */
const REPLY_ENVELOPE_BYTES = 196;
/** Bytes a call message takes around its card, with room for the card's own growth on the tester. */
const CALL_ENVELOPE_BYTES = 596;

/** Most bytes a part may take once JSON-escaped: 3,900 on a 4,096-byte transport. */
function replyChunkBytes(maxPayloadBytes: number): number {
  return maxPayloadBytes - REPLY_ENVELOPE_BYTES;
}

/** Most bytes a call carrying a card may take before its previews are dropped: 3,500 on a 4,096-byte transport. */
export function cardCallBytes(maxPayloadBytes: number): number {
  return maxPayloadBytes - CALL_ENVELOPE_BYTES;
}

const id16 = z.string().regex(/^[0-9a-f]{16}$/);
const record = z.record(z.string(), z.unknown());
const count = z.number().int().min(0);

const doList = z.array(z.string().max(MAX_PART_TEXT)).max(12).optional();

const cardSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approval'), step: z.string(), action: z.string(), args: record, why: z.string().optional() }),
  z.strictObject({
    kind: z.literal('question'),
    step: z.string(),
    ask: z.string(),
    answers: z.array(z.string()),
    means: z.record(z.string(), z.string()).optional(),
    after: z.string().optional(),
    do: doList,
  }),
  z.strictObject({
    kind: z.literal('ready'),
    step: z.string(),
    where: z.string(),
    watch: z.string(),
    title: z.string().optional(),
    do: doList,
    questions: z
      .array(
        z.strictObject({
          step: z.string(),
          ask: z.string().max(MAX_PART_TEXT),
          answers: z.array(z.string()).max(10),
        }),
      )
      .max(20)
      .optional(),
  }),
]);

const encoder = new TextEncoder();

/** UTF-8 length, without Node's Buffer, so this module also loads in the renderer. */
function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/** Whether a tester would read the card: it passes the card schema and its call fits under `maxCallBytes`. */
function fits(card: CardAsk, maxCallBytes: number): boolean {
  const call = { t: 'call', run: '0'.repeat(16), id: '0'.repeat(16), op: 'ask', card };
  return cardSchema.safeParse(card).success && utf8Bytes(JSON.stringify(call)) <= maxCallBytes;
}

/**
 * The card as a tester's machine gets it. Part fields (`title`, `do`, `questions`, `after`) go only
 * when `partCards` is true: the host decides from the package's `minAppVersion`, since older
 * testers read cards with a strict schema. A ready card a tester wouldn't read (too large for one message,
 * or past a field limit) loses its question previews, then its checklist; a question card loses
 * its checklist.
 */
export function cardForTester(card: CardAsk, partCards: boolean, maxCallBytes: number): CardAsk {
  if (card.kind === 'approval') return card;
  if (!partCards) {
    if (card.kind === 'question') {
      const { after: _after, do: _do, ...rest } = card;
      return rest;
    }
    const { title: _title, do: _do, questions: _questions, ...rest } = card;
    return rest;
  }
  if (fits(card, maxCallBytes)) return card;
  if (card.kind === 'question') {
    const { do: _do, ...noList } = card;
    return noList;
  }
  const { questions: _questions, ...noPreviews } = card;
  if (fits(noPreviews, maxCallBytes)) return noPreviews;
  const { do: _do, ...noList } = noPreviews;
  return noList;
}

/**
 * What a tester's machine returns for a call. A failure may carry a code (lowercase words joined by
 * hyphens) that a `refused` step compares against.
 */
export const resultSchema = z.union([
  z.object({ ok: z.literal(true), data: record }),
  z.object({ ok: z.literal(false), error: z.string(), code: z.string().regex(/^[a-z]+(-[a-z]+)*$/).optional() }),
]);

const toTesterSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('start'),
    run: id16,
    pkg: z.strictObject({ id: z.string(), hash: z.string() }),
    role: z.string(),
    title: z.string(),
    asks: count,
    minutes: count,
    from: z.string(),
  }),
  z.strictObject({
    t: z.literal('call'),
    run: id16,
    id: id16,
    op: z.enum(['call', 'query', 'observe', 'ask', 'ping', 'end']),
    name: z.string().optional(),
    args: record.optional(),
    since: z.number().optional(),
    card: cardSchema.optional(),
  }),
  z.strictObject({ t: z.literal('stop'), run: id16 }),
]);

const toConductorSchema = z.union([
  z.strictObject({ t: z.literal('started'), run: id16, ok: z.literal(true) }),
  z.strictObject({
    t: z.literal('started'),
    run: id16,
    ok: z.literal(false),
    reason: z.enum(['off', 'declined', 'busy', 'package', 'version']),
  }),
  z
    .strictObject({
      t: z.literal('reply'),
      run: id16,
      id: id16,
      part: count,
      of: z.number().int().min(1),
      chunk: z.string(),
    })
    .refine((m) => m.part < m.of),
  z.strictObject({ t: z.literal('stopped'), run: id16, by: z.enum(['tester', 'silence', 'setting', 'quit']) }),
  /** The tester changes their answer to a question step of their role, after the step ended. */
  z.strictObject({ t: z.literal('correct'), run: id16, step: z.string().min(1).max(200), answer: z.string().max(200) }),
]);

/** Named for readers of the file. Export it when the first consumer imports it; knip flags unused exports. */
type CardRequest = z.infer<typeof cardSchema>;
export type ToTester = z.infer<typeof toTesterSchema>;

export type ToConductor = z.infer<typeof toConductorSchema>;

export function readToTester(payload: unknown): ToTester | null {
  const r = toTesterSchema.safeParse(payload);
  return r.success ? r.data : null;
}

export function readToConductor(payload: unknown): ToConductor | null {
  const r = toConductorSchema.safeParse(payload);
  return r.success ? r.data : null;
}

/**
 * What a log may say about a payload neither side reads: its `t`, `op` and card `kind` when they
 * are known words, and each schema issue as `path:code`, with the field names an unrecognized_keys
 * issue lists. Never a value, so a dropped reply's text or a card's question stays out of the log.
 */
export interface UnreadableShape {
  t: string;
  op?: string;
  kind?: string;
  issues: string[];
}

const TO_TESTER_TYPES = ['start', 'call', 'stop'];
const KNOWN_WORDS = new Set([
  ...TO_TESTER_TYPES,
  'started', 'reply', 'stopped', 'correct',
  'call', 'query', 'observe', 'ask', 'ping', 'end',
  'approval', 'question', 'ready',
]);
const MAX_ISSUES = 8;

/** A protocol word, or `other`: the log never carries text a peer chose. */
function word(value: unknown): string {
  return typeof value === 'string' && KNOWN_WORDS.has(value) ? value : 'other';
}

/** A path segment that looks like a field name or an index; anything else could be text, so it's `*`. */
function segment(part: PropertyKey): string {
  if (typeof part === 'number') return String(part);
  return typeof part === 'string' && /^[A-Za-z]{1,24}$/.test(part) ? part : '*';
}

type Issue = z.core.$ZodIssue;

function issueText(issue: Issue): string {
  const where = issue.path.length > 0 ? issue.path.map(segment).join('.') : '(root)';
  const keys = issue.code === 'unrecognized_keys' ? ` ${issue.keys.map(segment).join(',')}` : '';
  return `${where}:${issue.code}${keys}`;
}

/** A union's issues, from the branch that came closest: the one with the fewest issues. */
function flatIssues(issues: readonly Issue[]): Issue[] {
  return issues.flatMap((issue) => {
    if (issue.code !== 'invalid_union') return [issue];
    const branches: readonly (readonly Issue[])[] = issue.errors;
    if (branches.length === 0) return [issue];
    const closest = branches.reduce((a, b) => (b.length < a.length ? b : a));
    return flatIssues(closest.map((inner) => ({ ...inner, path: [...issue.path, ...inner.path] }) as Issue));
  });
}

export function unreadableShape(payload: unknown): UnreadableShape {
  const obj = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
  const t = word(obj.t);
  const schema = TO_TESTER_TYPES.includes(t) ? toTesterSchema : toConductorSchema;
  const r = schema.safeParse(payload);
  const issues = r.success ? [] : flatIssues(r.error.issues).slice(0, MAX_ISSUES).map(issueText);
  const card = typeof obj.card === 'object' && obj.card !== null ? (obj.card as Record<string, unknown>) : null;
  return {
    t,
    ...(obj.op === undefined ? {} : { op: word(obj.op) }),
    ...(card === null ? {} : { kind: word(card.kind) }),
    issues,
  };
}

/**
 * Hands a payload to the side that reads it: a tester's messages to `tester`, a conductor's to
 * `conductor`. One that neither reads, such as a call from a newer build whose fields this build's
 * strict schema refuses, goes to `unreadable` with its shape alone.
 */
export function routeMessage(
  payload: unknown,
  to: { tester(payload: unknown): void; conductor(payload: unknown): void; unreadable(shape: UnreadableShape): void },
): void {
  if (readToTester(payload)) to.tester(payload);
  else if (readToConductor(payload)) to.conductor(payload);
  else to.unreadable(unreadableShape(payload));
}

/** Whether a payload fits in one transport message, measured as its JSON text. */
export function fitsSignal(payload: ToTester | ToConductor, maxPayloadBytes: number): boolean {
  return utf8Bytes(JSON.stringify(payload)) <= maxPayloadBytes;
}

/** Bytes a string takes inside a JSON string literal, quotes excluded. */
function encodedBytes(s: string): number {
  return utf8Bytes(JSON.stringify(s)) - 2;
}

/**
 * Splits text into parts of at most REPLY_CHUNK_CHARS characters whose JSON-escaped form is at most
 * `replyChunkBytes(maxPayloadBytes)`, never splitting a surrogate pair. Quotes and backslashes cost 2 bytes and
 * non-ASCII characters up to 3, so 3,000 characters can exceed a signal's 4,096 bytes.
 */
export function splitReply(json: string, maxPayloadBytes: number): string[] {
  const maxBytes = replyChunkBytes(maxPayloadBytes);
  const maxChars = Math.min(REPLY_CHUNK_CHARS, maxBytes);
  const parts: string[] = [];
  let start = 0;
  let chars = 0;
  let bytes = 0;
  let i = 0;
  while (i < json.length) {
    const cp = json.codePointAt(i)!;
    const unit = String.fromCodePoint(cp);
    const b = encodedBytes(unit);
    if (chars > 0 && (chars + unit.length > maxChars || bytes + b > maxBytes)) {
      parts.push(json.slice(start, i));
      start = i;
      chars = 0;
      bytes = 0;
    }
    chars += unit.length;
    bytes += b;
    i += unit.length;
  }
  parts.push(json.slice(start));
  return parts;
}

interface Pending {
  run: string;
  of: number;
  parts: Map<number, string>;
}

export class ReplyAssembler {
  private readonly pending = new Map<string, Pending>();

  /** Returns the joined text once every part of the reply id has arrived. */
  add(msg: ToConductor & { t: 'reply' }): string | null {
    if (msg.part < 0 || msg.part >= msg.of) return null;
    let entry = this.pending.get(msg.id);
    if (!entry) {
      entry = { run: msg.run, of: msg.of, parts: new Map() };
      this.pending.set(msg.id, entry);
    }
    if (entry.of !== msg.of || entry.run !== msg.run) return null;
    entry.parts.set(msg.part, msg.chunk);
    if (entry.parts.size < entry.of) return null;
    this.pending.delete(msg.id);
    let text = '';
    for (let n = 0; n < entry.of; n++) text += entry.parts.get(n)!;
    return text;
  }

  /** Discards the parts held for one reply id, for a request that timed out. */
  forget(id: string): void {
    this.pending.delete(id);
  }

  drop(run: string): void {
    for (const [id, entry] of this.pending) if (entry.run === run) this.pending.delete(id);
  }
}
