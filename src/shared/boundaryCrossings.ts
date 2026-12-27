/**
 * Crossing lines (boundary zones study decisions 7 and 8): what one turn's tools sent past the
 * inside, as kinds, counts and hosts. Pure. The only thing read from a tool's arguments is the
 * host of its URL argument, through `toolZone`; nothing else from them reaches a crossing.
 */
import { isLowerZone, toolZone, type ToolKind, type Zone } from './boundaryZones';

/** One kind of data a turn sent out, or one unknown tool. */
export interface ToolCrossing {
  kind: Exclude<ToolKind, 'stack' | 'mac'> | 'unknown';
  /** The tool's name, for an unknown tool only. */
  name?: string;
  zone: Exclude<Zone, 'inside'>;
  count: number;
  /** Destination hosts, from URL arguments only, in first-seen order. */
  hosts: string[];
}

/** A tool call as the turn ran it. `args` is read for its URL host and nothing else. */
export interface TurnToolCall {
  name: string;
  args?: Readonly<Record<string, unknown>> | null;
}

/** Hosts kept per crossing; the line names the first, the details list them all. */
const HOSTS_KEPT = 20;

/** Each edge or outside kind the turn used, in first-use order. Inside tools are left out. */
export function turnCrossings(calls: readonly TurnToolCall[]): ToolCrossing[] {
  const byKey = new Map<string, ToolCrossing>();
  for (const call of calls) {
    const verdict = toolZone(call.name, call.args ?? undefined);
    if (verdict.zone === 'inside' || verdict.kind === 'stack' || verdict.kind === 'mac') continue;
    const key = verdict.kind === 'unknown' ? `unknown:${call.name}` : verdict.kind;
    const crossing =
      byKey.get(key) ??
      ({
        kind: verdict.kind,
        ...(verdict.kind === 'unknown' ? { name: call.name } : {}),
        zone: verdict.zone,
        count: 0,
        hosts: [],
      } satisfies ToolCrossing);
    crossing.count += 1;
    if (isLowerZone(verdict.zone, crossing.zone)) crossing.zone = verdict.zone;
    if (verdict.host && !crossing.hosts.includes(verdict.host) && crossing.hosts.length < HOSTS_KEPT) {
      crossing.hosts.push(verdict.host);
    }
    byKey.set(key, crossing);
  }
  return [...byKey.values()];
}

const KIND_WORDS: Record<Exclude<ToolCrossing['kind'], 'unknown'>, [string, string]> = {
  'web-search': ['web search', 'web searches'],
  'page-read': ['page read', 'page reads'],
  browser: ['browser action', 'browser actions'],
  commands: ['command', 'commands'],
  image: ['image request', 'image requests'],
  speech: ['speech request', 'speech requests'],
  vision: ['image sent to be read', 'images sent to be read'],
};

/** The lowest zone among the crossings: the line's ring. Null when there are none. */
export function crossingsZone(crossings: readonly ToolCrossing[]): Exclude<Zone, 'inside'> | null {
  if (crossings.length === 0) return null;
  return crossings.some((crossing) => crossing.zone === 'outside') ? 'outside' : 'edge';
}

/** One row of a turn's details: a known kind, one MCP server's unknown tools, or the other unknown tools. */
export interface CrossingGroup {
  key: string;
  /** "Web searches", "budget_my_finances", "Tool calls" or a lone unknown tool's name. */
  label: string;
  zone: Exclude<Zone, 'inside'>;
  count: number;
  /** For unknown tools: each tool's name (without its server) and count, in first-use order. */
  tools: { name: string; count: number }[];
  /** For known kinds: destination hosts, in first-seen order. */
  hosts: string[];
  /** True when the group is unknown tools, whose destination Boundary can't tell. */
  unknown: boolean;
  /** Words for the line, given the count: "web search"/"web searches", "budget_my_finances call(s)". */
  words: [string, string];
}

const OTHER_TOOLS = 'unknown:';

/**
 * The turn's crossings as rows, largest first (first use breaks ties). Unknown MCP tools group by
 * server; other unknown tools share one group.
 */
