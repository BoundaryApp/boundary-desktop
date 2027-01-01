import { randomBytes } from 'node:crypto';
import { persistDebugLog } from '../../persistDebugLog';
import { hasStackCapability } from '../stackHost/capabilities';
import { diag, fetchSharedModel } from '@boundary/circles/main';
import type { PoolMoveReason } from '../../../shared/types/confidential';
import type { PoolSender } from './confidential/poolSender';
import { startChainRouter, type ChainRouter, type RouterChain, type RouterServed } from './router/chainRouter';
import { ONCE_SESSION_PREFIX, ROUTER_SESSION_HEADER_NAME } from './router/routerWire';

/**
 * The one inference router Boundary runs while it is open (ADR 0033 §5). It starts the first
 * time a routed chain is applied, or a one-off call needs it, and stops when Boundary quits. Its token
 * lives in memory and reaches llm-proxy as the upstream key, pushed like any other (ADR 0026).
 */

/** Hermes's `providers.<name>` entry that asks it to send the session header to llm-proxy. */
export const HERMES_ROUTER_PROVIDER_KEY = 'providers.boundary-chain';
export const HERMES_ROUTER_SESSION_HEADER = ROUTER_SESSION_HEADER_NAME;

let router: ChainRouter | null = null;
let starting: Promise<ChainRouter> | null = null;
let token = '';
let chain: RouterChain | null = null;
/** Chains served only to requests carrying their session key, from `routeOnce`. */
const onceChains = new Map<string, RouterChain>();
/**
 * The chain of each chat's last send, by the session key its requests carry, oldest dropped first.
 * Kept after the turn, since Hermes sends title and memory requests with the chat's key then.
 */
const sessionChains = new Map<string, { chain: RouterChain; sessionId: string }>();
let chatGuard: RouterChatGuard | null = null;
/** The latest record for each session, oldest dropped first. */
const servedBySession = new Map<string, RouterServed>();
const SERVED_SESSION_LIMIT = 500;
/**
 * Per session, each request's pool move and who answered it, since they were last taken. A turn's
 * later requests stay on the provider the first one moved to and report no move, so the turn's
 * move is read from all of them. A room wake runs several agents in one turn, and each request can
 * land on another provider. Hermes also sends title and memory-review requests with the chat's
 * session key after a turn, which the next turn leaves out by their request time.
 */
interface PendingRequests {
  /** Each provider or entry that answered, with its latest request time. */
  providers: Map<string, number>;
  /** The newest moves in the order they were answered; older ones can't be a turn's last. */
  moves: Array<{ requestedAt: number; moved: PoolMoveReason }>;
}
const pendingRequests = new Map<string, PendingRequests>();
const PENDING_MOVES_LIMIT = 20;
let poolSender: PoolSender | null = null;
/** The router port llm-proxy was last pointed at by this run. */
let pushedPort: number | null = null;

/** What the router asks about chats, which this service knows only by session key. */
export interface RouterChatGuard {
  /** Whether a turn whose requests carry `sessionKey` is running. */
  running(sessionKey: string): boolean;
  /**
   * `chain` without what a private chat's request can't use. Asked for each request, because a
   * project can turn private while a chain is in use. `sessionId` is the chat the chain was
   * registered for, or null for the default chain.
   */
  cut(chain: RouterChain, sessionKey: string | null, sessionId: string | null): RouterChain;
}

export function setRouterChatGuard(guard: RouterChatGuard | null): void {
  chatGuard = guard;
}

/** The chain for one request: a one-off call's own, else its chat's, else the default. */
function chainForRequest(sessionKey: string | null): RouterChain | null {
  const once = sessionKey ? onceChains.get(sessionKey) : undefined;
  if (once) return once;
  const session = sessionKey ? sessionChains.get(sessionKey) : undefined;
  const serving = session?.chain ?? chain;
  if (!serving || !chatGuard) return serving;
  return chatGuard.cut(serving, sessionKey, session?.sessionId ?? null);
}

type GateWaitListener = NonNullable<Parameters<typeof startChainRouter>[0]['onGateWait']>;
let gateListener: GateWaitListener | null = null;

