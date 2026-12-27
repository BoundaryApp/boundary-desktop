import { meetsLevel, type ConfidentialCatalog, type LevelCapReason, type PoolSettings, type TrustLevel } from '../../../../shared/types/confidential';
import type {
  AddProviderCheck,
  AddProviderResult,
  ConfidentialProviderView,
  ConfidentialSpend,
  ConfidentialState,
  PoolRanking,
  PoolStop,
  SpendEntry,
  WithdrawnProviderView,
} from '../../../../shared/types/confidentialState';
import type { AdapterFailure, AttestationResult, ConfidentialAdapter } from './adapter';
import { providerModelIds } from './catalog';
import type { CatalogSnapshot } from './catalogStore';
import type { ConfidentialStore } from './confidentialStore';
import { effectiveLevel, liveProblem, rankPool, type ProviderLiveState } from './pool';
import { effectivePrice, turnCost } from './prices';
import { summarizeSpend, type SpendLog } from './spendLog';
import { createSerialQueue } from '../../../../shared/utils/serialQueue';
import { errorText } from '../../../../shared/utils/errorText';
import { APP_NAME } from '../../../../shared/buildIdentity';

/**
 * Owns the confidential providers the user added, their live state and the pool ranking
 * (ADR 0047 phase 3). Keys stay in `ConfidentialStore`; this class reads one only to build an
 * adapter and never puts it in state, logs or errors.
 */

export const CALL_TIMEOUT_MS = 15_000;

/**
 * The tool test's own limit. Its reply is a full model turn, sealed on some providers, and a
 * reasoning model can take most of a minute before it calls the tool; 15 s failed Privatemode.
 */
export const TOOL_TEST_TIMEOUT_MS = 60_000;

/** How a tool test ended, for the log: the result alone can't tell a timeout from a reply without a call. */
type ToolTestOutcome = 'passed' | 'no-tool-call' | 'timed-out' | 'error';

/** How long a provider sits out after a send fails with its own error (bad key, unreachable, 5xx). */
export const SEND_FAILURE_COOLDOWN_MS = 5 * 60_000;

const LEVEL_SHORT: Record<TrustLevel, string> = {
  A: 'Hardware and code checked',
  B: 'Hardware checked',
  C: 'Not fully checked',
};

interface ConfidentialServiceDeps {
  enabled: boolean;
  /** Null when `enabled` is false: the service never reads or writes then. */
  store: ConfidentialStore | null;
  catalog: () => CatalogSnapshot;
  adapterFor: (id: string, apiKey: string) => ConfidentialAdapter;
  /** Whether `adapterFor` gives this provider a scripted dev stand-in rather than a real adapter. */
  isDevStandIn?: (id: string) => boolean;
  now?: () => number;
  onChange?: (state: ConfidentialState) => void;
  /** Metadata only: provider ids and outcomes, never keys, error text or prompt content. */
  log?: (message: string, data: Record<string, unknown>) => void;
  /** The turns pools answered; absent while the pool is off. */
  spendLog?: SpendLog;
  /**
   * A check found a release the catalog doesn't pin. Not awaited, since callers may hold the
   * queue that a new catalog's checks wait in.
   */
  onUnreviewedRelease?: () => void;
  /** A provider's name in the bundled catalog, for one the catalog in use no longer lists. */
  bundledName?: (id: string) => string | null;
}

/** Whether a pool model has a provider now, for the chain entry (ADR 0047 §8). */
export interface PoolStatus {
  serves: boolean;
  servesPrivate: boolean;
  /** The smallest context among the providers serving ordinary chats, or null when none does. */
  contextLength: number | null;
}

/** How one provider's refresh went, for the log. */
type RefreshOutcome = 'ok' | 'key-unavailable' | 'adapter-failed' | 'attestation-unreachable';

/** What a provider we haven't checked this run is assumed to be, so a restart doesn't empty the pool. */
function unchecked(): ProviderLiveState {
  return {
    balance: null,
    rateLimitedUntil: null,
    attestation: 'unchecked',
    healthy: true,
    unhealthyUntil: null,
    keyUnavailable: false,
    toolsWork: null,
    medianTtfbMs: null,
    livePrices: {},
    levelCap: null,
    levelCapReason: null,
  };
}

/**
 * The live level cap for a check that found `level`: null when it is the catalog level or above,
 * so a pass at the catalog level clears an earlier cap.
 */
