import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { PoolMoveReason, TrustLevel } from '../../../../shared/types/confidential';
import type { PeerModelRef } from '@boundary/circles/shared';
import type { InferenceChainEntryState } from '../../../../shared/types/inferenceChain';
import type { PoolSendResult } from '../confidential/poolSender';
import { llmRequestHeaders } from '../../onboarding/llmEndpoint';
import { checkBridgeRequest, readLimitedBody } from '../../hostBridge/requestGuard';
import {
  opensNewTurn,
  planChainAttempts,
  runChainAttempts,
  shouldFallBack,
  type ChainAttemptOutcome,
  type ChainAttemptRecord,
} from '../chain/chainAttempts';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { shortChainKey } from '../../../../shared/inferenceChainKey';
import { HeldReply, isEventStream, readRefusal, type ReplyError } from './heldReply';
import { localFetch, type LocalFetch } from './localFetch';
import { createModelGate, type ModelGate } from './modelGate';
import { ROUTER_ERROR_TYPE, ROUTER_SESSION_HEADER } from './routerWire';
import { endpointPath } from '../../../../shared/utils/endpointUrl';

/**
 * The inference router (ADR 0033 §5–8). llm-proxy's chat and LightRAG routes point here when a
 * chain has more than one entry, or one model alone: a local one takes turns at the model gate
 * (ADR 0035), and a cloud one is kept from private chats' requests. The router walks the chain and streams the first answer back.
 *
 * Plain Node, so tests drive it with real sockets. It listens on loopback only and passes the
 * host bridge's request checks (ADR 0027 §2): containers reach it through host.docker.internal
 * with the token llm-proxy sends as its upstream key.
 */

/** The entry that served, as `chainEntryKey`; feeds the chat's provenance line (ADR 0033 §3). */
export const ROUTER_SERVED_HEADER = 'x-boundary-served';

const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** Request headers a lone cloud model isn't sent: the connection's own, the token and the chat's id. */
const DROPPED_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'host',
  'content-length',
  'authorization',
  'cookie',
  ROUTER_SESSION_HEADER,
]);
/** Reply headers that describe one connection, or that this reply sets itself. */
const DROPPED_REPLY_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'set-cookie',
]);
const STICKY_LIMIT = 500;
/**
 * How long a request to a server with a limit may move no bytes, from when it is sent. A socket
 * lost without a close would otherwise keep its slot for good.
 */
const IDLE_CUT_MS = 600_000;
/** `detail` of an attempt the idle cut ended before the reply's head. */
const IDLE_CUT = 'idle-cut';
/** `detail` of an attempt that answered a started event stream with something else. */
const NOT_EVENT_STREAM = 'not-event-stream';

/** The parts of an upstream that come from its stored connection. */
export type UpstreamConnection = Pick<
  RouterUpstream,
  'baseUrl' | 'apiKey' | 'authScheme' | 'provider' | 'extraHeaders'
>;

/** Where one chain entry is served from. */
export interface RouterUpstream {
  /** OpenAI-compatible base URL as seen from the host, ending before `/chat/completions`. */
  baseUrl: string;
  apiKey?: string;
  /** How `apiKey` is sent; the connection's own scheme, so a fallback gets the header it was verified with. */
  authScheme?: 'bearer' | 'api-key';
  /** The connection's extra headers. */
  extraHeaders?: Record<string, string>;
  /** The connection's provider; Baseten gets `Api-Key` whatever its scheme says. */
  provider?: string;
  modelId: string;
  /**
   * The connection as it is stored now, or null once it was removed. Chats keep their chains, so
   * a key or address replaced since is read here, for each request.
   */
  current?: () => Promise<UpstreamConnection | null>;
  /** A member's shared model, reached through the Circles network instead of `baseUrl`. */
  peer?: PeerModelRef;
  /** What error text calls this entry; shared models' keys aren't for reading. */
  label?: string;
  /** A confidential pool (ADR 0047), reached through `poolFetch`; `modelId` is the canonical id. */
  pool?: { modelId: string; privateProject: boolean; projectFloor?: TrustLevel };
  /**
   * A server that answers only so many requests at once (ADR 0035). Requests to it wait at the
   * model gate under `server`, its origin. `requests` gives its limit, asked at each attempt.
   */
  limit?: { server: string; requests: () => Promise<number> };
}

