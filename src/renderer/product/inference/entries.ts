import {
  formatInferenceChipTitle,
  inferenceSlotLabel,
  isVisibleChatProvider,
  sharedModelLabel,
} from '../../../shared/inferenceDisplay';
import { storedSlotIds } from '../../../shared/inferenceSlots';
import { chainEntryKey } from '../../../shared/inferenceChainKey';
import type { InferenceChainEntry, InferenceChainStaleReason } from '../../../shared/types/inferenceChain';
import type { CirclesState } from '@boundary/circles/shared';
import type { InferenceSlotId, ListedModel, LlmSlotStatus } from '../../../shared/types/onboarding';
import type { CanonicalModel, TrustLevel } from '../../../shared/types/confidential';
import type { ConfidentialProviderView, PoolRanking } from '../../../shared/types/confidentialState';
import { APP_NAME } from '../../../shared/buildIdentity';
import { formatTurnCost } from './confidentialCopy';
import { THIS_HOST } from '../thisHost';

/**
 * How the renderer names and judges one entry of a model stack (ADR 0033 §1), with members'
 * shared models (ADR 0034). Entries that can't serve now stay listed, marked, so the user sees
 * why the router skips them (ADR 0033 §10). Main applies the same rules when it plans the chain.
 */

/** The confidential pools, when the feature is on (confidential inference spec decision 4). */
export interface PoolContext {
  models: CanonicalModel[];
  providers: ConfidentialProviderView[];
  /**
   * Each pool's ranking by model id: missing while it loads, null when main can't rank it. A
   * stack listed without rankings (the chat chip, the project inspector) leaves this out.
   */
  rankings?: Record<string, PoolRanking | null>;
  /** Whether each pool serves a private project now, by model id (usePoolPrivacy). Missing reads as not private. */
  servesPrivate?: Record<string, boolean>;
  /** The lowest level this level's pools may use: Pool settings' chat floor, or a private project's. */
  floor?: TrustLevel;
  /** Provider ids Pool settings exclude, by canonical model id (ADR 0083 decision 3). */
  excluded?: Record<string, string[]>;
}

export interface ChainContext {
  slots: Partial<Record<InferenceSlotId, LlmSlotStatus>>;
  circles: CirclesState;
  pools?: PoolContext;
  /** Each slot's listed models, for names, context and prices, when the level has read them. */
  listed?: Partial<Record<InferenceSlotId, ListedModel[]>>;
}

export interface ChainEntryView {
  entry: InferenceChainEntry;
  label: string;
  /** Where it comes from, such as "Cloud" or "Shared in Workshop", without whether it can serve. */
  source: string;
  /** Where it comes from and, when it can't serve, why and what that means at its place. */
  detail: string;
  /** The router skips it now: `staleReason` found a reason. */
  skipped: boolean;
  /** Skipped only because the provider is offline, so it can still be picked for when they're back. */
  offline?: boolean;
}

/** `first` starts the chain, `fallback` follows it, and `candidate` isn't in it yet. */
export type ChainPlace = 'first' | 'fallback' | 'candidate';

const SKIPPED_NOTE: Record<ChainPlace, string> = {
  first: 'Chats can’t send until that changes.',
  fallback: 'Skipped.',
  candidate: 'Can’t be used yet.',
};

export const entryKey = chainEntryKey;

/**
 * What a skipped rung says beside its reason: where it comes from and what skipping it means at
 * its place. The reason itself is `skipReason`'s, so the rung says it once.
 */
export function skippedNote(view: ChainEntryView, place: ChainPlace): string {
  return `${view.source}. ${SKIPPED_NOTE[place]}`;
}

/** A pool's model name from the catalog's models, or its id when the list doesn't name it or hasn't loaded. */
export function poolModelName(models: readonly CanonicalModel[] | undefined, modelId: string): string {
  return models?.find((model) => model.id === modelId)?.name || modelId;
}

/** How a pool is named on a rung, in the chat chip and as a chat's title. */
export function poolLabel(modelName: string): string {
  return `${inferenceSlotLabel('confidential')} · ${modelName}`;
}

const POOL_SOURCE = 'Confidential';

/**
 * Why an entry can't serve now, judged from what the renderer holds, in the order main's
 * staleReason checks. Every skipped flag and stale mark in the renderer comes from here.
 */