function levelCapOf(
  catalogLevel: TrustLevel,
  level: TrustLevel | undefined,
  reason: LevelCapReason | null | undefined
): Pick<ProviderLiveState, 'levelCap' | 'levelCapReason'> {
  if (level === undefined || meetsLevel(level, catalogLevel)) return { levelCap: null, levelCapReason: null };
  return { levelCap: level, levelCapReason: reason ?? null };
}

/** What a check that failed says when the provider runs a release the catalog doesn't pin. */
const UNPINNED = 'manifest-unpinned';

/** `previous` with the hardware check's outcome; `failure` is its detail, or null for a pass. */
function checked(previous: ProviderLiveState, failure: string | null): ProviderLiveState {
  const { unpinned: _unpinned, ...rest } = previous;
  return { ...rest, attestation: failure === null ? 'passed' : 'failed', ...(failure === UNPINNED ? { unpinned: true as const } : {}) };
}

/** The provider's level in a catalog that lists it. */
function catalogLevelOf(catalog: ConfidentialCatalog | null, providerId: string): TrustLevel | undefined {
  return catalog?.providers.find((candidate) => candidate.id === providerId)?.level;
}

/** Whether `catalog` leaves out this added provider. Without a catalog nothing says so. */
function isWithdrawn(catalog: ConfidentialCatalog | null, providerId: string): boolean {
  return catalog !== null && catalogLevelOf(catalog, providerId) === undefined;
}

/** What an adapter is built from, as one comparable text: the provider's pins and its model ids there. */
function adapterInputs(catalog: ConfidentialCatalog, providerId: string): string {
  const provider = catalog.providers.find((candidate) => candidate.id === providerId);
  return JSON.stringify([provider?.manifestSha256 ?? [], provider?.hardwareSha256 ?? [], providerModelIds(catalog, providerId)]);
}

/** The add flow's hardware line for a provider that passed below its catalog level. */
function cappedDetail(name: string, level: TrustLevel, reason: LevelCapReason | null): string {
  const lead = `${LEVEL_SHORT[level]}, level ${level}`;
  return reason === 'unreviewed-release' ? `${lead}: ${name} is running an update ${APP_NAME} hasn’t reviewed yet.` : `${lead}.`;
}

function money(value: number): string {
  return `$${value.toFixed(2)}`;
}

function unpinnedDetail(name: string): string {
  return `${name} is running a release ${APP_NAME}’s provider list doesn’t include yet, so its hardware wasn’t checked. ${name} isn’t added. Nothing was sent. Try again after ${APP_NAME} updates its list.`;
}

function keyFailureDetail(name: string, failure: AdapterFailure): string {
  if (failure.kind === 'bad-key') return `${name} didn’t accept this key. Check you copied all of it.`;
  if (failure.kind === 'rate-limited') return `${name} is rate-limiting this key. Try again in a minute.`;
  // Privatemode checks the key with its attestation call, which it refuses for an account without credit.
  if (failure.kind === 'no-balance') return `${name} says this account has no credit, so the hardware couldn’t be checked. Add credit at ${name}, then try again.`;
  // Privatemode refuses a manifest Boundary's catalog doesn't pin before anything is checked.
  if (failure.kind === 'attestation-failed' && failure.detail === UNPINNED) return unpinnedDetail(name);
  // NEAR checks the key with a chat, which runs the hardware check first.
  if (failure.kind === 'attestation-failed') {
    return `${name}’s hardware check failed, so the key wasn’t checked. ${name} isn’t added. Nothing was sent.`;
  }
  return `${APP_NAME} couldn’t reach ${name}. Check your connection and try again.`;
}

/** Closes an adapter the service no longer uses. A close that throws changes nothing. */
function closeAdapter(adapter: ConfidentialAdapter): void {
  try {
    adapter.close?.();
  } catch {
    // Its text could quote a URL; nothing depends on the close.
  }
}

export class ConfidentialService {
  private readonly live = new Map<string, ProviderLiveState>();
  /** Adapters built from a decrypted key, by provider id, so a chat doesn't decrypt per request. */
  private readonly adapters = new Map<string, ConfidentialAdapter>();
  /**
   * Bumped whenever a provider's key changes or goes (re-add, remove, key unreadable), or its pins
   * or model ids change, so an adapter built from what came before is never cached.
   */
  private readonly adapterGenerations = new Map<string, number>();
  private readonly now: () => number;
  /**
   * Adds, removes, settings changes and refreshes run one at a time, in the order asked, so a
   * refresh can't write state for a provider removed or re-added while its calls ran, and two
   * adds can't interleave their writes. A failure rejects only its own caller.
   */
  private readonly serialized = createSerialQueue();