/** Calls a shared model's `/v1/chat/completions` with a JSON body; resolves at the reply's head. */
export type PeerFetch = (peer: PeerModelRef, body: string, signal: AbortSignal) => Promise<Response>;

/**
 * Sends a request to a confidential pool, which picks the provider and swaps in its model id.
 * Resolves at the reply's head, or with the outcome when no provider answered.
 */
export type PoolFetch = (
  pool: NonNullable<RouterUpstream['pool']>,
  body: Record<string, unknown>,
  signal: AbortSignal,
  ctx: { sessionKey: string | null; requestTokens?: number }
) => Promise<PoolSendResult>;

export interface RouterChain {
  entries: InferenceChainEntryState[];
  /** By entry key. An entry without an upstream is skipped. */
  upstreams: Record<string, RouterUpstream>;
  /** The model name Hermes is configured with; `/v1/models` reports it. */
  modelId: string;
  /** The chain's smallest context, which Hermes is sized for (ADR 0033 §8). */
  contextLength?: number;
}

export interface RouterServed {
  sessionKey: string | null;
  entryKey: string;
  slot: InferenceChainEntryState['entry']['slot'];
  modelId: string;
  /** Who shares the model, when a shared model served. */
  peer?: InferenceChainEntryState['entry']['peer'];
  /** A later entry than the chain's first answered, now or earlier in the turn (ADR 0033 §3). */
  fellBack: boolean;
  /** Which provider a pool entry used, and why the session moved to it. Never a key. */
  pool?: { providerId: string; moved: PoolMoveReason | null };
  /** When the router received the request, so a turn can leave out requests sent before it began. */
  requestedAt: number;
  /** When the answer's head arrived. */
  at: number;
}

export interface ChainRouterOptions {
  token: string;
  /**
   * The chain for a request carrying `sessionKey` (null without one, and for `/v1/models`). Read
   * once when the request arrives; the request keeps that chain to its end.
   */
  getChain: (sessionKey: string | null) => RouterChain | null;
  /** How long to wait for an upstream's response headers before falling back. */
  headerTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Used instead of `fetchImpl` for entries with a `limit`, and for a cloud model alone in its chain. */
  localFetchImpl?: LocalFetch;
  /** Where entries with a `limit` wait; a gate of the router's own by default. */
  gate?: ModelGate;
  /** A request started waiting at the gate, or stopped: it got its slot or its client left. */
  onGateWait?: (event: { sessionKey: string | null; waiting: boolean }) => void;
  /** Shared-model entries go here; without it they are unreachable. */
  peerFetch?: PeerFetch;
  /** Confidential pool entries go here; without it they are unreachable. */
  poolFetch?: PoolFetch;
  onServed?: (served: RouterServed) => void;
  /** Metadata only: no prompt or reply text. */
  log?: (message: string, data?: Record<string, unknown>) => void;
  /** Diagnostics events (metadata only): each request's attempts, timings and reply size. */
  diag?: (event: string, data: Record<string, unknown>) => void;
}

export interface ChainRouter {
  port: number;
  close(): Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: { message, type: ROUTER_ERROR_TYPE } });
}


/** The chain can use one entry, a provider's own endpoint with no gate. */
function isLoneCloud(chain: RouterChain): boolean {
  const usable = chain.entries.flatMap((state): RouterUpstream[] => {
    const upstream = chain.upstreams[state.key];
    return state.stale || !upstream ? [] : [upstream];
  });
  return usable.length === 1 && !usable[0].limit && !usable[0].peer && !usable[0].pool;
}