export function crossingGroups(crossings: readonly ToolCrossing[]): CrossingGroup[] {
  const groups = new Map<string, CrossingGroup>();
  for (const crossing of crossings) {
    let key: string;
    let label: string;
    let words: [string, string];
    let toolName: string | null = null;
    if (crossing.kind === 'unknown') {
      const name = crossing.name ?? 'tool';
      const match = /^mcp__([^_].*?)__(.+)$/.exec(name);
      if (match) {
        key = `mcp:${match[1]}`;
        label = match[1];
        words = [`${match[1]} call`, `${match[1]} calls`];
        toolName = match[2];
      } else {
        key = OTHER_TOOLS;
        label = 'Tool calls';
        words = ['tool call', 'tool calls'];
        toolName = name;
      }
    } else {
      key = crossing.kind;
      const [one, many] = KIND_WORDS[crossing.kind];
      label = many.charAt(0).toUpperCase() + many.slice(1);
      words = [one, many];
    }
    const group =
      groups.get(key) ??
      ({ key, label, zone: crossing.zone, count: 0, tools: [], hosts: [], unknown: crossing.kind === 'unknown', words } satisfies CrossingGroup);
    group.count += crossing.count;
    if (isLowerZone(crossing.zone, group.zone)) group.zone = crossing.zone;
    if (toolName !== null) {
      const tool = group.tools.find((t) => t.name === toolName);
      if (tool) tool.count += crossing.count;
      else group.tools.push({ name: toolName, count: crossing.count });
    }
    for (const host of crossing.hosts) {
      if (!group.hosts.includes(host) && group.hosts.length < HOSTS_KEPT) group.hosts.push(host);
    }
    groups.set(key, group);
  }
  // A lone tool among the other unknown tools is named, as the line did before grouping.
  const other = groups.get(OTHER_TOOLS);
  if (other && other.tools.length === 1) {
    const name = other.tools[0].name;
    other.label = name;
    other.words = [`${name} call`, `${name} calls`];
  }
  return [...groups.values()]
    .map((group, order) => ({ group, order }))
    .sort((a, b) => b.group.count - a.group.count || a.order - b.order)
    .map(({ group }) => group);
}

/** Groups the one-line summary names before "and N more". */
const GROUPS_SHOWN = 2;

function groupPhrase(group: CrossingGroup): string {
  const [one, many] = group.words;
  const [host] = group.hosts;
  const hosts = host ? (group.hosts.length > 1 ? ` (${host} and ${group.hosts.length - 1} more)` : ` (${host})`) : '';
  return `${group.count} ${group.count === 1 ? one : many}${hosts}`;
}

/**
 * The turn's crossing line, kept to one line: "Left the boundary: 13 budget_my_finances calls,
 * 4 tool calls and 1 more". Names the two largest groups and counts the calls in the rest. The
 * details popover lists every group. Null for a turn that stayed inside.
 */
export function crossingSummaryText(crossings: readonly ToolCrossing[]): string | null {
  const zone = crossingsZone(crossings);
  if (!zone) return null;
  const lead = zone === 'outside' ? 'Left the boundary' : 'Reached the edge';
  const groups = crossingGroups(crossings);
  const shown = groups.slice(0, GROUPS_SHOWN).map(groupPhrase);
  const rest = groups.slice(GROUPS_SHOWN).reduce((sum, group) => sum + group.count, 0);
  const list = rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
  return `${lead}: ${list}`;
}

const KINDS: ReadonlySet<string> = new Set([...Object.keys(KIND_WORDS), 'unknown']);

/** Crossings read back from stored metadata, keeping only well-formed entries. */
export function crossingsOf(value: unknown): ToolCrossing[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ToolCrossing[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const c = item as Record<string, unknown>;
    if (typeof c.kind !== 'string' || !KINDS.has(c.kind)) continue;
    if (c.zone !== 'edge' && c.zone !== 'outside') continue;
    if (typeof c.count !== 'number' || !Number.isInteger(c.count) || c.count < 1) continue;
    if (c.kind === 'unknown' && typeof c.name !== 'string') continue;
    const hosts = Array.isArray(c.hosts) ? c.hosts.filter((h): h is string => typeof h === 'string') : [];
    out.push({
      kind: c.kind as ToolCrossing['kind'],
      ...(c.kind === 'unknown' ? { name: c.name as string } : {}),
      zone: c.zone,
      count: c.count,
      hosts: hosts.slice(0, HOSTS_KEPT),
    });
  }
  return out.length > 0 ? out : undefined;
}
