/**
 * How a stack row reads (inference stack spec decisions 2, 3 and 9; ADR 0083 §1): the model's
 * name first, its context and whether it takes tools, a pill naming the route with that route's
 * zone (ADR 0081), and the estimated cost of a turn. Pure: callers pass what they already hold.
 */
import { modelRouteZone, type ModelRoute, type Zone } from '../../../shared/boundaryZones';
import { inferenceSlotLabel } from '../../../shared/inferenceDisplay';
import { listedModelPrice } from '../../../shared/modelListingDisplay';
import { turnCost } from '../../../shared/turnCost';
import { DEFAULT_POOL_SETTINGS, type TrustLevel } from '../../../shared/types/confidential';
import type { InferenceChainEntry, InferenceStackEntry } from '../../../shared/types/inferenceChain';
import type { LlmSlotStatus } from '../../../shared/types/onboarding';
import { isLoopbackUrl } from '../../../shared/utils/endpointUrl';
import { formatTokenCount } from '../../../shared/utils/format';
import { formatTurnCost } from './confidentialCopy';
import { peerMemberName, poolModelName, type ChainContext } from './entries';
import { THIS_HOST } from '../thisHost';

/**
 * A local slot runs on this Mac when Boundary's router reaches it on loopback: main's router
 * fetches the slot's stored `endpointUrl` itself (inferenceChainService). Any other host is a
 * machine Boundary can't place, which ADR 0081 §3 counts as another machine until the user can
 * say it's theirs.
 */
function localMachine(local: LlmSlotStatus | undefined): 'this-mac' | 'other-machine' {
  return isLoopbackUrl(local?.endpointUrl) ? 'this-mac' : 'other-machine';
}

/** The added providers that carry a pool's model, less those Pool settings exclude for it. */
function carriers(ctx: ChainContext, modelId: string) {
  const excluded = ctx.pools?.excluded?.[modelId] ?? [];
  return (
    ctx.pools?.providers.filter(
      (provider) => provider.added && provider.models.includes(modelId) && !excluded.includes(provider.id)
    ) ?? []
  );
}

/**
 * The lowest level a pool may use here: the floor its ranking used, else the level's own floor,
 * else Pool settings' default for chats.
 */
function poolFloorFor(ctx: ChainContext, modelId: string): TrustLevel {
  return ctx.pools?.rankings?.[modelId]?.floor ?? ctx.pools?.floor ?? DEFAULT_POOL_SETTINGS.chatFloor;
}

/**
 * An entry's route for `boundaryZones`, the one resolution the row, the composer zone line and the
 * chat chip share. `provider` is the confidential provider answering this chat, once known.
 */
export function entryRoute(
  entry: InferenceChainEntry,
  ctx: ChainContext,
  floor: TrustLevel,
  provider: { name: string; level: TrustLevel } | null = null
): ModelRoute {
  if (entry.slot === 'local') return { kind: 'local', machine: localMachine(ctx.slots.local) };
  if (entry.slot === 'peer') return { kind: 'peer', member: peerMemberName(entry, ctx) };
  if (entry.slot === 'confidential') {
    const modelId = entry.modelId?.trim() ?? '';
    const addedLevels = ctx.pools ? carriers(ctx, modelId).map((candidate) => candidate.level) : undefined;
    return { kind: 'pool', provider, floor, ...(addedLevels ? { addedLevels } : {}) };
  }
  // OpenRouter and every catalog slot run at a company (ADR 0081 §3).
  return { kind: 'cloud', name: inferenceSlotLabel(entry.slot) };
}

export interface RoutePill {
  /** The route's name: "On this Mac", "Confidential · 2 providers", a member's name. */
  label: string;
  zone: Zone;
  onThisMac: boolean;
  /** Who could read it, for the pill's tooltip. */
  reason: string;
  /** The member sharing the model, whose avatar leads the pill. */
  member?: { name: string; identity: string };
}

export interface StackRowView {
  /** The model's name. */
  name: string;
  /** Context length and whether it takes tools, as far as Boundary knows them. */
  meta: string;
  pill: RoutePill;
  /** The estimated cost of a turn, "Free", or null when Boundary has no price for it. */
  cost: string | null;
  /** The same estimate in dollars, for comparing routes; null when `cost` is. */
  turnCost: number | null;
}

/** The estimate's wording; the cost line's tooltip says what a turn is. */
export const TURN_ESTIMATE_NOTE = 'An estimate for one turn: 75,000 tokens in, 60% of them cached, and 2,500 out.';

/** A turn's cost as the row shows it, worded as an estimate. */
export function turnCostText(cost: number): string {
  if (cost === 0) return 'Free';
  if (cost < 0.001) return 'Under $0.001 a turn';
  return `About ${formatTurnCost(cost)} a turn`;
}