/** The client's own headers under the connection's, as llm-proxy sends them without the router. */
function loneCloudHeaders(inbound: http.IncomingHttpHeaders, connection: UpstreamConnection): Record<string, string> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(inbound)) {
    if (value !== undefined && !DROPPED_REQUEST_HEADERS.has(name)) headers.set(name, String(value));
  }
  for (const [name, value] of Object.entries(llmRequestHeaders(connection))) headers.set(name, value);
  return Object.fromEntries(headers);
}

/** About four bytes a token; only used to skip entries far too small for the request. */
function estimateTokens(body: Buffer): number {
  return Math.ceil(body.length / 4);
}

function describeOutcome(record: ChainAttemptRecord, chain: RouterChain): string {
  const { outcome } = record;
  const name = chain.upstreams[record.key]?.label ?? record.key;
  if (outcome.kind === 'status') return `${name}: HTTP ${outcome.status}`;
  if (outcome.kind === 'header-timeout') return `${name}: no answer in time`;
  if (outcome.kind === 'unreachable' && outcome.detail === IDLE_CUT) return `${name}: no answer in time`;
  if (outcome.kind === 'unreachable' && outcome.detail === 'below-level') return `${name}: no provider at this project’s level`;
  return `${name}: unreachable`;
}

/** A granted slot at the model gate, and the timer that cuts its request when nothing moves. */
class GatedRequest {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  /** The timer ended the request. */
  idleCut = false;

  constructor(private readonly release: () => void) {}

  /** Ends the request upstream. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** The request was sent, or bytes arrived: starts the idle time again. */
  moved(): void {
    if (this.ended) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.idleCut = true;
      this.controller.abort();
    }, IDLE_CUT_MS);
  }

  /** Frees the slot. A reply still running is stopped first, so the next request doesn't overlap it. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.controller.abort();
    this.release();
  }
}

/** What `completions` leaves for its caller to settle, however it ends. */
interface RequestState {
  held: HeldReply;
  /** Frees what the latest attempt holds: its place in the entry's count and its gate slot. */
  endAttempt: () => void;
  /** The reply is being piped, and calls `endAttempt` when it ends. */
  piping: boolean;
}

/** Sessions remember the entry that served them, oldest dropped first. */
class StickyEntries {
  private readonly map = new Map<string, string>();

  get(session: string | null): string | null {
    return session ? (this.map.get(session) ?? null) : null;
  }

  set(session: string | null, entryKey: string): void {
    if (!session) return;
    this.map.delete(session);
    this.map.set(session, entryKey);
    if (this.map.size > STICKY_LIMIT) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }
}

