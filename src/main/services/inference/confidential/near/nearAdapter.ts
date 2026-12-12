/**
 * NEAR AI Cloud as a confidential provider (ADR 0047, trust level B).
 *
 * Every chat is sealed whole under NEAR's E2EE version 4 to a model key that came out of hardware
 * evidence this process verified for that model within the last 30 minutes, and pinned with
 * `X-Model-Pub-Key`. There is no plaintext route and no older version to fall back to. Replies
 * are opened here with a key only that model and this process can derive, so the router hands
 * Hermes plain OpenAI chat completions output that the model itself sealed, and a stream counts
 * as complete only after NEAR's sealed end frame. Errors from fetch, the verifiers and the crypto
 * are reduced to a failure kind and a fixed detail; their text may quote a URL or body.
 */
import type { Precision } from '../../../../../shared/types/confidential';
import type { AdapterChatResult, AdapterFailure, ConfidentialAdapter, ListedOffer } from '../adapter';
import { fetchModelList, knownEntries, listedOfferOf, mapAccountError, modelKeyCache, oneTokenKeyCheck, parseJson, postChat, sharedMethods } from '../adapterKit';
import { pickVerifiedModelKey, liveNearVerifierDeps, type NearVerifierDeps } from './nearAttestation';
import { encryptRequestV4, nearHeaders, newClientKeys, openResponse, streamOpener, type ReplyContext } from './nearCrypto';
import { isRecord } from '../../../../../shared/utils/isRecord';

const BASE_URL = 'https://cloud-api.near.ai/v1';
export interface NearAdapterOptions {
  apiKey: string;
  /** The provider model ids the catalog maps for the provider. The first is used where no model is named (hardware and tool checks, and NEAR's key check). */
  models: string[];
  fetch?: typeof fetch;
  verifier?: NearVerifierDeps;
  now?: () => number;
  log?: (message: string, data: Record<string, unknown>) => void;
}

/**
 * The fixed detail for a 400 that NEAR's E2EE layer sent: a request nonce it has seen
 * (`e2ee-replay`), a timestamp outside its 300 s window (`e2ee-clock`), or a refused encryption
 * version (`e2ee-version`). Null for any other body. The body is matched, never kept or logged.
 */
function e2eeDetail(body: string): string | null {
  const parsed = parseJson(body);
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
  if (error?.code === 'e2ee_replay') return 'e2ee-replay';
  const text = body.toLowerCase();
  if (text.includes('freshness window')) return 'e2ee-clock';
  if (text.includes('x-encryption-version') || /e2ee (?:version|v\d)/.test(text)) return 'e2ee-version';
  return null;
}

/** A NEAR error reply as a failure kind, with a fixed detail for a 400 from its E2EE layer. */
export function mapNearError(status: number, body: string, headers: Headers): AdapterFailure {
  const failure = mapAccountError(status, body, headers);
  if (status !== 400 || failure.kind !== 'server') return failure;
  const detail = e2eeDetail(body);
  return detail === null ? failure : { ...failure, detail };
}

/** USD per token as a string, to USD per million tokens. Null when missing or not a number. */
function perMillion(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number((n * 1_000_000).toPrecision(12));
}

function precisionOf(quantization: unknown): Precision | null {
  if (typeof quantization !== 'string') return null;
  const q = quantization.toLowerCase();
  if (q === 'fp8') return 'fp8';
  if (q === 'bf16') return 'bf16';
  if (q === 'fp4' || q === 'nvfp4') return 'fp4';
  return null;
}

function listedOffer(entry: Record<string, unknown>): ListedOffer {
  const pricing = isRecord(entry.pricing) ? entry.pricing : {};
  const input = perMillion(pricing.prompt);
  const output = perMillion(pricing.completion);
  return listedOfferOf(entry, {
    context: entry.context_length,
    precision: precisionOf(entry.quantization),
    input,
    cachedInput: perMillion(pricing.input_cache_read),
    output,
  });
}

/**
 * Whether NEAR runs the model in its own TEEs. Its list also holds `attested 3p` models and
 * models routed to their makers (`openai`, `anthropic` and others), which don't serve its E2EE
 * from an enclave NEAR attests.
 */
function runsInNearTee(entry: unknown): boolean {
  return isRecord(entry) && entry.owned_by === 'nearai';
}

export function createNearAdapter(opts: NearAdapterOptions): ConfidentialAdapter {
  const fetchImpl = opts.fetch ?? fetch;
  const verifier = opts.verifier ?? liveNearVerifierDeps(fetchImpl);
  const now = opts.now ?? Date.now;
  /** Verified model keys by provider model id. */
  const keys = modelKeyCache({
    provider: 'near',
    now,
    log: opts.log ?? ((): void => undefined),
    fetchEvidence: (model, nonce, signal) =>
      fetchImpl(`${BASE_URL}/attestation/report?model=${encodeURIComponent(model)}&signing_algo=ed25519&nonce=${nonce}`, {
        headers: { 'x-no-aliasing': 'true' },
        signal,
      }),
    // A closed model's report is an error body with no model attestations, which fails here.
    async verify(report, model, nonce, signal) {
      const picked = await pickVerifiedModelKey(report, nonce, model, verifier, signal);
      if (picked.ok === false) return { ok: false, detail: picked.detail, tcbStatus: 'tcbStatus' in picked ? (picked.tcbStatus ?? null) : null };
      return { ok: true, keyHex: picked.modelKeyHex, tcbStatus: picked.tcbStatus };
    },
  });

  async function chat(body: string, signal: AbortSignal): Promise<AdapterChatResult> {
    const request = parseJson(body);
    if (!isRecord(request) || typeof request.model !== 'string' || request.model === '') {
      return { ok: false, failure: { kind: 'server', status: 400 } };
    }
    const model = request.model;

    const key = await keys.keyFor(model, signal);
    if (key.ok === false) return { ok: false, failure: key.failure };

    const client = newClientKeys();
    let envelope: Record<string, unknown>;
    let context: ReplyContext;
    let headers: Record<string, string>;
    try {
      // innerRequest (inside) drops log probabilities and earlier turns' reasoning, and keeps the allowlist.
      ({ envelope, context } = encryptRequestV4(request, key.keyHex, client, { nowMs: now() }));
      headers = nearHeaders(client, key.keyHex);
    } catch (err) {
      return keys.failSeal(model, err, signal);
    }

    const sent = await postChat(
      fetchImpl,
      `${BASE_URL}/chat/completions`,
      {
        headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json', 'x-no-aliasing': 'true', ...headers },
        body: JSON.stringify(envelope),
      },
      signal,
      mapNearError
    );
    const opener = streamOpener(context);
    return keys.settleChat(model, sent, {
      stream: context.stream,
      mapEvent: opener.mapEvent,
      signal,
      open: (reply) => openResponse(reply, context),
      // A stream the model aborted with a verified frame says nothing against its key; any other break does.
      streamAborted: () => opener.outcome === 'aborted',
      // NEAR's plain [DONE] is unauthenticated; only the sealed end frame completes a stream.
      sse: { providerDoneFails: true },
    });
  }

  return {
    providerId: 'near',

    checkKey: oneTokenKeyCheck(opts.models, chat),

    async listModels(signal) {
      const data = await fetchModelList(fetchImpl, `${BASE_URL}/models`, 'NEAR', { headers: { 'x-no-aliasing': 'true' } }, signal);
      return knownEntries(data.filter(runsInNearTee), opts.models).map(listedOffer);
    },

    ...sharedMethods(opts.models, keys.getUnlessRecent, chat),
  };
}
