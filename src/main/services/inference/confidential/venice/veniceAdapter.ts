/**
 * Venice as a confidential provider (ADR 0047, trust level C).
 *
 * Venice reports that NEAR AI runs the TEEs for its E2EE models (`tee_provider`, recorded
 * 2026-12-09). Before a chat, this process verifies the model's attestation
 * (`veniceAttestation.ts`): the TDX quote commits to the secp256k1 key requests are sealed to.
 * Each chat then seals every user and system message's content to that key with a fresh client
 * key pair, sends the three E2EE headers, and opens the reply's text with the client key.
 * Assistant and tool messages go in plaintext, as Venice requires; any other role is refused
 * before sending. What keeps Venice at C: tool definitions, tool results and assistant messages
 * travel in plaintext, and replies are sealed to the client key named in a plain header, which
 * Venice's gateway could swap to read or forge them.
 *
 * Reply rule: `content` and `refusal` must be packed and open, or the reply fails as
 * `mid-stream`; reasoning text opens when packed and is dropped otherwise; tool call names and
 * arguments open when packed and pass as sent otherwise; a choice, message or delta that isn't an
 * object fails the reply. Errors from fetch, the verifiers and the crypto reduce to a failure kind
 * and a fixed detail.
 *
 * Endpoints, headers and error codes from https://docs.venice.ai/guides/features/tee-e2ee-models
 * and https://docs.venice.ai/api-reference/error-codes, read 2026-12-09.
 */
import type { AdapterChatResult, AdapterFailure, ConfidentialAdapter, ListedOffer } from '../adapter';
import {
  discard,
  fetchModelList,
  knownEntries,
  listedOfferOf,
  mapAccountError,
  modelKeyCache,
  parseJson,
  plainChatOf,
  postChat,
  rateLimited,
  replyObject,
  sharedMethods,
  UnsupportedContent,
} from '../adapterKit';
import type { SseEvent } from '../sseTransform';
import { liveNearVerifierDeps } from '../near/nearAttestation';
import type { NearAdapterOptions } from '../near/nearAdapter';
import { verifyVeniceAttestation } from './veniceAttestation';
import { isPacked, newClientKeys, openFrom, sealTo, type VeniceClientKeys } from './veniceCrypto';
import { isRecord } from '../../../../../shared/utils/isRecord';

const BASE_URL = 'https://api.venice.ai/api/v1';
/** Reply fields that must decrypt when they hold text. */
const SEALED_FIELDS = ['content', 'refusal'] as const;
/** Reasoning fields: opened when packed, else dropped. */
const REASONING_FIELDS = ['reasoning_content', 'reasoning'] as const;
/** Roles whose content Venice requires sealed. */
const SEALED_ROLES = new Set(['user', 'system']);
/** Roles Venice takes in plaintext. Any other role is refused, so nothing goes out unsealed by default. */
const PLAIN_ROLES = new Set(['assistant', 'tool']);

/** NEAR's options: Venice's E2EE models run on NEAR AI's TEEs and are checked with NEAR's verifier dependencies. */
export type VeniceAdapterOptions = NearAdapterOptions;

/** The error text or code a Venice error body carries; never kept or logged. */
function errorText(body: string): string {
  const parsed = parseJson(body);
  if (!isRecord(parsed)) return '';
  const parts: string[] = [];
  if (typeof parsed.code === 'string') parts.push(parsed.code);
  if (typeof parsed.error === 'string') parts.push(parsed.error);
  if (isRecord(parsed.error) && typeof parsed.error.message === 'string') parts.push(parsed.error.message);
  return parts.join(' ');
}

/**
 * A Venice error reply as a failure kind. Venice sends most error codes only as message text, so
 * a 401 for a model the plan doesn't include (`PRO_ONLY_MODEL`) is told apart from a bad key by its
 * message and reported as `server` with detail `plan-required`: the key works. A 429's
 * `x-ratelimit-reset-requests` is a Unix time in milliseconds; `MODEL_OVERLOADED` uses Retry-After.
 * A 502 is Venice's TEE provider failing (`TEE_ATTESTATION_FAILED`, `TEE_SIGNATURE_FAILED`).
 */