export async function startChainRouter(options: ChainRouterOptions): Promise<ChainRouter> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const localFetchImpl = options.localFetchImpl ?? localFetch;
  const gate = options.gate ?? createModelGate();
  const headerTimeoutMs = options.headerTimeoutMs ?? 30_000;
  const sticky = new StickyEntries();
  let port = 0;
  let nextRequest = 0;
  /** Requests at each entry now, by entry key, from the attempt until its reply ends. */
  const inFlight = new Map<string, number>();
  const holdEntry = (key: string): (() => void) => {
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (inFlight.get(key) ?? 1) - 1;
      if (left > 0) inFlight.set(key, left);
      else inFlight.delete(key);
    };
  };

  const noteGateWait = (sessionKey: string | null, waiting: boolean): void => {
    try {
      options.onGateWait?.({ sessionKey, waiting });
    } catch {
      // The listener only reports; the request goes on.
    }
  };

  async function completions(req: http.IncomingMessage, res: http.ServerResponse, request: RequestState): Promise<void> {
    // Before the body is read, so a long prompt doesn't lose its place in the gate's line.
    const arrivedAt = Date.now();
    const { held } = request;
    const sessionHeader = req.headers[ROUTER_SESSION_HEADER];
    const sessionKey = typeof sessionHeader === 'string' && sessionHeader ? sessionHeader : null;
    const chain = options.getChain(sessionKey);
    if (!chain) {
      options.log?.('inference router request', { session: sessionKey, tools: null, tried: [], ok: false });
      sendError(res, 503, `${APP_NAME} has no inference chain to serve.`);
      return;
    }
    const raw = await readLimitedBody(req, MAX_BODY_BYTES);
    if (!raw) {
      sendError(res, 413, 'Request body is too large.');
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
      sendError(res, 400, 'Request body is not JSON.');
      return;
    }
    const receivedAt = Date.now();
    const inFlightAtStart = Object.fromEntries(
      [...inFlight].map(([key, count]) => [shortChainKey(key), count])
    );
    const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: unknown }>) : [];
    // An estimate decides which entry to skip; with one entry the server decides.
    const loneCloud = isLoneCloud(chain);
    const requestTokens = chain.entries.length > 1 && !loneCloud ? estimateTokens(raw) : undefined;
    const plan = planChainAttempts({
      entries: chain.entries.filter((state) => chain.upstreams[state.key]),
      stickyKey: sticky.get(sessionKey),
      newTurn: opensNewTurn(messages),
      requestTokens,
    });

    const client = new AbortController();
    res.on('close', () => client.abort());
    // Set by each attempt; read after the chain run, so not narrowed here.
    let answer = null as Response | null;
    let servedPool = null as RouterServed['pool'] | null;
    let gated = null as GatedRequest | null;
    let gateWaitMs = 0;

    /** Waits for a slot at the entry's server. Null when the client left first. */
    const waitForSlot = async (limit: NonNullable<RouterUpstream['limit']>): Promise<GatedRequest | null> => {
      let requests = 1;
      try {
        requests = await limit.requests();
      } catch {
        // An unknown limit is taken as one at a time.
      }
      let waited = false;
      try {
        const slot = await gate.acquire({
          server: limit.server,
          limit: requests,
          sessionKey,
          signal: client.signal,
          arrivedAt,
          onWait: () => {
            waited = true;
            if (body.stream === true) held.keepAlive(chain.modelId);
            noteGateWait(sessionKey, true);
          },
        });
        gateWaitMs += slot.waitedMs;
        return slot.kind === 'granted' ? new GatedRequest(slot.release) : null;
      } finally {
        held.stop();
        if (waited) noteGateWait(sessionKey, false);
      }
    };

    const timings: Array<{ key: string; ms: number; outcome: string; status?: number; how?: string }> = [];
    const timed = async (state: InferenceChainEntryState): Promise<ChainAttemptOutcome> => {
      const started = Date.now();
      const outcome = await attempt(state);
      timings.push({
        key: shortChainKey(state.key),
        ms: Date.now() - started,
        outcome: outcome.kind,
        ...(outcome.kind === 'status' ? { status: outcome.status } : {}),
        ...('detail' in outcome && (outcome.detail === IDLE_CUT || outcome.detail === NOT_EVENT_STREAM)
          ? { how: outcome.detail }
          : {}),
      });
      return outcome;
    };
    const attempt = async (state: InferenceChainEntryState): Promise<ChainAttemptOutcome> => {
      const upstream = chain.upstreams[state.key];
      // The previous entry's refusal isn't read; free its socket.
      void answer?.body?.cancel().catch((): undefined => undefined);
      answer = null;
      servedPool = null;
      // Its slot too, before this entry asks for one: both can be on the same server.
      request.endAttempt();
      gated = null;
      const rewritten = (): string => JSON.stringify({ ...body, model: upstream.modelId });
      if (upstream.limit) {
        gated = await waitForSlot(upstream.limit);
        if (!gated) return { kind: 'failed-mid-stream', detail: 'client closed' };
      }
      const slot = gated;
      const release = holdEntry(state.key);
      request.endAttempt = () => {
        release();
        slot?.end();
      };
      const headerTimeout = new AbortController();
      // The last entry has nowhere to fall back to, so it may take as long as Hermes will wait:
      // a member's server can queue, or load a model, before its first byte.
      const timer = state.key === plan.at(-1)?.key ? undefined : setTimeout(() => headerTimeout.abort(new DOMException('No first byte in time', 'TimeoutError')), headerTimeoutMs);
      // The client hanging up also stops a reply that is already streaming.
      const signal = AbortSignal.any([client.signal, headerTimeout.signal, ...(slot ? [slot.signal] : [])]);
      try {
        slot?.moved();
        let response: Response;
        if (upstream.pool) {
          if (!options.poolFetch) {
            release();
            return { kind: 'unreachable' };
          }
          const sent = await options.poolFetch(upstream.pool, body, signal, { sessionKey, requestTokens });
          if (sent.ok === false) {
            release();
            if (client.signal.aborted) return { kind: 'failed-mid-stream', detail: 'client closed' };
            // The sender reads the TimeoutError reason; the router decides the outcome either way.
            if (headerTimeout.signal.aborted) return { kind: 'header-timeout' };
            return sent.outcome;
          }
          servedPool = { providerId: sent.providerId, moved: sent.moved };
          response = sent.response;
        } else if (upstream.peer) {
          if (!options.peerFetch) {
            release();
            return { kind: 'unreachable' };
          }
          response = await options.peerFetch(upstream.peer, rewritten(), signal);
        } else {
          const connection = upstream.current ? await upstream.current() : upstream;
          if (!connection) {
            release();
            return { kind: 'unreachable' };
          }
          const url = endpointPath(connection.baseUrl, 'chat/completions');
          if (loneCloud) {
            // Nothing falls back from here, so llm-proxy's time limits are the only ones.
            response = await localFetchImpl(url, {
              method: 'POST',
              headers: loneCloudHeaders(req.headers, connection),
              body: body.model === upstream.modelId ? raw : rewritten(),
              signal,
            });
          } else {
            const init = { method: 'POST', headers: llmRequestHeaders(connection), body: rewritten(), signal };
            response = await (slot ? localFetchImpl(url, init) : fetchImpl(url, init));
          }
        }
        if (response.ok && held.started && !isEventStream(response)) {
          // The client has its event-stream headers, so this can't be passed on.
          void response.body?.cancel().catch((): undefined => undefined);
          return { kind: 'failed-mid-stream', detail: NOT_EVENT_STREAM };
        }
        answer = response;
        if (response.ok) return { kind: 'served' };
        release();
        return { kind: 'status', status: response.status };
      } catch {
        release();
        // Nobody is waiting for an answer any more, so trying the next entry would be wasted.
        if (client.signal.aborted) return { kind: 'failed-mid-stream', detail: 'client closed' };
        if (slot?.idleCut) return { kind: 'unreachable', detail: IDLE_CUT };
        if (headerTimeout.signal.aborted) return { kind: 'header-timeout' };
        return { kind: 'unreachable' };
      } finally {
        clearTimeout(timer);
      }
    };

    const result = await runChainAttempts(plan, timed);
    if (result.ok) {
      sticky.set(sessionKey, result.served.key);
      options.onServed?.({
        sessionKey,
        entryKey: result.served.key,
        slot: result.served.entry.slot,
        modelId: chain.upstreams[result.served.key].modelId,
        ...(result.served.entry.peer ? { peer: result.served.entry.peer } : {}),
        fellBack: result.served.key !== chain.entries[0]?.key,
        ...(servedPool ? { pool: servedPool } : {}),
        requestedAt: receivedAt,
        at: Date.now(),
      });
    }
    const toolCount = Array.isArray(body.tools) ? body.tools.length : null;
    // The session and tool count tell a chat's turn from the title request Hermes sends after it.
    options.log?.('inference router request', {
      session: sessionKey,
      tools: toolCount,
      tried: result.tried.map((t) => ({ key: t.key, outcome: t.outcome.kind })),
      ok: result.ok,
    });
    const requestId = `${receivedAt.toString(36)}-${(nextRequest++).toString(36)}`;
    options.diag?.('router.request', {
      req: requestId,
      session: sessionKey ? sessionKey.slice(0, 8) : null,
      newTurn: opensNewTurn(messages),
      messages: messages.length,
      inFlight: inFlightAtStart,
      estTokens: estimateTokens(raw),
      stream: body.stream === true,
      tools: toolCount,
      chain: chain.entries.map((state) => ({
        key: shortChainKey(state.key),
        stale: state.stale,
        usable: Boolean(chain.upstreams[state.key]),
      })),
      sticky: sticky.get(sessionKey) ? shortChainKey(sticky.get(sessionKey)!) : null,
      gateWaitMs,
      attempts: timings,
      served: result.ok ? shortChainKey(result.served.key) : null,
      fellBack: result.ok ? result.served.key !== chain.entries[0]?.key : null,
      ms: Date.now() - receivedAt,
    });

    /** Sends an error of the router's: as a response, or in the stream once the 200 is out. */
    const refuse = (status: number, error: Omit<ReplyError, 'code'> & { code?: string }): void => {
      if (held.started) held.fail({ code: status, ...error });
      else sendJson(res, status, { error });
    };
    const last = result.tried.at(-1);
    // A refusal that doesn't allow fallback (400, 401…) is the upstream's answer; pass it on. So is
    // any refusal from a lone model: Hermes reads its words, such as a prompt too long.
    const loneLocal = plan.length === 1 && Boolean(chain.upstreams[plan[0].key].limit);
    const refusedStatus = !result.ok && last?.outcome.kind === 'status' && (loneLocal || loneCloud || !shouldFallBack(last.outcome))
      ? last.outcome.status
      : null;
    const response: Response | null = result.ok ? answer : refusedStatus !== null ? answer : null;
    if (!response && refusedStatus !== null) {
      // A pool's request error has no upstream reply to pass on, only its status. The provider's
      // text isn't passed on; a context overflow gets fixed words and OpenAI's code, which Hermes
      // reads as "compress and retry" rather than a failed turn.
      if (last?.outcome.kind === 'status' && last.outcome.contextOverflow === true) {
        refuse(refusedStatus, {
          message: 'The confidential provider refused the request: it is longer than the model’s maximum context length.',
          type: 'invalid_request_error',
          code: 'context_length_exceeded',
        });
        return;
      }
      if (last?.outcome.kind === 'status' && last.outcome.refusedHere === true) {
        refuse(refusedStatus, {
          message: `${APP_NAME} couldn’t send this request: it holds something ${APP_NAME} doesn’t send to confidential providers. Nothing was sent.`,
          type: ROUTER_ERROR_TYPE,
        });
        return;
      }
      refuse(refusedStatus, {
        message: `The confidential provider refused the request (HTTP ${refusedStatus}).`,
        type: ROUTER_ERROR_TYPE,
      });
      return;
    }
    if (last?.outcome.kind === 'failed-mid-stream' && last.outcome.detail === NOT_EVENT_STREAM) {
      refuse(502, { message: 'The model server answered a streaming request without a stream.', type: ROUTER_ERROR_TYPE });
      return;
    }
    if (!response) {
      const detail = result.tried.length
        ? result.tried.map((record) => describeOutcome(record, chain)).join('; ')
        : 'no usable entry';
      // llm-proxy says 502 when it can't reach a provider itself.
      const status = loneCloud && result.tried.length ? 502 : 503;
      refuse(status, { message: `No model in the inference chain answered (${detail}).`, type: ROUTER_ERROR_TYPE });
      return;
    }
    if (held.started && !result.ok) {
      const { status } = response;
      const fallback = { message: `The model server refused the request (HTTP ${status}).`, type: ROUTER_ERROR_TYPE, code: status };
      held.fail(await readRefusal(response, fallback, () => gated?.moved()));
      return;
    }
    const headers: Record<string, string> = {};
    // Hermes times its retries by the provider's Retry-After and rate limit headers.
    if (loneCloud) {
      response.headers.forEach((value, name) => {
        if (!DROPPED_REPLY_HEADERS.has(name)) headers[name] = value;
      });
    }
    headers['content-type'] = response.headers.get('content-type') ?? 'application/json';
    if (result.ok) headers[ROUTER_SERVED_HEADER] = result.served.key;
    if (!held.started) res.writeHead(response.status, headers);
    if (!response.body) {
      res.end();
      return;
    }
    // A failure once bytes have gone out ends the reply; it is never retried elsewhere (§6).
    let replyBytes = 0;
    let firstByteMs: number | null = null;
    const streamStarted = Date.now();
    const finish = (how: string): void => {
      try {
        options.diag?.('router.reply', {
          req: requestId,
          served: result.ok ? shortChainKey(result.served.key) : null,
          status: response.status,
          how,
          bytes: replyBytes,
          firstByteMs,
          ms: Date.now() - streamStarted,
        });
      } catch {
        // This runs in a stream's event handler, where a throw would be uncaught.
      }
    };
    let finished = false;
    const finishOnce = (how: string): void => {
      if (finished) return;
      finished = true;
      request.endAttempt();
      finish(how);
    };
    if (res.destroyed) {
      // The client left before the reply could start: nothing will read the body, so cancel it.
      void response.body.cancel().catch((): void => undefined);
      finishOnce('client-closed');
      return;
    }
    const readable = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
    // Aborting the fetch isn't enough when the server has finished and the client stopped reading.
    gated?.signal.addEventListener('abort', () => {
      if (gated?.idleCut) readable.destroy(new Error('No bytes in time'));
    });
    readable
      .on('data', (chunk: Buffer) => {
        gated?.moved();
        firstByteMs ??= Date.now() - streamStarted;
        replyBytes += chunk.length;
      })
      .on('end', () => finishOnce('end'))
      .on('error', () => {
        finishOnce(gated?.idleCut ? IDLE_CUT : 'upstream-error');
        res.destroy();
      })
      .pipe(res);
    res.on('close', () => {
      // `pipe` only unpipes when the client leaves; destroying cancels the upstream body, which
      // frees its socket and ends a metered pool reply.
      if (!res.writableFinished) readable.destroy();
      finishOnce(res.writableFinished ? 'end' : 'client-closed');
    });
    request.piping = true;
  }

  function models(res: http.ServerResponse): void {
    const chain = options.getChain(null);
    sendJson(res, 200, {
      object: 'list',
      data: chain
        ? [
            {
              id: chain.modelId,
              object: 'model',
              owned_by: 'boundary',
              ...(chain.contextLength ? { context_length: chain.contextLength } : {}),
            },
          ]
        : [],
    });
  }

  const server = http.createServer((req, res) => {
    const failure = checkBridgeRequest(req.headers, { port, token: options.token });
    if (failure) {
      sendError(res, failure.status, failure.reason);
      return;
    }
    const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
    if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
      models(res);
      return;
    }
    if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
      const request: RequestState = { held: new HeldReply(res), endAttempt: () => undefined, piping: false };
      completions(req, res, request)
        .catch(() => {
          const message = 'The inference router failed.';
          if (!res.headersSent) sendError(res, 500, message);
          else if (request.held.started) request.held.fail({ message, type: ROUTER_ERROR_TYPE, code: 500 });
          else res.destroy();
        })
        .finally(() => {
          if (!request.piping) request.endAttempt();
        });
      return;
    }
    sendError(res, 404, 'Not found.');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
