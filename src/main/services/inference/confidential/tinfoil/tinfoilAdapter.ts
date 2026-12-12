/**
 * Tinfoil as a confidential provider (ADR 0047, trust level B while Tinfoil's V3 attestation is
 * in beta).
 *
 * Before the first chat, the adapter verifies the router enclave at `inference.tinfoil.sh`
 * against Sigstore-logged releases of `tinfoilsh/confidential-model-router`, and takes the TLS
 * key the verified enclave serves with. Every chat goes over a connection pinned to that key, so
 * the request is readable only inside the attested router, which verifies each model enclave
 * before forwarding. A verification is reused for 30 minutes, or until its freshness runs out if
 * that comes first, and dropped after a failed chat that used it, unless the chat was refused for
 * the account or the request. There is no unpinned route. Errors from fetch and the verifier are reduced to a failure kind and a
 * fixed detail; their text may quote a URL or body.
 */
import type { AdapterChatResult, AdapterFailure, ConfidentialAdapter, ListedOffer } from '../adapter';
import { failureKeepsVerification, fetchModelList, knownEntries, listedOfferOf, oneTokenKeyCheck, parseJson, plainChatOf, plainChunk, postChat, rateLimited, receiveReply, replyResponse, serverFailure, sharedMethods, KEY_LIFETIME_MS, REPLY_LIMIT, attestationCache, type Attested } from '../adapterKit';
import { pinnedFetch as livePinnedFetch, PinMismatchError, type PinnedFetch } from './pinnedFetch';
import { attestTinfoil, loadTinfoilVerifier, type TinfoilVerifierLike } from './tinfoilAttestation';
import { isRecord } from '../../../../../shared/utils/isRecord';

const BASE_URL = 'https://inference.tinfoil.sh';

interface RouterKey {
  fingerprint: string;
  verifiedAt: number;
  /** When the key stops being used: 30 minutes after the check, or the freshness bound if sooner. */
  usableUntil: number;
  pinned: PinnedFetch;
}

export interface TinfoilAdapterOptions {
  apiKey: string;
  /** The provider model ids the catalog maps for Tinfoil. The first is used for key checks. */
  models: string[];
  /** For the keyless attestation document and model list. */
  fetch?: typeof fetch;
  /** Builds a fetch pinned to a TLS key fingerprint. Tests pass a stand-in. */
  pinnedFetch?: (fingerprint: string) => PinnedFetch;
  verifier?: () => Promise<TinfoilVerifierLike>;
  now?: () => number;
  log?: (message: string, data: Record<string, unknown>) => void;
}

/** Whether an error body's `error.type` or `error.code` is `insufficient_quota`. */
function isInsufficientQuota(body: string): boolean {
  const parsed = parseJson(body);
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
  return error !== null && (error.type === 'insufficient_quota' || error.code === 'insufficient_quota');
}

/**
 * A Tinfoil error reply as a failure kind. A 429 with `insufficient_quota` is a key's spend cap,
 * which waiting doesn't lift, so it reads as no balance. The body is never logged.
 */
export function mapTinfoilError(status: number, body: string, headers: Headers): AdapterFailure {
  if (status === 401) return { kind: 'bad-key' };
  if (status === 402) return { kind: 'no-balance' };
  if (status === 429) return isInsufficientQuota(body) ? { kind: 'no-balance' } : rateLimited(headers);
  return serverFailure(status, body);
}

