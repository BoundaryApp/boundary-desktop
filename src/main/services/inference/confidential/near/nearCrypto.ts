/**
 * NEAR AI Cloud end-to-end encryption, version 4, Ed25519 suite (`0x02`).
 *
 * The whole chat request is one sealed envelope: an ephemeral X25519 key, ECDH with the model's
 * Ed25519 key converted to X25519, HKDF-SHA256 (no salt, info `ed25519_encryption`), then
 * XChaCha20-Poly1305 with a 24-byte nonce and the request AAD. The plaintext is a frame holding
 * the version byte, the time, a 16-byte request nonce and the inner JSON, zero-padded to a Padme
 * bucket. Replies are sealed under a key derived from that request's ECDH shared secret, a
 * per-reply salt and the request nonce, so only the attested model and this process can produce
 * or read them; each reply blob's AAD binds its frame kind, sequence number and whether it is the
 * last. A stream is complete only after an `encrypted_end` frame that counts every event.
 *
 * Checked against nearai/inference-proxy at 71ab6d13 (`docs/e2ee.md`, `src/encryption_v4.rs`,
 * `tests/fixtures/e2ee-v4.json`) and nearai/inference-sdk at 6ab41c91 (`js/src/core/e2ee-v4.ts`).
 * `padmeLen` and `paddedFrameLen` are ported from that SDK file, which is MIT licensed
 * (Copyright (c) 2026 NEAR AI); nothing else is copied.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { equalBytes } from '@noble/curves/utils.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { reducedRequest, replyObject, TOOL_CHOICE_MODES, UnsupportedContent } from '../adapterKit';
import type { SseEvent } from '../sseTransform';
import { isRecord } from '../../../../../shared/utils/isRecord';

export interface NearClientKeys {
  /** Ed25519 public key, 64 lowercase hex characters. Sent as `X-Client-Pub-Key` and bound into every AAD. */
  publicKeyHex: string;
}

/** The endpoint path bound into the request and reply AAD. */
export const CHAT_PATH = '/v1/chat/completions';
const SUITE_ED25519 = 0x02;
export const REQUEST_VERSION = 0x04;
export const FRAME_RESPONSE = 0x01;
export const FRAME_STREAM_EVENT = 0x02;
export const FRAME_STREAM_END = 0x03;
export const FRAME_STREAM_ABORT = 0x04;
export type FrameKind = typeof FRAME_RESPONSE | typeof FRAME_STREAM_EVENT | typeof FRAME_STREAM_END | typeof FRAME_STREAM_ABORT;

const REQUEST_DOMAIN = utf8ToBytes('nearai-e2ee-request-v4');
const RESPONSE_KEY_DOMAIN = utf8ToBytes('nearai-e2ee-response-key-v4');
const RESPONSE_DOMAIN = utf8ToBytes('nearai-e2ee-response-v4');
const HKDF_INFO = utf8ToBytes('ed25519_encryption');
export const REQUEST_MIN_BLOCK = 256;
const RESPONSE_MIN_BLOCK = 64;
const REQUEST_NONCE_BYTES = 16;
const SALT_BYTES = 16;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
/** Version byte, u64 seconds, request nonce, u32 length. */
const REQUEST_HEADER_BYTES = 1 + 8 + REQUEST_NONCE_BYTES + 4;
const RESPONSE_HEADER_BYTES = 4;
const HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;
const MODEL_KEY_RE = /^[0-9a-fA-F]{64}$/;
/** The outer fields NEAR may send next to a sealed reply; they are routing and billing metadata, never read as output. */
const OUTER_METADATA = new Set(['id', 'object', 'created', 'model', 'service_tier', 'usage']);
/** `{"chunk_count": N}` exactly, with N a plain non-negative integer. */
const END_RE = /^\s*\{\s*"chunk_count"\s*:\s*(?:0|[1-9][0-9]*)\s*\}\s*$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** A reply that fails any v4 check. The message is fixed, so it never quotes the reply. */
class SealFailure extends Error {
  constructor() {
    super('NEAR reply failed its E2EE v4 check');
    this.name = 'SealFailure';
  }
}

