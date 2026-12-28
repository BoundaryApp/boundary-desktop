/**
 * The Models tab's list (inference stack spec decisions 6 and 7): every model the user can add,
 * once per model, with each route that reaches it. Routes come from each connected account's
 * models, each model a member shares and each confidential catalog model, and read as stack rows
 * do (`describeStackRow`).
 *
 * A route joins a model when its model id is the same string, or when the confidential catalog
 * lists that id as an alias of the model (ADR 0083 decision 4). A confidential route's id is the
 * catalog's canonical id. No aliases are guessed, so an unlisted id stays its own model.
 */
import { storedSlotIds } from '../../../shared/inferenceSlots';
import { isVisibleChatProvider } from '../../../shared/inferenceDisplay';
import type { Zone } from '../../../shared/boundaryZones';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import { describeChainEntry, entryKey, peerMemberName, staleReason, type ChainContext } from './entries';
import { replaceEntry, resolvedEntryKey } from './stack';
import { describeStackRow, type StackRowView } from './stackRow';

/** Where a route goes, for the filter chips: On this Mac, Confidential, Circles, Cloud. */
export type RouteKind = 'local' | 'confidential' | 'peer' | 'cloud';

export interface ModelRouteOption {
  entry: InferenceChainEntry;
  key: string;
  /** The id this route uses for the model, which can be an alias of the row's. */
  modelId: string;
  kind: RouteKind;
  /** How the route reads: its pill, the cost of a turn and the model's facts on this route. */
  row: StackRowView;
  /** The router would use it now. */
  usable: boolean;
  /** Why it can't serve yet, when it can't. */
  detail: string | null;
  /** Why it can't be added at all: a member the user doesn't trust yet. */
  blocked: string | null;
  inStack: boolean;
}

export interface ModelOption {
  /** The model's id: the catalog's canonical id, or the id its routes share. */
  id: string;
  name: string;
  /** Context length and tools, from the first route that knows its context. */
  meta: string;
  routes: ModelRouteOption[];
  inStack: boolean;
}

function routeKind(entry: InferenceChainEntry): RouteKind {
  if (entry.slot === 'local' || entry.slot === 'confidential' || entry.slot === 'peer') return entry.slot;
  return 'cloud';
}

/** The model id an entry names: its own, or for a slot entry without one, the slot's model. */
function modelIdOf(entry: InferenceChainEntry, ctx: ChainContext): string {
  const own = entry.modelId?.trim() ?? '';
  if (own || entry.slot === 'peer' || entry.slot === 'confidential') return own;
  return ctx.slots[entry.slot]?.modelId?.trim() ?? '';
}

/**
 * Every route the user could put in a stack, in the stack or not. A connected account gives its
 * own model as `{ slot }`, which follows that model when it changes, and every other model its
 * listing returns as `{ slot, modelId }`.
 */
function allRoutes(ctx: ChainContext): InferenceChainEntry[] {
  const routes: InferenceChainEntry[] = [];
  for (const slot of storedSlotIds().filter(isVisibleChatProvider)) {
    const status = ctx.slots[slot];
    if (!status?.configured || !status.modelId) continue;
    routes.push({ slot });
    const own = status.modelId.trim();
    const seen = new Set([own]);
    for (const model of slot === 'local' ? [] : (ctx.listed?.[slot] ?? [])) {
      const modelId = model.id.trim();
      if (!modelId || seen.has(modelId)) continue;
      seen.add(modelId);
      routes.push({ slot, modelId });
    }
  }
  for (const circle of ctx.circles.snapshot.circles) {
    for (const offer of circle.offers) {
      if (offer.isMine) continue;
      for (const model of offer.models) {
        routes.push({ slot: 'peer', modelId: model.id, peer: { circleId: circle.key, providerId: offer.identity } });
      }
    }
  }
  for (const model of ctx.pools?.models ?? []) routes.push({ slot: 'confidential', modelId: model.id });
  return routes;
}

/**
 * Whether two entries are the same route: the same slot and model, a slot entry with no model
 * standing for the account's own model.
 */
function sameRoute(a: InferenceChainEntry, b: InferenceChainEntry, ctx: ChainContext): boolean {
  return resolvedEntryKey(a, ctx.slots) === resolvedEntryKey(b, ctx.slots);
}

function holds(list: readonly InferenceChainEntry[], route: InferenceChainEntry, ctx: ChainContext): boolean {
  return list.some((entry) => sameRoute(entry, route, ctx));
}

/** The user has to trust a member before their model can go in a stack, as Sharing required. */
function blockedReason(entry: InferenceChainEntry, ctx: ChainContext): string | null {
  if (entry.slot !== 'peer' || ctx.circles.providers[entry.peer?.providerId ?? '']?.trusted) return null;
  return `Trust ${peerMemberName(entry, ctx)} on the Sharing tab first`;
}

