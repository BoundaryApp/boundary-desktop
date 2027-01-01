import { appFirstModel } from '../../../shared/appFirstEntry';
import { shortChainKey } from '../../../shared/inferenceChainKey';
import { sharedModelLabel } from '../../../shared/inferenceDisplay';
import type { LevelCapReason, PoolSettings, TrustLevel } from '../../../shared/types/confidential';
import type { PoolStop } from '../../../shared/types/confidentialState';
import {
  isConfidentialEntry,
  type InferenceChainEntry,
  type InferenceChainEntryState,
  type InferenceChainSlot,
  type InferenceStack,
} from '../../../shared/types/inferenceChain';
import type { InferenceSlotId } from '../../../shared/types/onboarding';
import { lookupModelContextLength } from '../assistant/hermesProfileLimits';
import { upstreamIsLocal } from '../assistant/hermesStreamTimeout';
import { resolveRepliesAtOnce, serverOrigin } from '../assistant/hermes/workloadLimits';
import { diag, ensureCirclesStarted, sharedModelFacts } from '@boundary/circles/main';
import { getSlotLlmConnection, type LlmConnection } from '../onboarding/OpenAiOnboardingStore';
import { isCloudSlot, isLoneCloud, isLoneLocal, type LoneRouting } from './localGate';
import { getAppDefaultModel, getAppDefaultSlot, getAppFallbacks, getAppSharedModel } from './appInferenceChoice';
import {
  applyPrivacyLock,
  chainContextLength,
  describeInferenceChain,
} from './chain/resolveChain';
import type { ConfidentialService, PoolStatus } from './confidential/confidentialService';
import type { RouterChain, RouterUpstream, UpstreamConnection } from './router/chainRouter';
import { hostNoun } from '../../../shared/hostRunLabel';

/**
 * Stands in for a shared model's address when sizing Hermes's stale-stream timeout. The model
 * runs on a member's own machine and may queue, so Hermes should wait as long as for a local
 * server; `upstreamIsLocal` reads this dotless host as local.
 */
const PEER_UPSTREAM_URL = 'http://circle-peer';
/** A shared model has no key of its own; the router reaches it over the Circles network. */
const PEER_UPSTREAM_KEY = 'circle-peer';
/**
 * Stands in for a confidential pool's address. Its providers are cloud services, so the host is
 * dotted and reads as remote when Hermes's timeout is sized; the router picks the real endpoint.
 */
const POOL_UPSTREAM_URL = 'https://confidential-pool.invalid';
/** A pool's keys stay in the confidential store; Hermes and llm-proxy get this placeholder. */
const POOL_UPSTREAM_KEY = 'confidential-pool';

/** What planning reads from the confidential pool service (ADR 0047 §8). */
type ChainPoolSource = Pick<ConfidentialService, 'poolStatus' | 'poolSettings'> &
  Partial<Pick<ConfidentialService, 'privateStop' | 'providerLabel' | 'poolBlocker'>>;

let poolSource: ChainPoolSource | null = null;

/** Set at start-up when the pool is on. Without one, every pool entry is stale `pool-no-provider`. */
export function setInferenceChainConfidential(source: ChainPoolSource | null): void {
  poolSource = source;
}

/** True when pools are on: start-up set a pool source. */
export function chainPoolsEnabled(): boolean {
  return poolSource !== null;
}

/** A confidential provider's catalog name and level, or null when pools are off or the list lacks it. */
export function poolProviderLabel(
  providerId: string
): { name: string; level: TrustLevel; levelCapReason?: LevelCapReason | null } | null {
  return poolSource?.providerLabel?.(providerId) ?? null;
}

/** Pool settings as planning reads them, or null when pools are off. */
export function chainPoolSettings(): PoolSettings | null {
  return poolSource?.poolSettings() ?? null;
}

const NO_POOL: PoolStatus = { serves: false, servesPrivate: false, contextLength: null };

type SharedModelFacts = ReturnType<typeof sharedModelFacts>;

/** Where the chain starts: the slot and model the resolver picked (ADR 0017 §3). */
export interface ChainPrimary {
  slot: InferenceChainSlot;
  modelId: string;
  /** Set when `slot` is `peer`. */
  peer?: InferenceChainEntry['peer'];
}