  private get store(): ConfidentialStore {
    if (!this.deps.store) throw new Error('The confidential store isn’t available while the pool is off.');
    return this.deps.store;
  }

  constructor(private readonly deps: ConfidentialServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Whether the provider runs on a scripted dev stand-in. Always false while the pool is off. */
  isDevStandIn(id: string): boolean {
    return this.deps.enabled && (this.deps.isDevStandIn?.(id) ?? false);
  }

  async state(): Promise<ConfidentialState> {
    if (!this.deps.enabled) return { enabled: false };
    const snapshot = this.deps.catalog();
    const added = this.store.addedProviders();
    const providers: ConfidentialProviderView[] = [];
    const now = this.now();
    for (const provider of snapshot.catalog?.providers ?? []) {
      const isAdded = added.includes(provider.id);
      const live = isAdded ? (this.live.get(provider.id) ?? null) : null;
      providers.push({
        id: provider.id,
        name: provider.name,
        level: effectiveLevel(provider.level, live),
        catalogLevel: provider.level,
        levelReason: provider.levelReason,
        keyUrl: provider.keyUrl,
        billing: provider.billing,
        ...(provider.note === undefined ? {} : { note: provider.note }),
        ...(provider.runsIn === undefined ? {} : { runsIn: provider.runsIn }),
        models: Object.keys(provider.offers),
        offers: Object.entries(provider.offers).map(([modelId, offer]) => {
          const price = effectivePrice(offer, live?.livePrices[modelId], now);
          return { modelId, precision: offer.precision, price, turnCost: price ? turnCost(price) : null };
        }),
        added: isAdded,
        keyPreview: isAdded ? await this.store.keyPreview(provider.id) : null,
        live,
        problem: live ? liveProblem(live, this.now()) : null,
      });
    }
    const withdrawn: WithdrawnProviderView[] = [];
    for (const id of added) {
      if (!isWithdrawn(snapshot.catalog, id)) continue;
      withdrawn.push({ id, name: this.deps.bundledName?.(id) ?? id, keyPreview: await this.store.keyPreview(id) });
    }
    return {
      enabled: true,
      catalog: {
        available: snapshot.catalog !== null,
        publishedAt: snapshot.publishedAt,
        stale: snapshot.stale,
        signatureFailed: snapshot.lastRefresh?.status === 'bad-signature',
      },
      models: snapshot.catalog?.models ?? [],
      providers,
      withdrawn,
      settings: this.store.settings(),
    };
  }

  /**
   * Checks the key, the hardware, the model list and a test tool call, in that order. Stops at
   * the first of the first two that fails and stores nothing; a failed tool call still adds the
   * provider. The key is stored only after the hardware check passes.
   */
  addProvider(id: string, apiKey: string): Promise<AddProviderResult> {
    return this.serialized(() => this.addProviderNow(id, apiKey));
  }

  private async addProviderNow(id: string, apiKey: string): Promise<AddProviderResult> {
    const catalog = this.deps.enabled ? this.deps.catalog().catalog : null;
    const provider = catalog?.providers.find((candidate) => candidate.id === id);
    if (!catalog || !provider) {
      return {
        added: false,
        checks: [{ step: 'key', ok: false, detail: `This provider isn’t in ${APP_NAME}’s provider list.` }],
      };
    }
    // The checks' adapter isn't the one chats use, so it is closed once they finish.
    const adapter = this.deps.adapterFor(id, apiKey);
    try {
      return await this.checkAndAdd(id, apiKey, catalog, provider, adapter);
    } finally {
      closeAdapter(adapter);
    }
  }

  private async checkAndAdd(
    id: string,
    apiKey: string,
    catalog: ConfidentialCatalog,
    provider: ConfidentialCatalog['providers'][number],
    adapter: ConfidentialAdapter
  ): Promise<AddProviderResult> {
    const name = provider.name;
    const checks: AddProviderCheck[] = [];

    const keyResult = await this.safely<Awaited<ReturnType<ConfidentialAdapter['checkKey']>>>(
      () => adapter.checkKey(AbortSignal.timeout(CALL_TIMEOUT_MS)),
      { ok: false, failure: { kind: 'unreachable' } }
    );
    if (keyResult.ok === false) {
      if (keyResult.failure.kind === 'attestation-failed') this.noteRelease(keyResult.failure.detail);
      checks.push({ step: 'key', ok: false, detail: keyFailureDetail(name, keyResult.failure) });
      return { added: false, checks };
    }
    const balance = await this.safely(() => adapter.readBalance(AbortSignal.timeout(CALL_TIMEOUT_MS)), null);
    checks.push({ step: 'key', ok: true, detail: balance === null ? 'Key accepted.' : `Balance ${money(balance)}.` });

    const attestation = await this.safely<AttestationResult>(
      () => adapter.verifyAttestation(null, AbortSignal.timeout(CALL_TIMEOUT_MS)),
      { ok: false, detail: 'unreachable', unreachable: true }
    );
    this.noteRelease(attestation.ok === true ? attestation.levelReason : attestation.detail);
    if (attestation.ok === false) {
      checks.push({
        step: 'attestation',
        ok: false,
        detail:
          attestation.unreachable === true
            ? `${APP_NAME} couldn’t reach ${name}’s hardware check. ${name} isn’t added. Nothing was sent.`
            : attestation.detail === UNPINNED
              ? unpinnedDetail(name)
              : `${name}’s enclave didn’t pass. ${name} isn’t added. Nothing was sent.`,
      });
      return { added: false, checks };
    }
    const cap = levelCapOf(provider.level, attestation.level, attestation.levelReason);
    checks.push({
      step: 'attestation',
      ok: true,
      detail:
        cap.levelCap === null
          ? `${LEVEL_SHORT[provider.level]}, matching level ${provider.level}.`
          : cappedDetail(name, cap.levelCap, cap.levelCapReason),
    });

    try {
      await this.store.addProvider(id, apiKey);
    } catch (error) {
      // The store's message names the keychain, never the key.
      const detail = errorText(error, `${APP_NAME} couldn’t store the key.`);
      checks.push({ step: 'key', ok: false, detail });
      return { added: false, checks };
    }
    this.dropAdapter(id);

    const listed = await this.safely(() => adapter.listModels(AbortSignal.timeout(CALL_TIMEOUT_MS)), []);
    const livePrices: ProviderLiveState['livePrices'] = {};
    for (const offer of listed) {
      const canonical = this.canonicalId(provider.offers, offer.providerModelId);
      if (canonical && offer.price) livePrices[canonical] = offer.price;
    }
    // Names of the listed models Boundary knows; a model outside the catalog can't be pooled.
    const modelNames = listed.flatMap((offer) => {
      const modelId = this.canonicalId(provider.offers, offer.providerModelId);
      return modelId ? [catalog.models.find((model) => model.id === modelId)?.name ?? modelId] : [];
    });
    checks.push({ step: 'models', ok: modelNames.length > 0, detail: modelNames.length > 0 ? `${modelNames.join(', ')}.` : `${name} listed no models.` });

    const toolsWork = await this.testTools(id, adapter);
    checks.push(
      toolsWork
        ? { step: 'tools', ok: true, detail: 'A test tool call came back. Nothing you wrote was sent.' }
        : {
            step: 'tools',
            ok: false,
            detail: `A test tool call didn’t come back. ${name} can answer plain questions but can’t serve agent turns, so pools skip it for chats that use tools.`,
          }
    );

    this.store.setToolsWork(id, toolsWork);
    this.live.set(id, {
      balance,
      rateLimitedUntil: null,
      attestation: 'passed',
      healthy: true,
      unhealthyUntil: null,
      keyUnavailable: false,
      toolsWork,
      medianTtfbMs: null,
      livePrices,
      ...cap,
    });
    await this.changed();
    return { added: true, checks };
  }

  removeProvider(id: string): Promise<ConfidentialState> {
    return this.serialized(async () => {
      if (!this.deps.enabled) return { enabled: false };
      this.store.removeProvider(id);
      this.live.delete(id);
      this.dropAdapter(id);
      return this.changed();
    });
  }

  setSettings(settings: PoolSettings): Promise<ConfidentialState> {
    return this.serialized(async () => {
      if (!this.deps.enabled) return { enabled: false };
      this.store.setSettings(settings);
      return this.changed();
    });
  }

  async rank(
    modelId: string,
    opts: { privateProject: boolean; projectFloor?: TrustLevel; request?: { tools: boolean; tokens?: number } }
  ): Promise<PoolRanking | null> {
    const catalog = this.deps.enabled ? this.deps.catalog().catalog : null;
    if (!catalog) return null;
    const addedProviders = this.store.addedProviders();
    const providers: Record<string, ProviderLiveState> = {};
    for (const id of addedProviders) providers[id] = this.live.get(id) ?? this.restored(id);
    return rankPool({
      modelId,
      catalog,
      addedProviders,
      providers,
      settings: this.store.settings(),
      privateProject: opts.privateProject,
      projectFloor: opts.projectFloor,
      request: {
        tools: opts.request?.tools ?? true,
        ...(opts.request?.tokens === undefined ? {} : { tokens: opts.request.tokens }),
        inputTypes: ['text'],
      },
      now: this.now(),
    });
  }

  /** Adds one served turn to the spend log. Does nothing while the pool is off or without a log. */
  recordSpend(entry: SpendEntry): void {
    if (!this.deps.enabled || !this.deps.spendLog) return;
    this.deps.spendLog.record(entry, this.now());
  }

  /**
   * The last 30 days of pool turns per provider, with each added provider's live balance. Null
   * while the pool is off or without a spend log.
   */
  async spend(): Promise<ConfidentialSpend | null> {
    if (!this.deps.enabled || !this.deps.spendLog) return null;
    const state = await this.state();
    if (state.enabled === false) return null;
    const now = this.now();
    const providers = state.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      level: provider.level,
      added: provider.added,
      balance: provider.live?.balance ?? null,
    }));
    return summarizeSpend(this.deps.spendLog.entries(now), providers, now);
  }

  /**
   * A provider's catalog name and the level it runs at now, for naming who answered a chat. Null
   * if the list lacks it.
   */
  providerLabel(providerId: string): { name: string; level: TrustLevel; levelCapReason?: LevelCapReason | null } | null {
    if (!this.deps.enabled) return null;
    const provider = this.deps.catalog().catalog?.providers.find((candidate) => candidate.id === providerId);
    if (!provider) return null;
    const live = this.live.get(providerId);
    const level = effectiveLevel(provider.level, live);
    return { name: provider.name, level, levelCapReason: level === provider.level ? null : (live?.levelCapReason ?? null) };
  }

  /**
   * What a chat's refusal names for a pool nobody serves: the model's catalog name, and the added
   * providers held out only because their tool test failed, by name.
   */
  async poolBlocker(modelId: string): Promise<{ modelName: string; toolsFailed: string[] }> {
    const catalog = this.deps.enabled ? this.deps.catalog().catalog : null;
    const modelName = catalog?.models.find((model) => model.id === modelId)?.name ?? modelId;
    const ranking = await this.rank(modelId, { privateProject: false });
    const toolsFailed = (ranking?.excluded ?? [])
      .filter((excluded) => excluded.reason === 'no-tools')
      .map((excluded) => catalog?.providers.find((provider) => provider.id === excluded.providerId)?.name ?? excluded.providerId);
    return { modelName, toolsFailed };
  }

  /** The pool settings, read without the keys `state()` previews. Null while the pool is off. */
  poolSettings(): PoolSettings | null {
    return this.deps.enabled ? this.store.settings() : null;
  }

  async poolStatus(modelId: string, opts: { projectFloor: TrustLevel }): Promise<PoolStatus> {
    const ranking = await this.rank(modelId, { privateProject: false });
    const privateRanking = await this.rank(modelId, { privateProject: true, projectFloor: opts.projectFloor });
    const contexts = (ranking?.serving ?? []).map((candidate) => candidate.offer.contextLength);
    return {
      serves: contexts.length > 0,
      servesPrivate: (privateRanking?.serving.length ?? 0) > 0,
      contextLength: contexts.length > 0 ? Math.min(...contexts) : null,
    };
  }

  /**
   * Why a private project at `projectFloor` can't reach `modelId` through the pool: every added
   * provider in the list, with its first exclusion, or `model-not-offered` when it doesn't carry
   * the model (spec decision 10). Null when one serves, or the pool is off.
   */
  async privateStop(modelId: string, opts: { projectFloor: TrustLevel }): Promise<PoolStop | null> {
    const ranking = await this.rank(modelId, { privateProject: true, projectFloor: opts.projectFloor });
    const catalog = this.deps.catalog().catalog;
    if (!ranking || !catalog || ranking.serving.length > 0) return null;
    const added = this.store.addedProviders();
    const providers: PoolStop['providers'] = [];
    for (const provider of catalog.providers) {
      if (!added.includes(provider.id)) continue;
      const offer = provider.offers[modelId];
      const reason = offer
        ? ranking.excluded.find((excluded) => excluded.providerId === provider.id)?.reason
        : 'model-not-offered';
      if (!reason) continue;
      const live = this.live.get(provider.id);
      providers.push({
        providerId: provider.id,
        name: provider.name,
        level: effectiveLevel(provider.level, live),
        precision: offer?.precision ?? null,
        reason,
        levelCapReason: live?.levelCap === null ? null : (live?.levelCapReason ?? null),
      });
    }
    return { modelId, floor: ranking.floor, lowestPrecision: this.store.settings().lowestPrecision, providers };
  }

  /**
   * The adapter for an added provider, built once from its decrypted key. Null when the
   * provider isn't added or the catalog doesn't list it, the pool is off, or the key can't be read.
   */
  async adapter(providerId: string): Promise<ConfidentialAdapter | null> {
    if (!this.deps.enabled || !this.store.addedProviders().includes(providerId)) return null;
    if (catalogLevelOf(this.deps.catalog().catalog, providerId) === undefined) return null;
    const cached = this.adapters.get(providerId);
    if (cached) return cached;
    const generation = this.adapterGenerations.get(providerId) ?? 0;
    let adapter: ConfidentialAdapter;
    try {
      const apiKey = await this.store.apiKey(providerId);
      if (!apiKey) return null;
      adapter = this.deps.adapterFor(providerId, apiKey);
    } catch {
      // The error text could quote the key, so it is dropped.
      return null;
    }
    // The key or the pins changed while the key was being read: this adapter may hold the old ones.
    if ((this.adapterGenerations.get(providerId) ?? 0) !== generation) {
      closeAdapter(adapter);
      return this.adapter(providerId);
    }
    if (!this.store.addedProviders().includes(providerId) || this.adapters.has(providerId)) {
      closeAdapter(adapter);
      return this.adapters.get(providerId) ?? null;
    }
    this.adapters.set(providerId, adapter);
    return adapter;
  }

  /**
   * Drops and closes the provider's cached adapter, and any adapter still being built from its
   * old key or pins. A chat already sent on the dropped adapter finishes.
   */
  private dropAdapter(providerId: string): void {
    const cached = this.adapters.get(providerId);
    this.adapters.delete(providerId);
    if (cached) closeAdapter(cached);
    this.adapterGenerations.set(providerId, (this.adapterGenerations.get(providerId) ?? 0) + 1);
  }

  /** Reports a check's failure detail or level reason when it names a release the catalog doesn't pin. */
  private noteRelease(found: string | null | undefined): void {
    if (found === UNPINNED || found === 'unreviewed-release') this.deps.onUnreviewedRelease?.();
  }

  /**
   * Applies a catalog that replaced `previous`, which `deps.catalog` already returns: drops each
   * adapter built from pins or model ids that changed, then checks those providers again, which
   * clears a failure or a level cap the old pins caused, and tells the window. It also checks a
   * provider whose level changed, that is unpinned, or that hasn't been checked this run. The rest
   * keep their last check, so a new date or price takes none of them out during an outage.
   */
  async catalogChanged(previous: ConfidentialCatalog, next: ConfidentialCatalog): Promise<void> {
    if (!this.deps.enabled) return;
    const changed = new Set<string>();
    for (const id of new Set([...previous.providers, ...next.providers].map((provider) => provider.id))) {
      if (adapterInputs(previous, id) !== adapterInputs(next, id)) this.dropAdapter(id);
      else if (catalogLevelOf(previous, id) === catalogLevelOf(next, id)) continue;
      changed.add(id);
    }
    await this.serialized(() => this.refreshLiveNow((id) => changed.has(id) || !this.live.has(id) || this.isUnpinned(id)));
  }

  /** Checks the unpinned providers again; the others keep their last check. */
  async recheckUnpinned(): Promise<void> {
    if (!this.deps.enabled) return;
    await this.serialized(() => this.refreshLiveNow((id) => this.isUnpinned(id)));
  }

  private isUnpinned(id: string): boolean {
    return this.live.get(id)?.unpinned === true;
  }

  /** Whether an added provider the catalog lists was refused because its release isn't pinned. */
  anyUnpinned(): boolean {
    if (!this.deps.enabled) return false;
    const { catalog } = this.deps.catalog();
    return this.store.addedProviders().some((id) => this.isUnpinned(id) && catalogLevelOf(catalog, id) !== undefined);
  }

  /** Sends the window the current state, for a change this class didn't make. */
  async publishState(): Promise<void> {
    if (this.deps.enabled) await this.changed();
  }

  /**
   * Records what a failed request says about a provider, so the next ranking leaves it out
   * until a refresh, the rate limit's end or the send-failure cooldown's end. A request error or a reply that broke mid-stream
   * says nothing about the provider and changes nothing.
   */
  noteFailure(providerId: string, failure: AdapterFailure): void {
    void this.serialized(async () => {
      if (!this.deps.enabled || !this.store.addedProviders().includes(providerId)) return;
      const previous = this.live.get(providerId) ?? this.restored(providerId);
      const next = this.afterFailure(previous, failure);
      if (!next) return;
      if (failure.kind === 'attestation-failed') this.noteRelease(failure.detail);
      this.live.set(providerId, next);
      this.deps.log?.('confidential provider failed', { provider: providerId, failure: failure.kind });
      await this.changed();
    }).catch((): undefined => undefined);
  }

  /**
   * Records the level a send-time check found a provider at, so ranking, Settings and the private
   * stop use it until the next check. `level` null (the check reported none) or at or above the
   * catalog's clears the cap. Nothing else about the provider changes: a level below a request's
   * floor isn't a failure.
   */
  noteLevel(providerId: string, level: TrustLevel | null, reason: LevelCapReason | null): void {
    // Applied at once rather than queued behind a refresh, so the turn that found the level is
    // labelled with it. A refresh running meanwhile keeps it unless its own check passes.
    if (!this.deps.enabled || !this.store.addedProviders().includes(providerId)) return;
    const provider = this.deps.catalog().catalog?.providers.find((candidate) => candidate.id === providerId);
    if (!provider) return;
    this.noteRelease(reason);
    const previous = this.live.get(providerId) ?? this.restored(providerId);
    const cap = levelCapOf(provider.level, level ?? undefined, reason);
    if (cap.levelCap === previous.levelCap && cap.levelCapReason === previous.levelCapReason) return;
    this.live.set(providerId, { ...previous, ...cap });
    this.deps.log?.('confidential provider level', { provider: providerId, levelCap: cap.levelCap, reason: cap.levelCapReason });
    void this.serialized(() => this.changed()).catch((): undefined => undefined);
  }

  /** A `mid-stream` failure is a reply that broke after its head, so it is held out like no answer. */
  private afterFailure(previous: ProviderLiveState, failure: AdapterFailure): ProviderLiveState | null {
    switch (failure.kind) {
      case 'rate-limited':
        return { ...previous, rateLimitedUntil: this.now() + (failure.retryAfterMs ?? 60_000) };
      case 'no-balance':
        return { ...previous, balance: 0 };
      case 'attestation-failed':
        return checked(previous, failure.detail ?? '');
      case 'bad-key':
      case 'unreachable':
      case 'mid-stream':
        return { ...previous, unhealthyUntil: this.now() + SEND_FAILURE_COOLDOWN_MS };
      case 'server':
        return failure.status >= 500 ? { ...previous, unhealthyUntil: this.now() + SEND_FAILURE_COOLDOWN_MS } : null;
    }
  }

  /**
   * Re-reads balance and hardware evidence for every added provider the catalog lists. Each provider's failures
   * stay with that provider: a key that can't be decrypted marks it key-unavailable, an adapter
   * that can't be built or a hardware check that can't be reached marks it unhealthy, and a
   * balance that can't be read is left unknown without changing health.
   */
  refreshLive(): Promise<void> {
    return this.serialized(() => this.refreshLiveNow());
  }

  /**
   * Checks every added provider, or those `only` names. With `only`, nobody asked for the check, so
   * a provider it can't reach keeps its last health: marking it unhealthy would leave it out of the
   * pool until someone refreshes Settings, long after a brief outage ends.
   */
  private async refreshLiveNow(only?: (id: string) => boolean): Promise<void> {
    if (!this.deps.enabled) return;
    for (const id of this.store.addedProviders()) {
      if (only && !only(id)) continue;
      // A check would send it the stored key.
      if (isWithdrawn(this.deps.catalog().catalog, id)) continue;
      const before = this.live.get(id);
      const refreshed = await this.refreshOne(id, before ?? this.restored(id));
      const { outcome } = refreshed;
      if (only && before && outcome === 'attestation-unreachable') refreshed.next.healthy = before.healthy;
      // A check that didn't pass leaves the level to whatever was recorded while it ran.
      const current = this.live.get(id);
      const next =
        refreshed.levelChecked || !current
          ? refreshed.next
          : { ...refreshed.next, levelCap: current.levelCap, levelCapReason: current.levelCapReason };
      this.deps.log?.('confidential provider refreshed', {
        provider: id,
        outcome,
        healthy: next.healthy,
        attestation: next.attestation,
        levelCap: next.levelCap,
        balanceKnown: next.balance !== null,
      });
      this.live.set(id, next);
    }
    await this.changed();
  }

  private async refreshOne(
    id: string,
    previous: ProviderLiveState
  ): Promise<{ next: ProviderLiveState; outcome: RefreshOutcome; levelChecked?: true }> {
    let adapter: ConfidentialAdapter;
    try {
      const apiKey = await this.store.apiKey(id);
      if (!apiKey) {
        this.dropAdapter(id);
        return { next: { ...previous, keyUnavailable: true }, outcome: 'key-unavailable' };
      }
      adapter = this.deps.adapterFor(id, apiKey);
    } catch {
      // The error text could quote the key or the request, so it is dropped.
      return { next: { ...previous, keyUnavailable: false, healthy: false }, outcome: 'adapter-failed' };
    }
    const [balance, attestation] = await Promise.all([
      this.safely(() => adapter.readBalance(AbortSignal.timeout(CALL_TIMEOUT_MS)), null),
      this.safely<AttestationResult | null>(() => adapter.verifyAttestation(null, AbortSignal.timeout(CALL_TIMEOUT_MS)), null),
    ]).finally(() => closeAdapter(adapter));
    // A check that couldn't run keeps the last result, so a network blip doesn't mark the hardware failed.
    if (attestation === null || (attestation.ok === false && attestation.unreachable === true)) {
      return { next: { ...previous, balance, keyUnavailable: false, healthy: false }, outcome: 'attestation-unreachable' };
    }
    this.noteRelease(attestation.ok === true ? attestation.levelReason : attestation.detail);
    // A pass sets the level cap from what it found; a failure keeps the last one.
    const catalogLevel = catalogLevelOf(this.deps.catalog().catalog, id);
    const levelChecked = attestation.ok && catalogLevel !== undefined;
    const cap = levelChecked ? levelCapOf(catalogLevel, attestation.level, attestation.levelReason) : {};
    return {
      ...(levelChecked ? { levelChecked: true as const } : {}),
      next: {
        ...checked(previous, attestation.ok === true ? null : attestation.detail),
        balance,
        keyUnavailable: false,
        healthy: true,
        unhealthyUntil: null,
        ...cap,
      },
      outcome: 'ok',
    };
  }

  /**
   * Runs the tool test again for an added provider and keeps the result, so a provider whose test
   * failed once can serve agent chats without being removed and added again.
   */
  retestTools(id: string): Promise<ConfidentialState> {
    return this.serialized(async () => {
      if (!this.deps.enabled || !this.store.addedProviders().includes(id)) return this.state();
      let adapter: ConfidentialAdapter;
      try {
        const apiKey = await this.store.apiKey(id);
        if (!apiKey) return this.state();
        adapter = this.deps.adapterFor(id, apiKey);
      } catch {
        // The error text could quote the key, so it is dropped.
        return this.state();
      }
      const toolsWork = await this.testTools(id, adapter).finally(() => closeAdapter(adapter));
      this.store.setToolsWork(id, toolsWork);
      this.live.set(id, { ...(this.live.get(id) ?? this.restored(id)), toolsWork });
      return this.changed();
    });
  }

  /** The tool test, with its outcome logged (metadata only). */
  private async testTools(id: string, adapter: ConfidentialAdapter): Promise<boolean> {
    const signal = AbortSignal.timeout(TOOL_TEST_TIMEOUT_MS);
    const started = this.now();
    let outcome: ToolTestOutcome;
    try {
      outcome = (await adapter.testToolCall(signal)) ? 'passed' : signal.aborted ? 'timed-out' : 'no-tool-call';
    } catch {
      // The error text could quote the request, so only the kind is kept.
      outcome = signal.aborted ? 'timed-out' : 'error';
    }
    this.deps.log?.('confidential tool test', { provider: id, outcome, ms: this.now() - started });
    return outcome === 'passed';
  }

  /** Live state for a provider not checked this run; the stored tool test result carries over. */
  private restored(id: string): ProviderLiveState {
    return { ...unchecked(), toolsWork: this.store.toolsWork(id) };
  }


  private canonicalId(offers: ConfidentialCatalog['providers'][number]['offers'], providerModelId: string): string | null {
    for (const [modelId, offer] of Object.entries(offers)) {
      if (offer.providerModelId === providerModelId) return modelId;
    }
    return null;
  }

  /** A call that throws counts as the fallback; the error is dropped because it may quote the request. */
  private async safely<T>(call: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await call();
    } catch {
      return fallback;
    }
  }

  private async changed(): Promise<ConfidentialState> {
    const state = await this.state();
    this.deps.onChange?.(state);
    return state;
  }
}