export function newClientKeys(): NearClientKeys {
  return { publicKeyHex: bytesToHex(ed25519.getPublicKey(ed25519.utils.randomSecretKey())) };
}

/** The Padme bucket for `length`: at most about 12% padding, leaking only O(log log n) bits of the length. */
export function padmeLen(length: number): number {
  if (!Number.isInteger(length) || length < 0) throw new RangeError('padmeLen needs a non-negative integer');
  if (length <= 1) return length;
  const e = Math.floor(Math.log2(length));
  const s = Math.floor(Math.log2(e)) + 1;
  const z = e - s;
  if (z <= 0) return length;
  const step = 2 ** z;
  return Math.ceil(length / step) * step;
}

/** `unpadded` rounded up to its Padme bucket, then to a multiple of `minBlock`. */
export function paddedFrameLen(unpadded: number, minBlock: number): number {
  const padded = Math.max(padmeLen(unpadded), minBlock);
  return Math.ceil(padded / minBlock) * minBlock;
}

/** The model key as 64 lowercase hex characters, so encryption and `X-Model-Pub-Key` use the same value. */
function normalisedModelKey(modelKeyHex: string): string {
  if (typeof modelKeyHex !== 'string' || !MODEL_KEY_RE.test(modelKeyHex)) {
    throw new Error('NEAR model key isn’t a 32-byte hex value');
  }
  return modelKeyHex.toLowerCase();
}

function modelX25519(modelKeyHex: string): Uint8Array {
  const key = normalisedModelKey(modelKeyHex);
  try {
    return ed25519.utils.toMontgomery(hexToBytes(key));
  } catch {
    throw new Error('NEAR model key isn’t a valid Ed25519 point');
  }
}

function u64be(value: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function readU32be(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset);
}

const ZERO = new Uint8Array([0]);

/** X25519 with a check that the peer key contributed: an all-zero secret means a low-order point. */
export function sharedSecret(secret: Uint8Array, peer: Uint8Array): Uint8Array {
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(secret, peer);
  } catch {
    throw new Error('NEAR key exchange gave no shared secret');
  }
  if (shared.every((b) => b === 0)) throw new Error('NEAR key exchange gave no shared secret');
  return shared;
}

/** `"nearai-e2ee-request-v4" || 0x02 || client_pub || 0 || path || 0 || model || 0 || stream`. */
export function requestAad(clientPub: Uint8Array, path: string, model: string, stream: boolean): Uint8Array {
  return concatBytes(REQUEST_DOMAIN, new Uint8Array([SUITE_ED25519]), clientPub, ZERO, utf8ToBytes(path), ZERO, utf8ToBytes(model), new Uint8Array([0, stream ? 1 : 0]));
}

/** The reply key: HKDF-SHA256 of the request's shared secret, salted with the reply's salt, bound to the client key and request nonce. */
export function responseKey(shared: Uint8Array, salt: Uint8Array, clientPub: Uint8Array, requestNonce: Uint8Array): Uint8Array {
  const info = concatBytes(RESPONSE_KEY_DOMAIN, new Uint8Array([SUITE_ED25519]), clientPub, ZERO, requestNonce);
  return hkdf(sha256, shared, salt, info, 32);
}

export interface ResponseAadParams {
  clientPub: Uint8Array;
  requestNonce: Uint8Array;
  salt: Uint8Array;
  path: string;
  stream: boolean;
  kind: FrameKind;
  seq: number;
  final: boolean;
}

/** The reply AAD, binding one blob to its request, salt, path, stream flag, frame kind, sequence number and finality. */
export function responseAad(p: ResponseAadParams): Uint8Array {
  return concatBytes(
    RESPONSE_DOMAIN,
    new Uint8Array([SUITE_ED25519]),
    p.clientPub,
    ZERO,
    p.requestNonce,
    ZERO,
    p.salt,
    ZERO,
    utf8ToBytes(p.path),
    new Uint8Array([0, p.stream ? 1 : 0, 0, p.kind, 0]),
    u64be(p.seq),
    new Uint8Array([p.final ? 1 : 0])
  );
}