export type ChainPlan =
  /**
   * One usable entry: llm-proxy talks to it directly, as before chains (ADR 0016 §4). Not for a
   * local model planned with `gateLocal`, or a cloud model planned with `routeCloud`.
   */
  | { kind: 'direct' }
  /**
   * More than one entry, a shared model or pool, or one model alone that the plan's `LoneRouting`
   * sends through the router: llm-proxy talks to the router, which walks `chain`. `offline` says why a send can't
   * reach anyone now, when only offline members are left.
   */
  | { kind: 'routed'; chain: RouterChain; slowestUrl: string; offline?: string }
  /**
   * A privacy-locked project whose chain has no private entry (ADR 0033 §4), or a chain that
   * starts with a shared model and has nothing that can serve (ADR 0036).
   */
  | {
      kind: 'refused';
      error: string;
      privacy?: true;
      /** A privacy refusal whose chain lists a pool no added provider qualifies for (spec decision 10). */
      poolStop?: PoolStop;
    };

/** What Hermes and llm-proxy are told about a chain that starts with a shared model. */
export function sharedModelConnection(modelId: string): LlmConnection {
  return { endpointUrl: PEER_UPSTREAM_URL, apiKey: PEER_UPSTREAM_KEY, modelId, authScheme: 'bearer' };
}

/** What Hermes and llm-proxy are told about a chain that starts with a confidential pool. */
export function poolConnection(modelId: string): LlmConnection {
  return { endpointUrl: POOL_UPSTREAM_URL, apiKey: POOL_UPSTREAM_KEY, modelId, authScheme: 'bearer' };
}

/** How chat text names a confidential pool. */
function poolEntryLabel(modelId: string): string {
  return `Confidential ${modelId}`;
}

/**
 * Why a pool nobody serves can't, by the model's name: when added providers are held out only by
 * a failed tool test, it names them and where to run the test again (ADR 0047 §6).
 */
async function poolCantServe(modelId: string): Promise<string> {
  const blocker = modelId ? await poolSource?.poolBlocker?.(modelId).catch((): null => null) : null;
  const name = blocker?.modelName ?? (modelId || 'that model');
  const failed = blocker?.toolsFailed ?? [];
  if (!failed.length) return `No added provider serves ${name} now.`;
  const who =
    failed.length === 1
      ? `${failed[0]} failed its tool test, so it can’t run agent chats. Test it again on Connections.`
      : `${failed.join(' and ')} failed their tool tests, so they can’t run agent chats. Test them again on Connections.`;
  return `No added provider serves ${name} now. ${who}`;
}

/** Why a chain's first entry, a pool, can't serve, in words for the chat (ADR 0047 §8). */
async function poolEntryRefusal(state: InferenceChainEntryState): Promise<string> {
  const cantServe = await poolCantServe(state.entry.modelId?.trim() ?? '');
  return `${cantServe} Your message wasn’t sent. You can pick another model in Inference.`;
}

/** How chat text names a shared model. */
export function sharedEntryLabel(entry: InferenceChainEntry, facts: SharedModelFacts = sharedModelFacts()): string {
  const modelId = entry.modelId?.trim() ?? '';
  return sharedModelLabel(entry.peer ? facts.providerName(entry.peer) : 'A member', modelId);
}

/** Why a chain's first entry, a shared model, can't serve, in words for the chat (ADR 0036). */
function sharedEntryRefusal(state: InferenceChainEntryState, facts: SharedModelFacts): string {
  const label = sharedEntryLabel(state.entry, facts);
  const name = state.entry.peer ? facts.providerName(state.entry.peer) : 'That member';
  const pickAnother = 'Your message wasn’t sent. You can pick another model in Inference.';
  if (!facts.running) return `Circles aren’t connected, so ${label} can’t answer. ${pickAnother}`;
  if (state.stale === 'left-circle') {
    return `You’re no longer in the Circle that shares ${state.entry.modelId}. ${pickAnother}`;
  }
  if (state.stale === 'provider-untrusted') {
    return `${label} needs your trust before it can run your agent. Turn on Trusted for ${name} in Inference. ${pickAnother}`;
  }
  if (state.stale === 'model-not-offered') return `${name} no longer shares ${state.entry.modelId}. ${pickAnother}`;
  return `${name} isn’t sharing ${state.entry.modelId} right now. ${pickAnother}`;
}