export function staleReason(entry: InferenceChainEntry, ctx: ChainContext): InferenceChainStaleReason | null {
  if (entry.slot === 'confidential') {
    // Pools off, no provider added, or ranked and nobody serves: stale. A list drawn without
    // rankings (the chat chip) or still waiting for this one doesn't mark it; main's plan decides.
    if (!ctx.pools?.providers.some((provider) => provider.added)) return 'pool-no-provider';
    const rankings = ctx.pools.rankings;
    const modelId = entry.modelId?.trim() ?? '';
    if (!rankings || !(modelId in rankings)) return null;
    return rankings[modelId]?.serving.length ? null : 'pool-no-provider';
  }
  if (entry.slot !== 'peer') {
    const slot = ctx.slots[entry.slot];
    return slot?.configured && (entry.modelId?.trim() || slot.modelId) ? null : 'slot-not-configured';
  }
  const circle = ctx.circles.snapshot.circles.find((candidate) => candidate.key === entry.peer?.circleId);
  if (ctx.circles.status !== 'running' || !circle) return 'left-circle';
  const offer = circle.offers.find((candidate) => candidate.identity === entry.peer?.providerId);
  if (!offer || !offer.available) return 'offer-withdrawn';
  if (!offer.models.some((model) => model.id === entry.modelId?.trim())) return 'model-not-offered';
  if (!ctx.circles.providers[entry.peer?.providerId ?? '']?.trusted) return 'provider-untrusted';
  return offer.online ? null : 'provider-offline';
}

/** Why a pool has nobody serving it, and the provider whose tool test the user can run again. */
export interface PoolSkip {
  text: string;
  /** Set when the one thing stopping the pool is a provider's failed tool test. */
  retest?: { providerId: string; name: string };
}

/**
 * Why nobody serves a pool now, as specific as the ranking allows (ADR 0047 §6): no provider,
 * none that carries the model, or what holds back the providers that do. Each provider is held
 * out for its first exclusion, the same one main ranked it by.
 */
export function poolSkip(modelId: string, pools: PoolContext | undefined): PoolSkip {
  const added = pools?.providers.filter((provider) => provider.added) ?? [];
  if (!added.length) return { text: 'No confidential providers added yet' };
  const carriers = added.filter((provider) => provider.models.includes(modelId));
  if (!carriers.length) return { text: 'None of your providers carry this model' };
  const ranking = pools?.rankings?.[modelId];
  const reasonOf = (id: string) => ranking?.excluded.find((excluded) => excluded.providerId === id)?.reason;
  const reasons = carriers.map((provider) => reasonOf(provider.id));
  if (reasons.every((reason) => reason === 'no-tools')) {
    if (carriers.length > 1) return { text: 'Your providers failed their tool tests, so none can run agent chats' };
    const [only] = carriers;
    return {
      text: `${only.name} failed its tool test, so it can’t run agent chats`,
      retest: { providerId: only.id, name: only.name },
    };
  }
  if (carriers.length === 1 && reasons[0]) {
    const [only] = carriers;
    const short: Partial<Record<NonNullable<(typeof reasons)[number]>, string>> = {
      excluded: `${only.name} is excluded for this model in Pool settings`,
      'below-level': `${only.name} runs at level ${only.level}, below your minimum, ${ranking?.floor ?? ''}`,
      precision: `${only.name} runs below your lowest precision`,
      'precision-unstated': `${only.name} doesn’t state its precision`,
      'no-price': `${APP_NAME} has no price for ${only.name}`,
      'no-balance': `${only.name}’s balance is empty`,
      'rate-limited': `${only.name} is rate-limiting your account`,
      'attestation-failed': `${only.name}’s hardware check failed`,
      unhealthy: `${only.name} isn’t answering`,
      'key-unavailable': `${APP_NAME} can’t read ${only.name}’s key`,
    };
    const text = short[reasons[0]];
    if (text) return { text };
  }
  return { text: 'No added provider serves this model now' };
}

/**
 * A pool as a rung: who it would send new chats to and at what cost (spec decision 4). It is
 * skipped when pools are off or a ranking says nobody serves it (ADR 0047 §8). Without a ranking
 * (the chip, the inspector) or while one loads, nothing is known here, so it isn't marked skipped.
 */