/** The request plaintext: `0x04 || unix_secs u64 || nonce(16) || len u32 || json`, zero-padded to its bucket. */
export function requestFrame(unixSecs: number, requestNonce: Uint8Array, inner: Uint8Array): Uint8Array {
  const unpadded = REQUEST_HEADER_BYTES + inner.length;
  const out = new Uint8Array(paddedFrameLen(unpadded, REQUEST_MIN_BLOCK));
  out[0] = REQUEST_VERSION;
  out.set(u64be(unixSecs), 1);
  out.set(requestNonce, 9);
  out.set(u32be(inner.length), 25);
  out.set(inner, REQUEST_HEADER_BYTES);
  return out;
}

/** A reply plaintext: `len u32 || json`, zero-padded to its bucket. */
export function responseFrame(inner: Uint8Array): Uint8Array {
  const out = new Uint8Array(paddedFrameLen(RESPONSE_HEADER_BYTES + inner.length, RESPONSE_MIN_BLOCK));
  out.set(u32be(inner.length), 0);
  out.set(inner, RESPONSE_HEADER_BYTES);
  return out;
}

/** The JSON bytes of a reply frame. Throws unless the length is canonical and the padding is all zero. */
function openResponseFrame(frame: Uint8Array): Uint8Array {
  if (frame.length < RESPONSE_HEADER_BYTES) throw new SealFailure();
  const innerLen = readU32be(frame, 0);
  const end = RESPONSE_HEADER_BYTES + innerLen;
  if (innerLen === 0 || end > frame.length || frame.length !== paddedFrameLen(end, RESPONSE_MIN_BLOCK)) throw new SealFailure();
  let pad = 0;
  for (let i = end; i < frame.length; i += 1) pad |= frame[i];
  if (pad !== 0) throw new SealFailure();
  return frame.subarray(RESPONSE_HEADER_BYTES, end);
}

/** Test seams for NEAR's deterministic vectors. Production leaves both unset. */
export interface SealInputs {
  ephemeralSecret?: Uint8Array;
  nonce?: Uint8Array;
}

/** Seals `frame` to the model key: `eph_pub(32) || nonce(24) || ciphertext+tag`, and the ECDH shared secret the reply key comes from. */
export function sealToModel(frame: Uint8Array, modelKeyHex: string, aad: Uint8Array, inputs: SealInputs = {}): { wire: Uint8Array; shared: Uint8Array } {
  const to = modelX25519(modelKeyHex);
  const eph = inputs.ephemeralSecret ?? x25519.utils.randomSecretKey();
  const shared = sharedSecret(eph, to);
  const key = hkdf(sha256, shared, undefined, HKDF_INFO, 32);
  const nonce = inputs.nonce ?? randomBytes(NONCE_BYTES);
  const ct = xchacha20poly1305(key, nonce, aad).encrypt(frame);
  return { wire: concatBytes(x25519.getPublicKey(eph), nonce, ct), shared };
}

/**
 * Tool call ids as NEAR gets them: `call_1`, `call_2` and so on, numbered by first appearance in
 * the request, so a call and its result still match. Hermes's fallback id is a truncated SHA-256
 * of the tool name and arguments, and an id from another provider names that provider; neither
 * needs to reach NEAR. Numbering by first appearance keeps a growing history's aliases stable.
 */