export function mapVeniceError(status: number, body: string, headers: Headers, now: () => number = Date.now): AdapterFailure {
  if (status === 401 && /PRO_ONLY_MODEL|only available to pro users/i.test(errorText(body))) {
    return { kind: 'server', status, detail: 'plan-required' };
  }
  if (status === 429) {
    const reset = headers.get('x-ratelimit-reset-requests');
    const resetAt = reset !== null && /^\s*\d+\s*$/.test(reset) ? Number(reset) : NaN;
    const wait = resetAt - now();
    if (Number.isFinite(wait) && wait > 0) return { kind: 'rate-limited', retryAfterMs: wait };
    return rateLimited(headers);
  }
  if (status === 502) return { kind: 'attestation-failed', detail: 'tee-unavailable' };
  return mapAccountError(status, body, headers);
}

/** USD per million tokens from Venice's `model_spec.pricing.<kind>.usd`. */
function usd(pricing: Record<string, unknown>, kind: string): number | null {
  const entry = pricing[kind];
  const value = isRecord(entry) ? entry.usd : undefined;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function listedOffer(entry: Record<string, unknown>): ListedOffer {
  const spec = isRecord(entry.model_spec) ? entry.model_spec : {};
  const pricing = isRecord(spec.pricing) ? spec.pricing : {};
  const input = usd(pricing, 'input');
  const output = usd(pricing, 'output');
  return listedOfferOf(entry, {
    context: typeof entry.context_length === 'number' ? entry.context_length : spec.availableContextTokens,
    // Venice reports quantization as "not-available" for its E2EE models.
    precision: null,
    input,
    cachedInput: usd(pricing, 'cache_input'),
    output,
  });
}

/** Whether Venice flags the model as E2EE (`model_spec.capabilities.supportsE2EE`). */
function isE2ee(entry: unknown): boolean {
  if (!isRecord(entry) || !isRecord(entry.model_spec)) return false;
  const capabilities = entry.model_spec.capabilities;
  return isRecord(capabilities) && capabilities.supportsE2EE === true;
}

/** The request with every user and system message's content sealed to `keyHex`. Throws `UnsupportedContent` for content that isn't text. */
function sealedRequest(request: Record<string, unknown>, keyHex: string): Record<string, unknown> {
  if (!Array.isArray(request.messages)) throw new UnsupportedContent();
  const messages = request.messages.map((message: unknown): unknown => {
    if (!isRecord(message)) throw new UnsupportedContent();
    if (PLAIN_ROLES.has(message.role as string)) return message;
    if (!SEALED_ROLES.has(message.role as string) || typeof message.content !== 'string') throw new UnsupportedContent();
    return { ...message, content: sealTo(message.content, keyHex) };
  });
  return { ...request, messages };
}

/** `value` opened when it is packed; any other value as is. */
function openIfPacked(value: unknown, client: VeniceClientKeys): unknown {
  return typeof value === 'string' && isPacked(value) ? openFrom(value, client) : value;
}

/**
 * Tool calls with `function.name` and `arguments` opened when packed. Venice's docs say nothing
 * on sealing them; NEAR's E2EE, which serves these models, seals them. A JSON argument string is
 * never packed hex, so plain ones pass unchanged.
 */
function openedToolCalls(calls: unknown, client: VeniceClientKeys): unknown {
  if (!Array.isArray(calls)) return calls;
  return calls.map((call: unknown): unknown => {
    if (!isRecord(call) || !isRecord(call.function)) return call;
    const fn: Record<string, unknown> = { ...call.function };
    if ('name' in fn) fn.name = openIfPacked(fn.name, client);
    if ('arguments' in fn) fn.arguments = openIfPacked(fn.arguments, client);
    return { ...call, function: fn };
  });
}

/** One message or delta with its text opened under the reply rule. Throws when a sealed field doesn't open or it isn't an object. */
function openedMessage(message: unknown, client: VeniceClientKeys): unknown {
  if (!isRecord(message)) throw new Error('Venice reply message isn’t an object');
  const out: Record<string, unknown> = { ...message };
  for (const field of SEALED_FIELDS) {
    const value = out[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') throw new Error('Venice reply field isn’t text');
    out[field] = openFrom(value, client);
  }
  for (const field of REASONING_FIELDS) {
    const value = out[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string' && isPacked(value)) out[field] = openFrom(value, client);
    else delete out[field];
  }
  if ('tool_calls' in out) out.tool_calls = openedToolCalls(out.tool_calls, client);
  return out;
}

/** A completion or chunk with every choice's message or delta opened, then cut by `replyObject`. */
function openedReply(reply: Record<string, unknown>, client: VeniceClientKeys): Record<string, unknown> {
  if (!Array.isArray(reply.choices)) return replyObject(reply);
  const choices = reply.choices.map((choice: unknown): unknown => {
    if (!isRecord(choice)) throw new Error('Venice reply choice isn’t an object');
    const out: Record<string, unknown> = { ...choice };
    if ('message' in choice) out.message = openedMessage(choice.message, client);
    if ('delta' in choice) out.delta = openedMessage(choice.delta, client);
    return out;
  });
  return replyObject({ ...reply, choices });
}

/** Maps one SSE event to its opened chunk; an error chunk, a non-chunk or a field that won't open fails the stream. */
function streamOpener(client: VeniceClientKeys): (event: SseEvent) => string | null | 'fail' {
  return (event) => {
    if (event.event !== null && event.data === '') return null;
    const chunk = parseJson(event.data);
    if (!isRecord(chunk) || 'error' in chunk) return 'fail';
    try {
      return JSON.stringify(openedReply(chunk, client));
    } catch {
      return 'fail';
    }
  };
}

export function createVeniceAdapter(opts: VeniceAdapterOptions): ConfidentialAdapter {
  const fetchImpl = opts.fetch ?? fetch;
  const verifier = opts.verifier ?? liveNearVerifierDeps(fetchImpl);
  const now = opts.now ?? Date.now;
  const auth = { authorization: `Bearer ${opts.apiKey}` };
  /** Verified enclave keys by provider model id. */
  const keys = modelKeyCache({
    provider: 'venice',
    now,
    log: opts.log ?? ((): void => undefined),
    fetchEvidence: (model, nonce, signal) =>
      fetchImpl(`${BASE_URL}/tee/attestation?model=${encodeURIComponent(model)}&nonce=${nonce}`, { headers: auth, signal }),
    async verify(reply, model, nonce, signal) {
      const verified = await verifyVeniceAttestation(reply, model, nonce, verifier, signal);
      if (verified.ok === false) return { ok: false, detail: verified.detail, tcbStatus: verified.tcbStatus ?? null };
      return { ok: true, keyHex: verified.signingKeyHex, tcbStatus: verified.tcbStatus };
    },
  });

  async function chat(body: string, signal: AbortSignal): Promise<AdapterChatResult> {
    const plain = plainChatOf(body);
    if (plain.ok === false) return plain;
    const { model } = plain;

    const key = await keys.keyFor(model, signal);
    if (key.ok === false) return { ok: false, failure: key.failure };

    const client = newClientKeys();
    let request: Record<string, unknown>;
    try {
      request = sealedRequest(plain.request, key.keyHex);
    } catch (err) {
      return keys.failSeal(model, err, signal);
    }

    const sent = await postChat(
      fetchImpl,
      `${BASE_URL}/chat/completions`,
      {
        headers: {
          ...auth,
          'content-type': 'application/json',
          'X-Venice-TEE-Client-Pub-Key': client.publicHex,
          'X-Venice-TEE-Model-Pub-Key': key.keyHex,
          'X-Venice-TEE-Signing-Algo': 'ecdsa',
        },
        body: JSON.stringify(request),
      },
      signal,
      (status, errorBody, headers) => mapVeniceError(status, errorBody, headers, now)
    );
    return keys.settleChat(model, sent, {
      stream: request.stream === true,
      mapEvent: streamOpener(client),
      signal,
      open: (reply) => openedReply(reply, client),
    });
  }

  return {
    providerId: 'venice',

    /** `GET /api_keys/rate_limits` takes the key and costs nothing; a 401 is a bad key. */
    async checkKey(signal) {
      let res: Response;
      try {
        res = await fetchImpl(`${BASE_URL}/api_keys/rate_limits`, { headers: auth, signal });
      } catch {
        return { ok: false, failure: { kind: 'unreachable', detail: signal.aborted ? 'aborted' : 'key check' } };
      }
      discard(res);
      if (res.ok) return { ok: true };
      // A 5xx here is the key endpoint failing, not the TEE provider, so it isn't read as a hardware check.
      if (res.status >= 500) return { ok: false, failure: { kind: 'unreachable', detail: 'key check' } };
      const failure = mapVeniceError(res.status, '', res.headers, now);
      return failure.kind === 'no-balance' ? { ok: true } : { ok: false, failure };
    },

    async listModels(signal) {
      const data = await fetchModelList(fetchImpl, `${BASE_URL}/models`, 'Venice', { headers: auth }, signal);
      return knownEntries(data.filter(isE2ee), opts.models).map(listedOffer);
    },

    ...sharedMethods(opts.models, keys.getUnlessRecent, chat),
  };
}