function describePool(entry: InferenceChainEntry, ctx: ChainContext, place: ChainPlace): ChainEntryView {
  const { pools } = ctx;
  const modelId = entry.modelId?.trim() ?? '';
  const view = (detail: string, skipped: boolean): ChainEntryView => ({
    entry,
    label: poolLabel(poolModelName(pools?.models, modelId)),
    source: POOL_SOURCE,
    detail,
    skipped,
  });
  if (staleReason(entry, ctx)) {
    // One reason, 'pool-no-provider'; the detail says which of its cases this is.
    if (!pools) return view(`No added provider serves this model now. ${SKIPPED_NOTE[place]}`, true);
    return view(poolSkip(modelId, pools).text, true);
  }
  if (!pools?.rankings) return view('Served by your confidential providers', false);
  if (!(modelId in pools.rankings)) return view('Finding who serves it', false);
  const serving = pools.rankings[modelId]?.serving ?? [];
  const first = serving[0];
  const name = pools.providers.find((provider) => provider.id === first.providerId)?.name ?? first.providerId;
  const count = `${serving.length} provider${serving.length === 1 ? '' : 's'}`;
  return view(`${count} · New chats go to ${name}, about ${formatTurnCost(first.cost)} a turn`, false);
}

/** A pool the user could add, with how many of their providers can serve it now. */
function poolCandidate(model: CanonicalModel, pools: PoolContext): ChainEntryView {
  const entry: InferenceChainEntry = { slot: 'confidential', modelId: model.id };
  const label = poolLabel(poolModelName([model], model.id));
  const serving = pools.rankings?.[model.id]?.serving ?? [];
  const carriers = pools.providers.filter((provider) => provider.added && provider.models.includes(model.id));
  const loading = !pools.rankings || !(model.id in pools.rankings);
  const detail =
    serving.length > 0
      ? `${serving.length} of your providers · from ${formatTurnCost(serving[0].cost)} a turn`
      : carriers.length === 0
        ? 'None of your providers carry it'
        : loading
          ? 'Finding who serves it'
          : 'None of your providers can serve it now';
  return { entry, label, source: POOL_SOURCE, detail, skipped: true };
}

/** The Circle a shared model comes from, its offer there, and the member's name. */
function peerSource(entry: InferenceChainEntry, ctx: ChainContext) {
  const circle = ctx.circles.snapshot.circles.find((candidate) => candidate.key === entry.peer?.circleId);
  const offer = circle?.offers.find((candidate) => candidate.identity === entry.peer?.providerId);
  const member = circle?.members.find((candidate) => candidate.identity === entry.peer?.providerId);
  return { circle, offer, name: offer?.name ?? member?.name ?? 'A member' };
}

/** Who shares a `peer` entry's model, or "A member" when the Circle no longer lists them. */
export function peerMemberName(entry: InferenceChainEntry, ctx: ChainContext): string {
  return peerSource(entry, ctx).name;
}