function idAliases(): (id: unknown) => unknown {
  const aliases = new Map<string, string>();
  return (id) => {
    if (typeof id !== 'string') return id;
    let alias = aliases.get(id);
    if (alias === undefined) {
      alias = `call_${aliases.size + 1}`;
      aliases.set(id, alias);
    }
    return alias;
  };
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** Throws unless `record[field]` is absent, null or a string. */
function requireString(record: Record<string, unknown>, field: string): void {
  if (isPresent(record[field]) && typeof record[field] !== 'string') throw new UnsupportedContent();
}

/** A copy of a `{ type: 'function', function: {...} }` entry whose `fields` are strings or absent; any other shape throws. */
function functionEntry(entry: unknown, fields: string[]): Record<string, unknown> {
  if (!isRecord(entry) || entry.type !== 'function' || !isRecord(entry.function)) throw new UnsupportedContent();
  const fn: Record<string, unknown> = { ...entry.function };
  for (const field of fields) requireString(fn, field);
  return { ...entry, function: fn };
}

function innerMessage(message: Record<string, unknown>, alias: (id: unknown) => unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { ...message };
  for (const field of ['content', 'name', 'refusal']) requireString(out, field);
  if (isPresent(out.tool_call_id)) out.tool_call_id = alias(out.tool_call_id);
  if (Array.isArray(out.tool_calls)) {
    out.tool_calls = out.tool_calls.map((call: unknown): unknown => {
      const kept = functionEntry(call, ['name', 'arguments']);
      if (isPresent(kept.id)) kept.id = alias(kept.id);
      return kept;
    });
  }
  return out;
}

/**
 * The chat request as it goes inside the envelope, reduced by `plainRequest` (which drops earlier
 * turns' reasoning and log probabilities) and `plainTopLevel`, with tool call ids replaced by
 * `idAliases`. Version 4 seals all of it, so the allowlist is data minimisation: NEAR gets the
 * fields a chat needs and nothing else Hermes adds. Throws `UnsupportedContent` for non-text
 * content, a non-string text field, `messages` or `tools` that isn't a list, top-level
 * `functions`, `prediction` or `stop`, a `response_format` other than `text`, `json_object` or
 * `json_schema` (which goes out as `json_object`, without its schema), and tool calls, tools or
 * an object `tool_choice` whose type isn't `function`. A string `tool_choice` other than `auto`,
 * `none` or `required` is dropped.
 */
export function innerRequest(body: Record<string, unknown>): Record<string, unknown> {
  const { plain, out } = reducedRequest(body);
  const alias = idAliases();
  if (Array.isArray(plain.messages)) out.messages = plain.messages.map((m: Record<string, unknown>): unknown => innerMessage(m, alias));
  if (Array.isArray(plain.tools)) out.tools = plain.tools.map((t: unknown): unknown => functionEntry(t, ['name', 'description']));
  if (typeof plain.tool_choice === 'string' && TOOL_CHOICE_MODES.has(plain.tool_choice)) out.tool_choice = plain.tool_choice;
  else if (isRecord(plain.tool_choice)) out.tool_choice = functionEntry(plain.tool_choice, ['name']);
  return out;
}

/** What a reply to one request is checked against. Kept only for that request. */
export interface ReplyContext {
  /** The request's X25519 shared secret with the model key. */
  shared: Uint8Array;
  requestNonce: Uint8Array;
  clientPub: Uint8Array;
  stream: boolean;
}

export interface RequestOptions extends SealInputs {
  /** Milliseconds since the epoch; NEAR refuses a request more than 300 s off its own clock. */
  nowMs: number;
  /** Test seam for NEAR's vectors. */
  requestNonce?: Uint8Array;
}

/**
 * The v4 envelope for a chat request, `{ model, stream, encrypted_request }`, and the context its
 * reply is opened with. The inner request's `stream` matches the outer flag, as NEAR requires.
 */
export function encryptRequestV4(
  body: Record<string, unknown>,
  modelKeyHex: string,
  client: NearClientKeys,
  opts: RequestOptions
): { envelope: { model: string; stream: boolean; encrypted_request: string }; context: ReplyContext } {
  const inner = innerRequest(body);
  const model = inner.model as string;
  const stream = inner.stream === true;
  inner.stream = stream;
  const clientPub = hexToBytes(client.publicKeyHex);
  const requestNonce = opts.requestNonce ?? randomBytes(REQUEST_NONCE_BYTES);
  const frame = requestFrame(Math.floor(opts.nowMs / 1000), requestNonce, utf8ToBytes(JSON.stringify(inner)));
  const { wire, shared } = sealToModel(frame, modelKeyHex, requestAad(clientPub, CHAT_PATH, model, stream), opts);
  return {
    envelope: { model, stream, encrypted_request: bytesToHex(wire) },
    context: { shared, requestNonce, clientPub, stream },
  };
}

/**
 * Opens one reply blob, `salt(16) || nonce(24) || ciphertext+tag`, for the given frame kind,
 * sequence number and finality. `pinnedSalt`, when set, must match the blob's salt. Returns the
 * decrypted JSON object, its text and the salt. Throws on anything that doesn't check out.
 */
function openBlob(
  hex: unknown,
  ctx: ReplyContext,
  frame: { kind: FrameKind; seq: number; final: boolean },
  pinnedSalt?: Uint8Array
): { value: Record<string, unknown>; text: string; salt: Uint8Array } {
  if (typeof hex !== 'string' || !HEX_RE.test(hex)) throw new SealFailure();
  const blob = hexToBytes(hex);
  if (blob.length < SALT_BYTES + NONCE_BYTES + TAG_BYTES) throw new SealFailure();
  const salt = blob.subarray(0, SALT_BYTES);
  if (pinnedSalt && !equalBytes(salt, pinnedSalt)) throw new SealFailure();
  const nonce = blob.subarray(SALT_BYTES, SALT_BYTES + NONCE_BYTES);
  const ct = blob.subarray(SALT_BYTES + NONCE_BYTES);
  const key = responseKey(ctx.shared, salt, ctx.clientPub, ctx.requestNonce);
  const aad = responseAad({ clientPub: ctx.clientPub, requestNonce: ctx.requestNonce, salt, path: CHAT_PATH, stream: ctx.stream, ...frame });
  let text: string;
  let value: unknown;
  try {
    text = utf8.decode(openResponseFrame(xchacha20poly1305(key, nonce, aad).decrypt(ct)));
    value = JSON.parse(text);
  } catch {
    throw new SealFailure();
  }
  if (!isRecord(value)) throw new SealFailure();
  return { value, text, salt: Uint8Array.from(salt) };
}

/** Throws unless every key of `outer` is a sealed field named in `sealed` or typed routing metadata. */
function checkOuter(outer: Record<string, unknown>, sealed: readonly string[]): void {
  for (const [key, value] of Object.entries(outer)) {
    if (sealed.includes(key)) continue;
    if (!OUTER_METADATA.has(key)) throw new SealFailure();
    if (value === null || value === undefined) continue;
    if (key === 'id' && (typeof value !== 'string' || value === '')) throw new SealFailure();
    if ((key === 'object' || key === 'model' || key === 'service_tier') && typeof value !== 'string') throw new SealFailure();
    if (key === 'created' && !Number.isSafeInteger(value)) throw new SealFailure();
    if (key === 'usage' && !isRecord(value)) throw new SealFailure();
  }
}

/**
 * A non-streamed v4 reply, built from the decrypted `encrypted_response` alone and reduced by
 * `replyObject`. Outer fields must be the listed metadata, and an outer `id` must match the
 * inner one. Throws on anything else.
 */
export function openResponse(outer: Record<string, unknown>, ctx: ReplyContext): Record<string, unknown> {
  checkOuter(outer, ['encrypted_response']);
  const { value } = openBlob(outer.encrypted_response, ctx, { kind: FRAME_RESPONSE, seq: 0, final: true });
  if (isPresent(outer.id) && value.id !== outer.id) throw new SealFailure();
  return replyObject(value);
}

/** Where a stream stands: still open, ended by a verified `encrypted_end`, aborted by a verified `encrypted_abort`, or failed. */
export type StreamOutcome = 'open' | 'ended' | 'aborted' | 'failed';

export interface StreamOpener {
  mapEvent(event: SseEvent): string | null | 'fail';
  readonly outcome: StreamOutcome;
}

/**
 * Opens a v4 stream one SSE event at a time, for `transformSse`. Each `encrypted_event` must
 * decrypt at the next sequence number under the salt of the first; it becomes one plain chunk
 * through `replyObject`. A verified `encrypted_end` whose `chunk_count` equals the events seen
 * maps to `[DONE]`. A verified `encrypted_abort` fails the stream with outcome `aborted`; any
 * other problem (a plain chunk, an `error` event or field, a bad tag, a salt change, a wrong count,
 * an id that changes) fails it with outcome `failed`. Comments and named events without data are
 * skipped. Nothing after the end or a failure is read.
 */
export function streamOpener(ctx: ReplyContext): StreamOpener {
  let outcome: StreamOutcome = 'open';
  let seq = 0;
  let salt: Uint8Array | undefined;
  let streamId: string | undefined;

  const step = (event: SseEvent): string | null | 'fail' => {
    if (outcome !== 'open') throw new SealFailure();
    if (event.event === 'error') throw new SealFailure();
    // A named event without data carries nothing; an empty data line is not a v4 frame.
    if (event.data === '') {
      if (event.event === null) throw new SealFailure();
      return null;
    }
    let outer: unknown;
    try {
      outer = JSON.parse(event.data);
    } catch {
      throw new SealFailure();
    }
    if (!isRecord(outer)) throw new SealFailure();
    checkOuter(outer, ['encrypted_event', 'encrypted_end', 'encrypted_abort']);
    const present = ['encrypted_event', 'encrypted_end', 'encrypted_abort'].filter((key) => key in outer);
    if (present.length !== 1) throw new SealFailure();
    const outerId = isPresent(outer.id) ? (outer.id as string) : undefined;

    if (present[0] === 'encrypted_event') {
      const opened = openBlob(outer.encrypted_event, ctx, { kind: FRAME_STREAM_EVENT, seq, final: false }, salt);
      salt ??= opened.salt;
      const id = opened.value.id;
      if (isPresent(id)) {
        if (typeof id !== 'string' || id === '' || (streamId !== undefined && id !== streamId)) throw new SealFailure();
        streamId = id;
      }
      if (outerId !== undefined && id !== outerId) throw new SealFailure();
      seq += 1;
      return JSON.stringify(replyObject(opened.value));
    }

    if (present[0] === 'encrypted_end') {
      const opened = openBlob(outer.encrypted_end, ctx, { kind: FRAME_STREAM_END, seq, final: true }, salt);
      if (!END_RE.test(opened.text) || opened.value.chunk_count !== seq) throw new SealFailure();
      if (outerId !== undefined && streamId !== undefined && outerId !== streamId) throw new SealFailure();
      outcome = 'ended';
      return '[DONE]';
    }

    const opened = openBlob(outer.encrypted_abort, ctx, { kind: FRAME_STREAM_ABORT, seq, final: true }, salt);
    const { chunk_count: count, error } = opened.value;
    const keys = Object.keys(opened.value);
    if (keys.length !== 2 || count !== seq || !isRecord(error)) throw new SealFailure();
    if (typeof error.message !== 'string' || error.message === '' || typeof error.type !== 'string' || error.type === '' || !('code' in error)) {
      throw new SealFailure();
    }
    if (outerId !== undefined && streamId !== undefined && outerId !== streamId) throw new SealFailure();
    outcome = 'aborted';
    return 'fail';
  };

  return {
    mapEvent(event) {
      try {
        return step(event);
      } catch {
        if (outcome === 'open') outcome = 'failed';
        return 'fail';
      }
    },
    get outcome() {
      return outcome;
    },
  };
}

export function nearHeaders(client: NearClientKeys, modelKeyHex: string): Record<string, string> {
  return {
    'X-Signing-Algo': 'ed25519',
    'X-Client-Pub-Key': client.publicKeyHex,
    'X-Model-Pub-Key': normalisedModelKey(modelKeyHex),
    'X-Encryption-Version': '4',
  };
}