const MACHINE_LABEL = { 'this-mac': `On ${THIS_HOST}`, 'other-machine': 'On another machine' } as const;

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The pill's name for a route. */
function routeLabel(entry: InferenceChainEntry, route: ModelRoute, ctx: ChainContext): string {
  switch (route.kind) {
    case 'local':
      return MACHINE_LABEL[route.machine === 'own-machine' ? 'other-machine' : route.machine];
    case 'cloud':
      return route.name;
    case 'peer':
      return route.member;
    case 'pool': {
      const count = carriers(ctx, entry.modelId?.trim() ?? '').length;
      return `Confidential · ${count ? plural(count, 'provider') : 'no providers'}`;
    }
  }
}

/** What Boundary knows about a model: its context length and whether it takes tool calls. */
function modelFacts(
  entry: InferenceChainEntry,
  ctx: ChainContext,
  state: InferenceStackEntry | null
): { context?: number; tools?: boolean } {
  const modelId = entry.modelId?.trim() ?? '';
  if (entry.slot === 'peer') {
    const circle = ctx.circles.snapshot.circles.find((candidate) => candidate.key === entry.peer?.circleId);
    const offered = circle?.offers
      .find((offer) => offer.identity === entry.peer?.providerId)
      ?.models.find((model) => model.id === modelId);
    return { context: state?.contextLength ?? offered?.contextLength, ...(offered ? { tools: offered.tools } : {}) };
  }
  if (entry.slot === 'confidential') {
    const serving = ctx.pools?.rankings?.[modelId]?.serving ?? [];
    // A provider's tool test (ADR 0047 §6): any that passed takes tools; all failing means none do.
    const tested = serving.map(
      (candidate) => ctx.pools?.providers.find((provider) => provider.id === candidate.providerId)?.live?.toolsWork ?? null
    );
    const tools = tested.includes(true) ? true : tested.length && tested.every((works) => works === false) ? false : undefined;
    return { context: state?.contextLength ?? serving[0]?.offer.contextLength, ...(tools === undefined ? {} : { tools }) };
  }
  const listedId = modelId || ctx.slots[entry.slot]?.modelId || '';
  const listed = ctx.listed?.[entry.slot]?.find((model) => model.id === listedId);
  return { context: state?.contextLength ?? listed?.contextLength };
}

function metaLine(facts: { context?: number; tools?: boolean }): string {
  const parts = [
    facts.context ? `${formatTokenCount(facts.context)} context` : 'Context not known',
    ...(facts.tools === undefined ? [] : [facts.tools ? 'Tools' : 'No tools']),
  ];
  return parts.join(' · ');
}

/** The model's name: the catalog's for a pool, the listing's for a slot, else its id. */
function modelName(entry: InferenceChainEntry, ctx: ChainContext): string {
  const modelId = entry.modelId?.trim() ?? '';
  if (entry.slot === 'confidential') return poolModelName(ctx.pools?.models, modelId);
  if (entry.slot === 'peer') return modelId || 'Shared model';
  const id = modelId || ctx.slots[entry.slot]?.modelId || '';
  return ctx.listed?.[entry.slot]?.find((model) => model.id === id)?.displayName || id || 'No model chosen';
}

/**
 * A turn's cost on the route (spec decision 9), or null when the renderer holds no price: a pool's
 * from the provider the router would pick, a slot's from its listing. A member's model has no
 * price; the member's limit isn't sent to the members using it, so nothing is shown.
 */
function routeCost(entry: InferenceChainEntry, ctx: ChainContext): number | null {
  const modelId = entry.modelId?.trim() ?? '';
  if (entry.slot === 'local') return 0;
  if (entry.slot === 'peer') return null;
  if (entry.slot === 'confidential') return ctx.pools?.rankings?.[modelId]?.serving[0]?.cost ?? null;
  const id = modelId || ctx.slots[entry.slot]?.modelId || '';
  const price = listedModelPrice(ctx.listed?.[entry.slot]?.find((model) => model.id === id)?.pricing);
  return price ? turnCost(price) : null;
}

/**
 * How one entry reads as a row: a stack row, or a route the Models tab offers for a model not in
 * the stack yet (spec decisions 6 and 7), which has no state from main (`state` null). The chat
 * chip passes the confidential provider answering the chat, so its pill's zone is the one the
 * composer zone line shows.
 */
export function describeStackRow(
  entry: InferenceChainEntry,
  ctx: ChainContext,
  state: InferenceStackEntry | null,
  provider: { name: string; level: TrustLevel } | null = null
): StackRowView {
  const route = entryRoute(entry, ctx, poolFloorFor(ctx, entry.modelId?.trim() ?? ''), provider);
  const verdict = modelRouteZone(route, THIS_HOST);
  const cost = routeCost(entry, ctx);
  return {
    name: modelName(entry, ctx),
    meta: metaLine(modelFacts(entry, ctx, state)),
    pill: {
      label: routeLabel(entry, route, ctx),
      zone: verdict.zone,
      onThisMac: verdict.onThisMac,
      reason: verdict.reason,
      ...(entry.slot === 'peer' && entry.peer && route.kind === 'peer'
        ? { member: { name: route.member, identity: entry.peer.providerId } }
        : {}),
    },
    cost: cost === null ? null : turnCostText(cost),
    turnCost: cost,
  };
}