/** Why this shared model or pool can't become the app default now, or null when it can (ADR 0036, ADR 0047 §8). */
export async function sharedModelCantServe(entry: InferenceChainEntry): Promise<string | null> {
  if (isConfidentialEntry(entry)) {
    const { statuses } = await poolStatuses([entry], undefined);
    const modelId = entry.modelId?.trim() ?? '';
    return statuses.get(modelId)?.serves ? null : poolCantServe(modelId);
  }
  await ensureCirclesStarted().catch((): undefined => undefined);
  const facts = sharedModelFacts();
  if (entry.peer?.providerId === facts.identity) {
    return `Your own shared model is already on ${hostNoun(process.platform === 'darwin')}.`;
  }
  const [state] = describeInferenceChain([entry], { ...facts, slotConfigured: () => false });
  // An offline provider may be back by the next send, which says so if they aren't.
  return state.stale && state.stale !== 'provider-offline' ? sharedEntryRefusal(state, facts) : null;
}

/** How a private project's request reaches a pool: only providers at `projectFloor` or above serve it. */
interface PoolRequest {
  privateProject: boolean;
  projectFloor?: TrustLevel;
}

function connectionUpstream(connection: LlmConnection): UpstreamConnection {
  const { endpointUrl, apiKey, authScheme, provider, extraHeaders } = connection;
  return { baseUrl: endpointUrl, apiKey, authScheme, provider, extraHeaders };
}

function localLimit(connection: LlmConnection): NonNullable<RouterUpstream['limit']> {
  return {
    server: serverOrigin(connection.endpointUrl),
    // Settles without a bound of its own: each of its lookups has a timeout.
    requests: async () => (await resolveRepliesAtOnce(connection)).limit,
  };
}

function currentConnection(slot: InferenceSlotId): NonNullable<RouterUpstream['current']> {
  return async () => {
    const connection = await getSlotLlmConnection(slot);
    return connection && connectionUpstream(connection);
  };
}

/** Where the router reaches an entry, or null when it can't. */
function chainUpstream(
  connections: Map<InferenceSlotId, LlmConnection | null>,
  circles: SharedModelFacts,
  pool: PoolRequest = { privateProject: false }
): (entry: InferenceChainEntry) => (RouterUpstream & { url: string }) | null {
  return (entry) => {
    if (entry.slot === 'confidential') {
      const modelId = entry.modelId?.trim();
      if (!modelId) return null;
      return {
        baseUrl: '',
        url: POOL_UPSTREAM_URL,
        modelId,
        pool: {
          modelId,
          privateProject: pool.privateProject,
          ...(pool.privateProject && pool.projectFloor ? { projectFloor: pool.projectFloor } : {}),
        },
        label: poolEntryLabel(modelId),
      };
    }
    if (entry.slot === 'peer') {
      const modelId = entry.modelId?.trim();
      if (!entry.peer || !modelId) return null;
      return { baseUrl: '', url: PEER_UPSTREAM_URL, modelId, peer: entry.peer, label: sharedEntryLabel(entry, circles) };
    }
    const connection = connections.get(entry.slot);
    if (!connection) return null;
    const modelId = entry.modelId?.trim() || connection.modelId;
    return {
      ...connectionUpstream(connection),
      url: connection.endpointUrl,
      modelId,
      // A local server answers only so many requests at once, in any chain (ADR 0035).
      ...(isCloudSlot(entry.slot)
        ? { current: currentConnection(entry.slot) }
        : { limit: localLimit({ ...connection, modelId }) }),
    };
  };
}

/** A chain's entries as they stand now: slots read from the store, shared models from Circles. */
interface DescribedChain {
  primary: ChainPrimary;
  described: InferenceChainEntryState[];
  connections: Map<InferenceSlotId, LlmConnection | null>;
  circles: SharedModelFacts;
  /** The floor a private project's pool request was judged at; unset when no pool is listed. */
  projectFloor?: TrustLevel;
}

/**
 * Each listed pool's status now, judged for a private project at `projectFloor`, or at the
 * settings' private minimum when none is given. Errors read as a pool nobody serves.
 */
