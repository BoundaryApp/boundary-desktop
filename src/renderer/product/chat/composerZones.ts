/**
 * What the composer's zone line shows (boundary zones spec decisions 3, 4 and 6; ADR 0081): the
 * zone of the route the next message's words take, the first fallback in a lower zone, and the
 * tools Hermes offers the chat, grouped the way the line names them. Pure: callers pass the chat's
 * stack, what the renderer knows about each entry, and the tool names.
 */
import {
  isLowerZone,
  lowerZoneFallback,
  modelRouteZone,
  poolLowestLevel,
  toolZone,
  type ModelRoute,
  type ToolKind,
  type Zone,
  type ZoneVerdict,
} from '../../../shared/boundaryZones';
import type { PoolServedTurn } from '../../../shared/types/inference';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import type { TrustLevel } from '../../../shared/types/confidential';
import { describeChainEntry, type ChainContext } from '../inference/entries';
import { entryRoute } from '../inference/stackRow';
import { THIS_HOST } from '../thisHost';

export interface ZoneContext extends ChainContext {
  /** The lowest level this chat's pools may use: the project floor in a private project, else Pool settings' chat floor. */
  poolFloor: TrustLevel;
}

/** One entry of the chat's stack, with its zone. */
export interface WordsRoute extends ZoneVerdict {
  /** The entry as the chat chip names it. */
  label: string;
  /** Short wording for the line, after the zone: "on this Mac", "OpenRouter". */
  short: string;
  /** A confidential provider's level, shown as its badge. */
  level?: TrustLevel;
}

function modelRoute(
  entry: InferenceChainEntry,
  ctx: ZoneContext,
  servingPool: PoolServedTurn | null
): ModelRoute {
  const modelId = entry.modelId?.trim() ?? '';
  const provider =
    entry.slot === 'confidential' && servingPool && servingPool.modelId === modelId
      ? { name: servingPool.providerName, level: servingPool.level }
      : null;
  return entryRoute(entry, ctx, ctx.poolFloor, provider);
}

const MACHINE_SHORT = {
  'this-mac': `on ${THIS_HOST}`,
  'own-machine': 'on your own machine',
  'other-machine': 'on another machine',
} as const;

function shortFor(route: ModelRoute, level: TrustLevel | undefined): string {
  switch (route.kind) {
    case 'local':
      return MACHINE_SHORT[route.machine];
    case 'cloud':
      return route.name;
    case 'peer':
      return `shared by ${route.member}`;
    case 'pool':
      return route.provider ? `${route.provider.name}, level ${level}` : `a pool at level ${level} or higher`;
  }
}

function wordsRoute(
  entry: InferenceChainEntry,
  ctx: ZoneContext,
  servingPool: PoolServedTurn | null
): WordsRoute {
  const route = modelRoute(entry, ctx, servingPool);
  const verdict = modelRouteZone(route, THIS_HOST);
  // Before the pool has a provider, the level it may fall to (study decision 5).
  const level =
    route.kind === 'pool' ? (route.provider?.level ?? poolLowestLevel(route.floor, route.addedLevels)) : undefined;
  return {
    ...verdict,
    label: describeChainEntry(entry, ctx, 'first').label,
    short: shortFor(route, level),
    ...(level ? { level } : {}),
  };
}

export interface WordsZones {
  /** Where the next message's words go: the first entry the router won't skip. */
  next: WordsRoute;
  /** The first later entry in a lower zone (ADR 0081 §5), or null. */
  fallback: WordsRoute | null;
}

/**
 * The words' route for the next message and the fallback to name. A new turn tries the stack from
 * the top (ADR 0033 §7), so the next message goes to the first entry the router won't skip; a
 * pool there keeps the provider that served the chat's last pool turn (ADR 0047 §8), passed as
 * `servingPool`. Null for an empty stack.
 */
export function wordsZones(
  stack: readonly InferenceChainEntry[],
  ctx: ZoneContext,
  servingPool: PoolServedTurn | null
): WordsZones | null {
  const usable = stack.filter((entry, index) => !describeChainEntry(entry, ctx, index === 0 ? 'first' : 'fallback').skipped);
  const entries = usable.length ? usable : stack.slice(0, 1);
  if (!entries.length) return null;
  const routes = entries.map((entry, index) => wordsRoute(entry, ctx, index === 0 ? servingPool : null));
  const fallbackIndex = lowerZoneFallback(
    routes.map((route) => route.zone),
    0
  );
  return { next: routes[0], fallback: fallbackIndex >= 0 ? routes[fallbackIndex] : null };
}

/** A crossing line for the words: a turn answered in a lower zone than the stack's top. */
export interface WordsCrossing {
  zone: Exclude<Zone, 'inside'>;
  text: string;
}

/**
 * The crossing line for a fallback (study decisions 6 and 7): when the entry that answered is in a
 * lower zone than where the composer line said the words would go, "Local · … couldn’t answer.
 * This reply went to OpenRouter · …: outside". Null when the fallback stayed in the same zone or
 * higher, which keeps the plain fallback marker.
 */
export function wordsFallbackCrossing(
  words: WordsZones | null,
  answered: InferenceChainEntry,
  ctx: ZoneContext,
  /** The answering entry's name when the caller knows it better, as for a shared model. */
  answeredLabel?: string
): WordsCrossing | null {
  if (!words) return null;
  const route = wordsRoute(answered, ctx, null);
  if (route.zone === 'inside' || !isLowerZone(route.zone, words.next.zone)) return null;
  const to = answeredLabel ?? route.label;
  return {
    zone: route.zone,
    text: `${words.next.label} couldn’t answer. This reply went to ${to}: ${zoneName(route.zone).toLowerCase()}`,
  };
}