/** Each alias's canonical id, from the catalog. */
function canonicalIds(ctx: ChainContext): Map<string, string> {
  return new Map((ctx.pools?.models ?? []).flatMap((model) => (model.aliases ?? []).map((alias): [string, string] => [alias, model.id])));
}

/** The models the user can add, each once, sorted by name. */
export function modelOptions(list: readonly InferenceChainEntry[], ctx: ChainContext): ModelOption[] {
  const byId = new Map<string, ModelOption>();
  const canonical = canonicalIds(ctx);
  for (const entry of allRoutes(ctx)) {
    const modelId = modelIdOf(entry, ctx);
    const id = canonical.get(modelId) ?? modelId;
    const row = describeStackRow(entry, ctx, null);
    const stale = staleReason(entry, ctx);
    const blocked = blockedReason(entry, ctx);
    const route: ModelRouteOption = {
      entry,
      key: entryKey(entry),
      modelId,
      kind: routeKind(entry),
      row,
      usable: stale === null && blocked === null,
      detail: stale === null ? null : describeChainEntry(entry, ctx, 'candidate').detail,
      blocked,
      inStack: holds(list, entry, ctx),
    };
    const known = byId.get(id);
    if (known) {
      known.routes.push(route);
      known.inStack ||= route.inStack;
      // A confidential route carries the catalog's name, which wins over a listing's or an id.
      if (route.kind === 'confidential') known.name = row.name;
      if (known.meta.startsWith('Context not known')) known.meta = row.meta;
    } else {
      byId.set(id, { id, name: row.name, meta: row.meta, routes: [route], inStack: route.inStack });
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The model with this id, else the one with a route that uses it, such as a member's id for an aliased model. */
export function findModel(models: readonly ModelOption[], id: string | null): ModelOption | null {
  if (id === null) return null;
  return models.find((model) => model.id === id) ?? models.find((model) => model.routes.some((route) => route.modelId === id)) ?? null;
}

const ZONE_RANK: Record<Zone, number> = { inside: 0, edge: 1, outside: 2 };

/** Most inward first, then the cheaper; a route with no known price after one with a price. */
function inwardThenCheaper(a: ModelRouteOption, b: ModelRouteOption): number {
  const zone = ZONE_RANK[a.row.pill.zone] - ZONE_RANK[b.row.pill.zone];
  if (zone !== 0) return zone;
  return (a.row.turnCost ?? Number.POSITIVE_INFINITY) - (b.row.turnCost ?? Number.POSITIVE_INFINITY);
}

/**
 * The route the panel recommends (spec decision 7): the most inward one the user can use now,
 * ties going to the cheaper one. Null when none can be used now.
 */
export function recommendedRoute(model: ModelOption): ModelRouteOption | null {
  return [...model.routes].filter((route) => route.usable).sort(inwardThenCheaper)[0] ?? null;
}

/**
 * The route selected when the panel opens: the recommended one, else the most inward route not
 * in the stack that can be added, else the first.
 */
export function initialRoute(model: ModelOption): ModelRouteOption {
  const addable = model.routes.filter((route) => !route.inStack && route.blocked === null).sort(inwardThenCheaper);
  return recommendedRoute(model) ?? addable[0] ?? model.routes[0]!;
}

/**
 * The other routes to a stack entry's model (spec decision 8), from `modelOptions`. Empty when
 * the entry's route isn't listed or its model has no other route.
 */
export function alsoAvailable(
  models: readonly ModelOption[],
  entry: InferenceChainEntry,
  ctx: ChainContext
): ModelRouteOption[] {
  const model = models.find((candidate) => candidate.routes.some((route) => sameRoute(entry, route.entry, ctx)));
  return model?.routes.filter((route) => !sameRoute(entry, route.entry, ctx)) ?? [];
}

/**
 * Why the entry at `index` can't change to `route`, or null when it can: a member not trusted
 * yet, a route already in the stack, or the level's own rule for the list it would make.
 */
export function switchRefusal(
  route: ModelRouteOption,
  list: InferenceChainEntry[],
  index: number,
  refuses: (next: InferenceChainEntry[]) => string | null = () => null
): string | null {
  if (route.blocked) return route.blocked;
  if (route.inStack) return 'Already in your stack';
  return refuses(replaceEntry(list, index, route.entry));
}

export type ModelFilter = 'all' | RouteKind;

/** The models a filter chip and a search leave: any route of the kind, a name or a route's id holding the text. */
export function filterModels(models: readonly ModelOption[], filter: ModelFilter, query: string): ModelOption[] {
  const text = query.trim().toLowerCase();
  return models.filter(
    (model) =>
      (filter === 'all' || model.routes.some((route) => route.kind === filter)) &&
      (!text ||
        [model.name, model.id, ...model.routes.map((route) => route.modelId)].some((value) => value.toLowerCase().includes(text)))
  );
}