/** USD per million tokens as Tinfoil lists it. Null when missing or not a number. */
function usdPerMillion(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function listedOffer(entry: Record<string, unknown>): ListedOffer {
  const pricing = isRecord(entry.pricing) ? entry.pricing : {};
  const input = usdPerMillion(pricing.inputTokenPricePer1M);
  const output = usdPerMillion(pricing.outputTokenPricePer1M);
  return listedOfferOf(entry, {
    context: entry.context_window,
    precision: null,
    input,
    cachedInput: usdPerMillion(pricing.cachedInputTokenPricePer1M),
    output,
  });
}

export function createTinfoilAdapter(opts: TinfoilAdapterOptions): ConfidentialAdapter {
  const fetchImpl = opts.fetch ?? fetch;
  const makePinned = opts.pinnedFetch ?? ((fingerprint: string): PinnedFetch => livePinnedFetch(fingerprint));
  const verifier = opts.verifier ?? loadTinfoilVerifier;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((): void => undefined);
  /** Attests the router and builds its key; `routerKey` decides whether to keep it. */
  async function attestNow(model: string, signal: AbortSignal): Promise<Attested<RouterKey>> {
    const result = await attestTinfoil({ fetch: fetchImpl, verifier, signal, now: now() });
    if (result.ok === false) {
      const failure = result.failure;
      log('confidential attestation', {
        provider: 'tinfoil',
        model,
        outcome: failure.kind === 'attestation-failed' ? `failed:${failure.detail}` : failure.kind,
        tcbStatus: null,
      });
      return { ok: false, failure };
    }
    const verifiedAt = now();
    const usableUntil = Math.min(verifiedAt + KEY_LIFETIME_MS, result.freshUntil ?? Infinity);
    const key: RouterKey = { fingerprint: result.fingerprint, verifiedAt, usableUntil, pinned: makePinned(result.fingerprint) };
    log('confidential attestation', { provider: 'tinfoil', model, outcome: 'verified', tcbStatus: null, release: result.release });
    return { ok: true, value: key };
  }

  /** The verified router key. Tinfoil's router serves every model, so one check covers them all. */
  const routerKey = attestationCache({ attest: attestNow, now, release: (key: RouterKey): void => key.pinned.close() });
  const drop = routerKey.drop;

  /**
   * A failed chat drops the router key it used, in case the router (and its TLS key) changed: a
   * pinned connection to a new key fails as `unreachable` with detail `pin` and the next chat
   * attests again. A failure about the account or the request, a 5xx (its reply came over a
   * connection that passed the pin, so the key still holds), or an abort (the caller leaving)
   * leaves the key.
   */
  function failChat(failure: AdapterFailure, signal: AbortSignal, used: RouterKey): AdapterChatResult {
    const keeps = failureKeepsVerification(failure) || (failure.kind === 'server' && failure.status >= 500);
    if (!keeps && !signal.aborted) drop(used);
    return { ok: false, failure };
  }

  /** The used key's fetch, noting whether the connection was refused for its TLS key. */
  function watchPin(used: RouterKey): { fetch: typeof fetch; refused: () => boolean } {
    let refused = false;
    const watched = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      try {
        return await used.pinned.fetch(input, init);
      } catch (err) {
        if (err instanceof PinMismatchError) refused = true;
        throw err;
      }
    }) as typeof fetch;
    return { fetch: watched, refused: () => refused };
  }

  async function chat(body: string, signal: AbortSignal): Promise<AdapterChatResult> {
    const parsed = plainChatOf(body);
    if (parsed.ok === false) return parsed;
    const { request } = parsed;

    const key = await routerKey.get(parsed.model, signal);
    if (key.ok === false) return { ok: false, failure: key.failure };
    const used = key.value;
    const pin = watchPin(used);

    let sent = await postChat(
      pin.fetch,
      `${BASE_URL}/v1/chat/completions`,
      { headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(request) },
      signal,
      mapTinfoilError
    );
    if (sent.ok === false && pin.refused() && !signal.aborted) {
      log('confidential pin mismatch', { provider: 'tinfoil', model: parsed.model });
      sent = { ok: false, failure: { kind: 'unreachable', detail: 'pin' } };
    }
    const received = await receiveReply(sent, {
      stream: request.stream === true,
      mapEvent: plainChunk,
      signal,
      limit: REPLY_LIMIT,
      drop: (): void => drop(used),
      fail: (failure) => failChat(failure, signal, used),
    });
    if ('done' in received) return received.done;
    const response = replyResponse(received.reply);
    return response ? { ok: true, response } : failChat({ kind: 'mid-stream', detail: 'unreadable reply' }, signal, used);
  }

  return {
    providerId: 'tinfoil',

    checkKey: oneTokenKeyCheck(opts.models, chat),

    async listModels(signal) {
      const data = await fetchModelList(fetchImpl, `${BASE_URL}/v1/models`, 'Tinfoil', {}, signal);
      return knownEntries(data, opts.models).map(listedOffer);
    },

    ...sharedMethods(opts.models, routerKey.getUnlessRecent, chat),

    close: routerKey.close,
  };
}