/** A group of tools the line names once. */
export interface ToolRoute extends ZoneVerdict {
  key: string;
  name: string;
  /** The tool names in the group, as Hermes registers them. */
  tools: string[];
}

const KIND_NAME: Record<Exclude<ToolKind, 'stack' | 'mac'>, string> = {
  'web-search': 'Web search',
  'page-read': 'Page reads',
  browser: 'Browser',
  commands: 'Commands',
  image: 'Image generation',
  speech: 'Speech',
  vision: 'Image reading',
};

const INSIDE_KEY = 'inside';

/** Where an unknown tool's group comes from: its MCP server, or the tool itself. */
function unknownGroup(name: string): { key: string; name: string } {
  const match = /^mcp__(.+?)__/.exec(name);
  return match ? { key: `mcp:${match[1]}`, name: `${match[1]} tools` } : { key: `tool:${name}`, name };
}

function joinUnique(values: string[], separator: string): string {
  return [...new Set(values)].join(separator);
}

/**
 * The chat's tools grouped as the line names them: one group per kind of outside tool, one per
 * MCP server (or tool) Boundary doesn't know (ADR 0081 §6), and every inside tool together.
 * Outside and edge groups come first, in the order their first tool appears.
 */
export function toolRoutes(names: readonly string[]): ToolRoute[] {
  const groups = new Map<string, ToolRoute & { reasons: string[]; destinations: string[] }>();
  for (const name of names) {
    const verdict = toolZone(name, undefined, THIS_HOST);
    const group =
      verdict.zone === 'inside'
        ? { key: INSIDE_KEY, name: 'Other tools' }
        : verdict.kind === 'unknown'
          ? unknownGroup(name)
          : { key: verdict.kind, name: KIND_NAME[verdict.kind as keyof typeof KIND_NAME] ?? name };
    const existing = groups.get(group.key);
    if (existing) {
      existing.tools.push(name);
      existing.destinations.push(verdict.destination);
      existing.reasons.push(verdict.reason);
      if (isLowerZone(verdict.zone, existing.zone)) existing.zone = verdict.zone;
      existing.onThisMac = existing.onThisMac && verdict.onThisMac;
      continue;
    }
    groups.set(group.key, {
      ...group,
      zone: verdict.zone,
      onThisMac: verdict.onThisMac,
      destination: verdict.destination,
      reason: verdict.reason,
      tools: [name],
      destinations: [verdict.destination],
      reasons: [verdict.reason],
    });
  }
  const routes = [...groups.values()].map(({ reasons, destinations, ...route }) => ({
    ...route,
    destination: joinUnique(destinations, '; '),
    reason: joinUnique(reasons, ' '),
  }));
  return [...routes.filter((route) => route.key !== INSIDE_KEY), ...routes.filter((route) => route.key === INSIDE_KEY)];
}

/** One ring and label on the line. */
export interface ZoneLinePart {
  key: string;
  zone: Zone;
  onThisMac: boolean;
  name: string;
  /** After the name: "inside, on this Mac". Empty for the collapsed line. */
  value: string;
}

const ZONE_WORD: Record<Zone, string> = { inside: 'inside', edge: 'at the edge', outside: 'outside' };

export function zoneName(zone: Zone): string {
  return zone === 'inside' ? 'Inside' : zone === 'edge' ? 'At the edge' : 'Outside';
}

const ZONE_ORDER: readonly Zone[] = ['outside', 'edge', 'inside'];

/** How many of the chat's tools are in each zone, counted by tool rather than by group. */
export function toolZoneCounts(tools: readonly ToolRoute[]): Record<Zone, number> {
  const counts: Record<Zone, number> = { inside: 0, edge: 0, outside: 0 };
  for (const route of tools) counts[route.zone] += route.tools.length;
  return counts;
}

/**
 * The line's parts (spec decision 4): one for the words and one summing up the tools ("Tools: 41
 * outside, 12 inside"), whose ring takes the lowest zone among them. The popover lists each group.
 * With every route inside it collapses to one part, **Inside the boundary**. `tools` null means
 * Boundary couldn't read the chat's tools, which counts as outside (ADR 0081 §6), so the line never
 * collapses on a list it doesn't have.
 */
export function zoneLineParts(words: WordsRoute, tools: readonly ToolRoute[] | null): ZoneLinePart[] {
  const counts = toolZoneCounts(tools ?? []);
  if (tools && words.zone === 'inside' && counts.outside + counts.edge === 0) {
    return [{ key: 'all', zone: 'inside', onThisMac: words.onThisMac, name: 'Inside the boundary', value: '' }];
  }
  const wordsPart: ZoneLinePart = {
    key: 'words',
    zone: words.zone,
    onThisMac: words.onThisMac,
    name: 'Words',
    value: `${ZONE_WORD[words.zone]}, ${words.short}`,
  };
  if (tools === null) {
    return [wordsPart, { key: 'tools', zone: 'outside', onThisMac: false, name: 'Tools', value: 'not known' }];
  }
  if (!tools.length) return [wordsPart];
  const lowest = ZONE_ORDER.find((zone) => counts[zone] > 0) ?? 'inside';
  const value = ZONE_ORDER.filter((zone) => counts[zone] > 0)
    .map((zone) => `${counts[zone]} ${ZONE_WORD[zone]}`)
    .join(', ');
  return [
    wordsPart,
    { key: 'tools', zone: lowest, onThisMac: tools.every((route) => route.onThisMac), name: 'Tools', value },
  ];
}