/** When `first`, nothing comes after the entry, so "skipped" means chats stop (ADR 0036). */
export function describeChainEntry(
  entry: InferenceChainEntry,
  ctx: ChainContext,
  place: ChainPlace = 'fallback'
): ChainEntryView {
  if (entry.slot === 'confidential') return describePool(entry, ctx, place);
  const stale = staleReason(entry, ctx);
  if (entry.slot !== 'peer') {
    const slot = ctx.slots[entry.slot];
    const modelId = entry.modelId?.trim() || slot?.modelId || '';
    const source = entry.slot === 'local' ? `On ${THIS_HOST}` : 'Cloud';
    return {
      entry,
      label: formatInferenceChipTitle(entry.slot, modelId),
      source,
      detail: stale ? 'Not connected. Skipped.' : source,
      skipped: stale !== null,
    };
  }
  const modelId = entry.modelId?.trim() ?? '';
  const { circle, offer, name } = peerSource(entry, ctx);
  const settings = ctx.circles.providers[entry.peer?.providerId ?? ''];
  const label = sharedModelLabel(name, modelId);
  const source = circle ? `Shared in ${circle.name}` : 'Shared model';
  const skip = (why: string): ChainEntryView => ({ entry, label, source, detail: `${source}. ${why}`, skipped: true });
  const note = SKIPPED_NOTE[place];
  const privacy = settings?.private ? 'Can serve private projects' : 'Not for private projects';

  switch (stale) {
    case 'left-circle':
      // One reason for both; the detail tells a stopped Circles from a Circle the user left.
      if (ctx.circles.status !== 'running') return skip(`Circles aren’t connected. ${note}`);
      // Circles has nothing to show for this one: Sharing would open with no panel.
      return { entry, label, source, detail: `You’re no longer in that Circle. ${note} Choose another model.`, skipped: true };
    case 'offer-withdrawn':
      return skip(`${name} isn’t sharing it now. ${note}`);
    case 'model-not-offered':
      return skip(`No longer shared. ${note}`);
    case 'provider-untrusted': {
      const trust: Record<ChainPlace, string> = {
        first: `Trust ${name} in Inference to use it.`,
        fallback: `Skipped until you trust ${name} in Inference.`,
        candidate: `Can’t be used until you trust ${name} in Inference.`,
      };
      return skip(trust[place]);
    }
    case 'provider-offline': {
      const offline: Record<ChainPlace, string> = {
        first: 'Offline now, so chats can’t send.',
        fallback: 'Offline now. Skipped.',
        candidate: 'Offline now, so it can’t be used yet.',
      };
      return { entry, label, source, detail: `${source}. ${offline[place]} ${privacy}.`, skipped: true, offline: true };
    }
    case null: {
      const offered = offer?.models.find((model) => model.id === modelId);
      const tools = place === 'first' && !offered?.tools ? ' Doesn’t support tool calls.' : '';
      return { entry, label, source, detail: `${source}. ${privacy}.${tools}`, skipped: false };
    }
    case 'slot-not-configured':
    case 'pool-no-provider':
      // Slot and pool reasons don't apply to a shared model.
      return skip(note);
  }
}

/**
 * Local is private and cloud slots never are. A shared model is when its provider is marked
 * private (ADR 0033 §4); a pool is when a provider at the private floor serves it, as main
 * judges it (ADR 0047 §8).
 */
export function entryIsPrivate(entry: InferenceChainEntry, ctx: ChainContext): boolean {
  if (entry.slot === 'local') return true;
  if (entry.slot === 'confidential') return ctx.pools?.servesPrivate?.[entry.modelId?.trim() ?? ''] === true;
  return entry.slot === 'peer' && ctx.circles.providers[entry.peer?.providerId ?? '']?.private === true;
}

/**
 * Entries the user could add: the other connected provider, models members share, and a pool
 * for each catalog model when pools are on. One that can't serve yet can still be added: the
 * router skips it until it can (ADR 0039 §3).
 */
export function chainCandidates(
  primary: InferenceChainEntry | null,
  fallbacks: InferenceChainEntry[],
  ctx: ChainContext
): ChainEntryView[] {
  const taken = new Set([...(primary ? [primary] : []), ...fallbacks].map((entry) => entryKey({ ...entry, modelId: '' })));
  const takenExact = new Set([...(primary ? [primary] : []), ...fallbacks].map(entryKey));
  const candidates: ChainEntryView[] = [];
  for (const slot of storedSlotIds().filter(isVisibleChatProvider)) {
    const status = ctx.slots[slot];
    if (!status?.configured || !status.modelId || taken.has(entryKey({ slot }))) continue;
    candidates.push(describeChainEntry({ slot }, ctx, 'candidate'));
  }
  for (const circle of ctx.circles.snapshot.circles) {
    for (const offer of circle.offers) {
      if (offer.isMine) continue;
      for (const model of offer.models) {
        const entry: InferenceChainEntry = {
          slot: 'peer',
          modelId: model.id,
          peer: { circleId: circle.key, providerId: offer.identity },
        };
        if (takenExact.has(entryKey(entry))) continue;
        candidates.push(describeChainEntry(entry, ctx, 'candidate'));
      }
    }
  }
  // Pools come from the catalog: one per model, added or not (spec decision 4).
  const { pools } = ctx;
  for (const model of pools?.models ?? []) {
    if (!pools || takenExact.has(entryKey({ slot: 'confidential', modelId: model.id }))) continue;
    candidates.push(poolCandidate(model, pools));
  }
  return candidates;
}