/** Told each time a request starts or stops waiting at the model gate. */
export function setInferenceRouterGateListener(listener: GateWaitListener): void {
  gateListener = listener;
}

export interface InferenceRouterEndpoint {
  port: number;
  token: string;
}

/**
 * The router for the stack's containers to call, or null when they can't reach this machine
 * (a host without `hostCallbacks`); llm-proxy then goes to the chain's first model directly.
 */
export async function ensureInferenceRouterForStack(): Promise<InferenceRouterEndpoint | null> {
  if (!hasStackCapability('hostCallbacks')) return null;
  return ensureInferenceRouter();
}

export async function ensureInferenceRouter(): Promise<InferenceRouterEndpoint> {
  if (router) return { port: router.port, token };
  if (!starting) {
    token = randomBytes(32).toString('base64url');
    starting = startChainRouter({
      token,
      getChain: chainForRequest,
      peerFetch: (peer, body, signal) =>
        fetchSharedModel(peer, { method: 'POST', path: '/v1/chat/completions', body }, signal),
      poolFetch: (pool, body, signal, ctx) => {
        if (!poolSender) return Promise.resolve({ ok: false, outcome: { kind: 'unreachable' } });
        return poolSender.send(pool.modelId, body, signal, {
          sessionKey: ctx.sessionKey,
          privateProject: pool.privateProject,
          ...(pool.projectFloor ? { projectFloor: pool.projectFloor } : {}),
          ...(ctx.requestTokens === undefined ? {} : { requestTokens: ctx.requestTokens }),
          tools: Array.isArray(body.tools) && body.tools.length > 0,
        });
      },
      onServed: noteServed,
      onGateWait: (event) => gateListener?.(event),
      log: (message, data) => persistDebugLog('inference-router', message, data),
      diag: (event, data) => diag(event, data),
    }).finally(() => {
      starting = null;
    });
  }
  router = await starting;
  return { port: router.port, token };
}

/** Sets `key` as the newest entry of `map`, dropping the oldest past the session limit. */
function setNewest<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > SERVED_SESSION_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function noteServed(served: RouterServed): void {
  // A once request its caller already released (timed out or cancelled) records nothing.
  if (served.sessionKey?.startsWith(ONCE_SESSION_PREFIX) && !onceChains.has(served.sessionKey)) return;
  if (!served.sessionKey) return;
  // Who answered each request: a pool's provider, or the entry for anything else, so a turn split
  // between a pool and another entry counts as mixed too.
  const pending = pendingRequests.get(served.sessionKey) ?? { providers: new Map<string, number>(), moves: [] };
  const provider = served.pool ? served.pool.providerId : `entry:${served.entryKey}`;
  pending.providers.set(provider, Math.max(pending.providers.get(provider) ?? 0, served.requestedAt));
  if (served.pool?.moved) {
    pending.moves.push({ requestedAt: served.requestedAt, moved: served.pool.moved });
    if (pending.moves.length > PENDING_MOVES_LIMIT) pending.moves.shift();
  }
  setNewest(pendingRequests, served.sessionKey, pending);
  // A request sent earlier whose answer came later (the last turn's title) isn't the latest.
  const kept = servedBySession.get(served.sessionKey);
  if (kept && kept.requestedAt > served.requestedAt) return;
  setNewest(servedBySession, served.sessionKey, served);
}

/** What the session's pool requests did since this was last called, for one turn. */
export interface RouterPoolTurn {
  /** The last pool move, or null. */
  moved: PoolMoveReason | null;
  /** More than one provider answered: two pool providers, or a pool and another entry. */
  mixedProviders: boolean;
}

/**
 * What the session's requests sent at or after `since` (the turn's start) did. Taking them clears every request kept for the session, earlier ones included.
 */
export function takeInferenceRouterPoolTurn(sessionKey: string, since: number): RouterPoolTurn {
  const pending = pendingRequests.get(sessionKey);
  pendingRequests.delete(sessionKey);
  if (!pending) return { moved: null, mixedProviders: false };
  const moved = pending.moves.filter((move) => move.requestedAt >= since).at(-1)?.moved ?? null;
  const providers = [...pending.providers.values()].filter((latest) => latest >= since);
  return { moved, mixedProviders: providers.length > 1 };
}