async function poolStatuses(
  entries: InferenceChainEntry[],
  projectFloor: TrustLevel | undefined
): Promise<{ statuses: Map<string, PoolStatus>; floor?: TrustLevel }> {
  const statuses = new Map<string, PoolStatus>();
  const models = [...new Set(entries.filter(isConfidentialEntry).map((entry) => entry.modelId?.trim() ?? ''))];
  if (!models.length) return { statuses };
  const settings = poolSource?.poolSettings() ?? null;
  const floor = projectFloor ?? settings?.privateFloor;
  for (const modelId of models) {
    const status =
      poolSource && settings && floor && modelId
        ? await poolSource.poolStatus(modelId, { projectFloor: floor }).catch((): PoolStatus => NO_POOL)
        : NO_POOL;
    statuses.set(modelId, status);
  }
  return { statuses, ...(floor ? { floor } : {}) };
}

/** The last context length each shared model's offer stated, by entry key; kept until Boundary quits. */
const offeredContexts = new Map<string, number>();

function rememberOfferedContexts(described: InferenceChainEntryState[]): void {
  for (const { entry, key, stale, contextLength } of described) {
    if (entry.slot !== 'peer' || (stale && stale !== 'provider-offline')) continue;
    if (contextLength) offeredContexts.set(key, contextLength);
    else offeredContexts.delete(key);
  }
}

/**
 * The context Hermes is sized for. A shared model its provider has stopped offering, by a pause for
 * one, still counts with the length it last stated: a larger length is a new Hermes setting, so
 * dropping it would restart Hermes in the send that falls back, and again when the model returns.
 * Leaving the Circle or withdrawing trust is the user's own change to the chain, so neither counts.
 */
function sizedContextLength(entries: InferenceChainEntryState[]): number | undefined {
  const away = entries
    .filter(({ stale }) => stale === 'offer-withdrawn' || stale === 'model-not-offered')
    .map(({ key }) => offeredContexts.get(key));
  const lengths = [chainContextLength(entries), ...away].filter((length) => length !== undefined);
  return lengths.length ? Math.min(...lengths) : undefined;
}

/** A describe this slow is logged, with each context lookup's time, to show where it waited. */
const SLOW_DESCRIBE_MS = 1_000;

/**
 * Read each entry's connection or offer and its context, drop entries that resolve to one
 * already listed, and mark each stale or private (ADR 0033). Sends nothing to any model.
 */
