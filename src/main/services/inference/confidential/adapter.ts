import type { LevelCapReason, ModelPrice, Precision, TrustLevel } from '../../../../shared/types/confidential';

export type { LevelCapReason };

/**
 * One confidential provider, as the router talks to it (ADR 0047 §2). An adapter encrypts
 * requests, checks the provider's hardware, lists its models, reads the balance and maps the
 * provider's errors to the kinds below. Each provider gets its own: NEAR AI, Prem, Tinfoil and
 * Privatemode have real adapters, and the other catalog entries use `createDevAdapter`.
 */

export type AdapterFailure =
  | { kind: 'rate-limited'; retryAfterMs?: number }
  | { kind: 'no-balance' }
  | { kind: 'bad-key' }
  | { kind: 'unreachable'; detail?: string }
  /**
   * `level` and `levelReason` come with `detail: 'below-level'`: the provider passed its check at
   * that level, below the request's `minLevel`, so nothing was sent.
   */
  | { kind: 'attestation-failed'; detail?: string; level?: TrustLevel; levelReason?: LevelCapReason }
  /**
   * `contextOverflow`: a request error whose body says the request is longer than the model's
   * context. `detail`: a fixed label for a request error an adapter recognises, such as NEAR's
   * `e2ee-replay`. `refusedHere`: Boundary refused to send the request, so the provider never saw it.
   */
  | { kind: 'server'; status: number; contextOverflow?: true; detail?: string; refusedHere?: true }
  /** The reply had started streaming. Never retried elsewhere. */
  | { kind: 'mid-stream'; detail?: string };

/**
 * True when the pool should try its next provider (ADR 0047 §8). Every failure before the first
 * byte that is this provider's problem moves on; a 4xx other than those mapped above is the
 * request's problem and wouldn't fare better elsewhere.
 */
export function failureMovesOn(failure: AdapterFailure): boolean {
  if (failure.kind === 'mid-stream') return false;
  if (failure.kind === 'server') return failure.status >= 500;
  return true;
}

/** A model as the provider's own API lists it. */
export interface ListedOffer {
  providerModelId: string;
  contextLength: number | null;
  precision: Precision | null;
  price: ModelPrice | null;
}

/**
 * A hardware check's result. `unreachable` marks a check that couldn't run (a network error, a
 * provider's 5xx or 429, an abort) as opposed to evidence that failed; neither lets a chat send.
 * A pass with `level` found the provider at that level rather than its catalog level, for
 * `levelReason`; without it the catalog level stands. Only Privatemode sets it.
 */
export type AttestationResult =
  | { ok: true; level?: TrustLevel; levelReason?: LevelCapReason }
  | { ok: false; detail: string; unreachable?: true };

export type AdapterChatResult =
  | {
      ok: true;
      response: Response;
      /**
       * The level of the check the chat was sent under, from an adapter whose level can change at
       * runtime (Privatemode), with `levelReason` when it is below the catalog's.
       */
      level?: TrustLevel;
      levelReason?: LevelCapReason;
      /**
       * Settles, with a `mid-stream` failure, only if the reply breaks after its head (a stream that
       * doesn't decrypt, ends in an error or is cut off). A clean end or an abort leaves it pending.
       */
      failed?: Promise<AdapterFailure>;
    }
  | { ok: false; failure: AdapterFailure };

/**
 * The `unreachable` detail of a chat an adapter refused because it was closed before the chat went
 * out. It says nothing about the provider.
 */
export const ADAPTER_CLOSED = 'closed';

export interface ConfidentialAdapter {
  readonly providerId: string;
  /** Whether the provider accepts the API key. */
  checkKey(signal: AbortSignal): Promise<{ ok: true } | { ok: false; failure: AdapterFailure }>;
  /** Checks the provider's hardware for one model. `null` checks the first model the adapter knows. */
  verifyAttestation(providerModelId: string | null, signal: AbortSignal): Promise<AttestationResult>;
  listModels(signal: AbortSignal): Promise<ListedOffer[]>;
  /** USD, or null when the provider can't report it. */
  readBalance(signal: AbortSignal): Promise<number | null>;
  /** Sends a request with one tool and reports whether a tool call came back. */
  testToolCall(signal: AbortSignal): Promise<boolean>;
  /**
   * `body` is an OpenAI chat completions request. Resolves at the reply's head. `minLevel` is the
   * request's floor: an adapter whose level can change at runtime (Privatemode) refuses to send
   * below it, with `attestation-failed` / `below-level`. Others ignore it.
   */
  chat(body: string, signal: AbortSignal, opts?: { minLevel?: TrustLevel }): Promise<AdapterChatResult>;
  /**
   * Releases what the adapter keeps open between calls, such as pooled connections. The service
   * calls it when it drops a cached adapter (re-add, remove, unreadable key, changed pins) and
   * after the add flow's and each refresh's own adapter finish. A chat already sent finishes; one
   * not sent yet may be refused with `ADAPTER_CLOSED`.
   */
  close?(): void;
}