/** Where confidential pool entries are sent; without one they are unreachable. */
export function setInferenceRouterPoolSender(sender: PoolSender | null): void {
  poolSender = sender;
}

/**
 * The default chain: what the router serves to requests without a chain of their own. Changing it
 * needs no restart (ADR 0033 §9).
 */
export function setInferenceRouterChain(next: RouterChain | null): void {
  chain = next;
}

/**
 * Serves `next` to requests carrying `sessionKey` until the chat's next send replaces it.
 * `sessionId` is the stored id of the chat that sent: a branch and its parent share a key.
 */
export function setSessionRouterChain(sessionKey: string, next: RouterChain, sessionId: string = sessionKey): void {
  sessionChains.delete(sessionKey);
  sessionChains.set(sessionKey, { chain: next, sessionId });
  if (sessionChains.size <= SERVED_SESSION_LIMIT) return;
  for (const key of sessionChains.keys()) {
    // A running turn's next request needs its chain, so the oldest idle one goes instead.
    if (key === sessionKey || chatGuard?.running(key)) continue;
    sessionChains.delete(key);
    return;
  }
}

/**
 * A chat's session was replaced, so its requests carry another key: moves its chain there. Leaves
 * a chain that another chat with the old key registered.
 */
export function moveSessionRouterChain(
  from: { key: string; sessionId: string },
  to: { key: string; sessionId: string }
): void {
  const entry = sessionChains.get(from.key);
  if (entry?.sessionId !== from.sessionId) return;
  sessionChains.delete(from.key);
  setSessionRouterChain(to.key, entry.chain, to.sessionId);
}

/** The chat now goes to its model without the router, so its last chain is no longer its own. */
export function clearSessionRouterChain(sessionKey: string): void {
  sessionChains.delete(sessionKey);
}

/** The chain registered for the key, or null when its requests get the default. */
export function sessionRouterChain(sessionKey: string): RouterChain | null {
  return sessionChains.get(sessionKey)?.chain ?? null;
}

/** Every chain a chat's or an unknown caller's request can still be served from. */
export function activeRouterChains(): RouterChain[] {
  return [...(chain ? [chain] : []), ...[...sessionChains.values()].map((session) => session.chain)];
}

/** Both chains send a request to the same models, in the same order. Each send plans a new object. */
export function sameRouterChain(a: RouterChain, b: RouterChain): boolean {
  const served = ({ entries, upstreams }: RouterChain): string =>
    JSON.stringify(entries.filter(({ key }) => upstreams[key]).map(({ key }) => [key, upstreams[key]]));
  return a === b || served(a) === served(b);
}

/**
 * Serves `onceChain` to requests carrying `sessionKey` until the returned release is called, for a
 * request that isn't a chat turn. Releasing also forgets what the router recorded for the key.
 */
export function routeOnce(sessionKey: string, onceChain: RouterChain): () => void {
  onceChains.set(sessionKey, onceChain);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (onceChains.get(sessionKey) === onceChain) onceChains.delete(sessionKey);
    servedBySession.delete(sessionKey);
    pendingRequests.delete(sessionKey);
  };
}

/** The default chain. */
export function inferenceRouterChain(): RouterChain | null {
  return chain;
}

export function noteInferenceRouterPushed(port: number): void {
  pushedPort = port;
}

/** llm-proxy points at the router running now, so a chain change needs no apply. */
export function inferenceRouterPushed(): boolean {
  return router !== null && pushedPort === router.port;
}

/** The entry that served the session's most recent answer, for the chat's provenance line. */
export function latestInferenceRouterServed(sessionKey: string): RouterServed | null {
  return servedBySession.get(sessionKey) ?? null;
}

/** llm-proxy's upstream URL for the router, as a container reaches the host. */
export function inferenceRouterProxyUrl(port: number): string {
  return `http://host.docker.internal:${port}/v1`;
}

export async function stopInferenceRouter(): Promise<void> {
  const running = router;
  router = null;
  chain = null;
  onceChains.clear();
  sessionChains.clear();
  servedBySession.clear();
  pendingRequests.clear();
  pushedPort = null;
  await running?.close();
}
