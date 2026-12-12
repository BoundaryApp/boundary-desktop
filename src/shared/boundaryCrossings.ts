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

/** Hosts kept per crossing; the line names at most `HOSTS_SHOWN` of them. */
const HOSTS_KEPT = 20;
const HOSTS_SHOWN = 3;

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

/** An MCP tool as `server: tool`; any other name as it is. */
function toolDisplayName(name: string): string {
  const match = /^mcp__([^_].*?)__(.+)$/.exec(name);
  return match ? `${match[1]}: ${match[2]}` : name;
}

function hostsText(hosts: readonly string[]): string {
  if (hosts.length === 0) return '';
  const shown = hosts.slice(0, HOSTS_SHOWN).join(', ');
  const more = hosts.length - HOSTS_SHOWN;
  return more > 0 ? ` (${shown} and ${more} more)` : ` (${shown})`;
}

function crossingText(crossing: ToolCrossing): string {
  const { count } = crossing;
  if (crossing.kind === 'unknown') {
    return `${count} ${toolDisplayName(crossing.name ?? 'tool')} ${count === 1 ? 'call' : 'calls'} (destination unknown)`;
  }
  const [one, many] = KIND_WORDS[crossing.kind];
  return `${count} ${count === 1 ? one : many}${hostsText(crossing.hosts)}`;
}

/** The lowest zone among the crossings: the line's ring. Null when there are none. */
export function crossingsZone(crossings: readonly ToolCrossing[]): Exclude<Zone, 'inside'> | null {
  if (crossings.length === 0) return null;
  return crossings.some((crossing) => crossing.zone === 'outside') ? 'outside' : 'edge';
}

/**
 * "Left the boundary: 2 web searches, 1 page read (example.com)". Null for a turn that stayed
 * inside: silence is the inside state.
 */
export function crossingLineText(crossings: readonly ToolCrossing[]): string | null {
  const zone = crossingsZone(crossings);
  if (!zone) return null;
  const lead = zone === 'outside' ? 'Left the boundary' : 'Reached the edge';
  return `${lead}: ${crossings.map(crossingText).join(', ')}`;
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