async function describeChain(
  primary: ChainPrimary,
  fallbacks: InferenceChainEntry[],
  projectFloor?: TrustLevel,
  knownContext?: { tokens: number | undefined }
): Promise<DescribedChain> {
  const startedAt = Date.now();
  const listed: InferenceChainEntry[] = [
    { slot: primary.slot, modelId: primary.modelId, ...(primary.peer ? { peer: primary.peer } : {}) },
    ...fallbacks,
  ];
  // Start-up may reach here first; a shared model's offer only shows once Circles are open.
  if (listed.some((entry) => entry.slot === 'peer')) {
    await ensureCirclesStarted().catch((): undefined => undefined);
  }
  const slots = new Set<InferenceSlotId>();
  for (const { slot } of listed) {
    if (slot !== 'peer' && slot !== 'confidential') slots.add(slot);
  }
  const connections = new Map(
    await Promise.all([...slots].map(async (slot) => [slot, await getSlotLlmConnection(slot)] as const))
  );
  // A fallback that resolves to an entry already in the chain (the app default moved onto
  // its slot) adds nothing; keep the first.
  const seen = new Set<string>();
  const entries = listed.filter((entry) => {
    if (entry.slot === 'peer' || entry.slot === 'confidential') return true;
    const id = `${entry.slot}:${entry.modelId?.trim() || connections.get(entry.slot)?.modelId || ''}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const circles = sharedModelFacts();
  const upstreamFor = chainUpstream(connections, circles);

  const pairs = new Map<string, { slot: InferenceSlotId; llm: LlmConnection }>();
  for (const entry of entries) {
    const upstream = upstreamFor(entry);
    if (!upstream || entry.slot === 'peer' || entry.slot === 'confidential') continue;
    const connection = connections.get(entry.slot);
    if (!connection) continue;
    pairs.set(`${entry.slot}:${upstream.modelId}`, {
      slot: entry.slot,
      llm: { ...connection, modelId: upstream.modelId },
    });
  }
  const looked = await Promise.all(
    [...pairs].map(async ([id, { slot, llm }]) => {
      const lookupStart = Date.now();
      const found = knownContext ? knownContext.tokens : await lookupModelContextLength(llm);
      return { id, slot, found, ms: Date.now() - lookupStart };
    })
  );
  const contexts = new Map(looked.map(({ id, found }) => [id, found]));
  const pools = await poolStatuses(entries, projectFloor);
  const ms = Date.now() - startedAt;
  // Metadata only: slots and times, never an endpoint, key or model id.
  if (ms >= SLOW_DESCRIBE_MS) {
    const lookups = looked.map((lookup) => ({ slot: lookup.slot, ms: lookup.ms, found: lookup.found !== undefined }));
    diag('chain.describe-slow', { ms, entries: entries.length, lookups });
  }

  const described = describeInferenceChain(entries, {
    slotConfigured: (slot) => Boolean(connections.get(slot)),
    slotContextLength: (slot, modelId) =>
      contexts.get(`${slot}:${modelId || connections.get(slot)?.modelId || ''}`),
    circleJoined: circles.circleJoined,
    peerOffer: circles.peerOffer,
    providerOnline: circles.providerOnline,
    providerPrivate: circles.providerPrivate,
    providerTrusted: circles.providerTrusted,
    poolStatus: (modelId) => pools.statuses.get(modelId),
  });
  rememberOfferedContexts(described);
  return { primary, described, connections, circles, ...(pools.floor ? { projectFloor: pools.floor } : {}) };
}

/**
 * Why the chain's first pool can't serve a private project at `projectFloor`, or null when a
 * provider there qualifies, no pool is listed, or pools are off. Errors read as no stop.
 */
async function privatePoolStop(
  described: InferenceChainEntryState[],
  projectFloor: TrustLevel | undefined
): Promise<PoolStop | null> {
  const modelId = described.find((state) => isConfidentialEntry(state.entry))?.entry.modelId?.trim();
  if (!modelId || !projectFloor || !poolSource?.privateStop) return null;
  return poolSource.privateStop(modelId, { projectFloor }).catch((): null => null);
}

/**
 * Turn the resolved primary and the level's fallbacks into what the router serves. Slots are
 * read from the store, shared models from the Circles running now (ADR 0034), pools from the
 * confidential service (ADR 0047). `projectFloor` is the lowest level a private project's pool
 * request may use; it defaults to the pool settings' private minimum. `gateLocal` and `routeCloud`
 * route a chain left with one model of that kind. `knownContext` is the context of a chain of one
 * model when Hermes already runs on it, so an ordinary send asks the provider nothing.
 */
export async function planInferenceChain(
  primary: ChainPrimary,
  fallbacks: InferenceChainEntry[],
  options: LoneRouting & {
    privacyLocked?: boolean;
    projectFloor?: TrustLevel;
    knownContext?: { tokens: number | undefined };
  } = {}
): Promise<ChainPlan> {
  const privateProject = options.privacyLocked === true;
  const { described, connections, circles, projectFloor } = await describeChain(
    primary,
    fallbacks,
    options.projectFloor,
    fallbacks.length ? undefined : options.knownContext
  );
  const upstreamFor = chainUpstream(connections, circles, { privateProject, projectFloor });
  const locked = applyPrivacyLock(described, privateProject);
  // A shared model or a pool has no direct endpoint, so a chain that starts with one always
  // routes (ADR 0036, ADR 0047 §8).
  const startsRouted = primary.slot === 'peer' || primary.slot === 'confidential';
  const usableStates = locked.ok ? locked.entries.filter((state) => !state.stale) : [];
  // A pool is reached only through the router, so a chain that can use one routes even alone.
  const mustRoute =
    startsRouted ||
    usableStates.some((state) => state.entry.slot === 'confidential') ||
    (options.gateLocal === true && isLoneLocal(usableStates)) ||
    (options.routeCloud === true && isLoneCloud(usableStates));
  const nothingLeft = !locked.ok || !locked.entries.some((state) => !state.stale || state.stale === 'provider-offline');
  diag('chain.plan', {
    privacyLocked: options.privacyLocked === true,
    entries: described.map((state) => ({
      key: shortChainKey(state.key),
      stale: state.stale,
      private: state.private,
      context: state.contextLength ?? null,
      cut: locked.ok ? !locked.entries.includes(state) : true,
    })),
    result: !locked.ok || (startsRouted && nothingLeft) ? 'refused' : usableStates.length <= 1 && !mustRoute ? 'direct' : 'routed',
    contextLength: locked.ok ? (sizedContextLength(locked.entries) ?? null) : null,
  });
  if (!locked.ok) {
    const poolStop = await privatePoolStop(described, projectFloor);
    return {
      kind: 'refused',
      privacy: true,
      error: 'This project is private and this chat’s model isn’t, so your message wasn’t sent.',
      ...(poolStop ? { poolStop } : {}),
    };
  }
  const usable = locked.entries.filter((state) => !state.stale);
  // Only offline members left: stay routed, so their return needs no apply. A send says they're away.
  const offlineLeft = startsRouted && !usable.length ? locked.entries.filter((state) => state.stale === 'provider-offline') : [];
  if (startsRouted && !usable.length && !offlineLeft.length) {
    const first = described[0];
    return {
      kind: 'refused',
      error: first.entry.slot === 'confidential' ? await poolEntryRefusal(first) : sharedEntryRefusal(first, circles),
    };
  }
  if (usable.length <= 1 && !mustRoute) return { kind: 'direct' };

  const served = (offlineLeft.length ? offlineLeft : usable).flatMap((state) => {
    const reached = upstreamFor(state.entry);
    if (!reached) return [];
    const { url: _url, ...upstream } = reached;
    return [{ key: state.key, upstream }];
  });
  const upstreams: Record<string, RouterUpstream> = Object.fromEntries(
    served.map(({ key, upstream }) => [key, upstream])
  );
  // Hermes's stale-stream timeout is sized for the slowest entry; local servers and shared models are slower.
  // An entry that is away still counts: Hermes reads the timeout only at start, so sizing for what is
  // left would restart it in the middle of the send that falls back, and leave it short afterwards.
  // A pool's placeholder address reads as remote.
  const urls = locked.entries.map((state) => upstreamFor(state.entry)?.url).filter(Boolean);
  const slowestUrl = urls.find((url) => upstreamIsLocal(url)) ?? urls[0];
  return {
    kind: 'routed',
    chain: {
      entries: locked.entries,
      upstreams,
      modelId: primary.modelId,
      contextLength: sizedContextLength(locked.entries),
    },
    slowestUrl,
    ...(offlineLeft.length
      ? {
          offline: `${sharedEntryLabel(offlineLeft[0].entry, circles)} is offline. Your message wasn’t sent. Try again once they’re back, or pick another model in Inference.`,
        }
      : {}),
  };
}

/** The app's first entry when it is a shared model or a pool, as the chain's primary. */
function appEntryPrimary(entry: InferenceChainEntry): ChainPrimary {
  return entry.slot === 'confidential'
    ? { slot: 'confidential', modelId: entry.modelId?.trim() ?? '' }
    : { slot: 'peer', modelId: entry.modelId ?? '', peer: entry.peer };
}

/** The app default's chain, for applies that don't come from a chat (start-up, Settings). */
export async function planAppInferenceChain(options: LoneRouting = {}): Promise<ChainPlan> {
  const shared = getAppSharedModel();
  if (shared) return planInferenceChain(appEntryPrimary(shared), getAppFallbacks(), options);
  const slot = getAppDefaultSlot();
  const connection = slot ? await getSlotLlmConnection(slot) : null;
  if (!slot || !connection) return { kind: 'direct' };
  return planInferenceChain(
    { slot, modelId: appFirstModel(getAppDefaultModel(), connection.modelId) },
    getAppFallbacks(),
    options
  );
}

/**
 * The app default's stack for Inference: each entry's status, where a private project's request
 * stops, and the context every reply is sized for. Reads the store and Circles; sends nothing.
 * A slot entry with no model of its own keys as `slot:`, as the stored entry does; a first entry that names a model keys as `slot:model`.
 */
export async function describeAppStack(): Promise<InferenceStack> {
  const shared = getAppSharedModel();
  const slot = getAppDefaultSlot();
  if (!shared && !slot) return { entries: [], noPrivate: true };
  const primary: ChainPrimary = shared ? appEntryPrimary(shared) : { slot: slot!, modelId: getAppDefaultModel() ?? '' };
  const { described } = await describeChain(primary, getAppFallbacks());
  const locked = applyPrivacyLock(described, true);
  const kept = locked.ok ? locked.entries : [];
  return {
    entries: described.map((state) => ({ ...state, privateCut: !kept.includes(state) })),
    contextLength: sizedContextLength(described),
    noPrivate: !locked.ok,
  };
}
