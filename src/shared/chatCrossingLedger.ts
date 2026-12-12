/**
 * What left a chat (boundary zones spec decision 10): each edge or outside destination the chat's
 * turns reached, with the kinds of data, a count and the last time. Pure. An entry holds a
 * destination (a URL's host, a label from Boundary's tool table, or the provider that answered),
 * a kind, a zone, a count and a time; nothing from a message, a reply or a tool's other arguments.
 */
import { toolZone, type ToolKind, type Zone } from './boundaryZones';
import type { TurnToolCall } from './boundaryCrossings';
import type { IpcOutcome } from './ipc/result';

export type LedgerKind = Exclude<ToolKind, 'stack' | 'mac'> | 'unknown' | 'words' | 'words-fallback';

export interface LedgerEntry {
  destination: string;
  kind: LedgerKind;
  zone: Exclude<Zone, 'inside'>;
  count: number;
  /** ISO time of the latest turn that sent this kind here. */
  lastAt: string;
}

/** A chat's list as main sends it: the entries, and when main began keeping lists at all. */
export interface ChatCrossingLedger {
  /** Turns before this time weren't counted: the app kept no list then. */
  since: string;
  entries: LedgerEntry[];
}

/** `hermes-chat:get-crossings`: what left one chat. */
export type ChatCrossingsResult = IpcOutcome<{ crossings: ChatCrossingLedger }>;

/** The words of one turn, as main judged the provider that answered it. */
export interface WordsServed {
  destination: string;
  zone: Zone;
  fellBack: boolean;
}

/** Entries kept per chat; the ones used longest ago drop first. */
export const LEDGER_ENTRY_LIMIT = 200;

const ZONES: ReadonlySet<string> = new Set(['edge', 'outside']);
const KINDS: ReadonlySet<string> = new Set([
  'web-search',
  'page-read',
  'browser',
  'commands',
  'image',
  'speech',
  'vision',
  'unknown',
  'words',
  'words-fallback',
]);

/** An MCP tool as `server: tool`; any other name as it is. */
function toolDisplayName(name: string): string {
  const match = /^mcp__([^_].*?)__(.+)$/.exec(name);
  return match ? `${match[1]}: ${match[2]}` : name;
}

function keyOf(entry: Pick<LedgerEntry, 'destination' | 'kind'>): string {
  return `${entry.kind}\u0000${entry.destination}`;
}

function add(
  entries: readonly LedgerEntry[],
  adds: ReadonlyArray<Omit<LedgerEntry, 'lastAt'>>,
  at: string
): LedgerEntry[] {
  if (adds.length === 0) return [...entries];
  const byKey = new Map(entries.map((entry) => [keyOf(entry), { ...entry }]));
  for (const next of adds) {
    const key = keyOf(next);
    const prior = byKey.get(key);
    if (prior) {
      prior.count += next.count;
      if (next.zone === 'outside') prior.zone = 'outside';
      if (at > prior.lastAt) prior.lastAt = at;
    } else {
      byKey.set(key, { ...next, lastAt: at });
    }
  }
  return keep([...byKey.values()]);
}

/** Where entries past the limit are folded, one per kind, so their counts aren't lost. */
export const OTHER_DESTINATIONS = 'Other destinations';
/** Room kept for the folded entries: one per kind. */
const FOLD_ROOM = KINDS.size;

/**
 * At most `LEDGER_ENTRY_LIMIT` entries. Past it, the entries used longest ago are folded into
 * "Other destinations" by kind, keeping their counts and latest time; nothing is dropped.
 */
function keep(entries: LedgerEntry[]): LedgerEntry[] {
  if (entries.length <= LEDGER_ENTRY_LIMIT) return entries;
  const named = entries.filter((entry) => entry.destination !== OTHER_DESTINATIONS);
  const kept = new Set(
    [...named].sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, LEDGER_ENTRY_LIMIT - FOLD_ROOM)
  );
  const folded = new Map<LedgerKind, LedgerEntry>();
  for (const entry of entries) {
    if (kept.has(entry)) continue;
    const prior = folded.get(entry.kind);
    if (!prior) {
      folded.set(entry.kind, { ...entry, destination: OTHER_DESTINATIONS });
      continue;
    }
    prior.count += entry.count;
    if (entry.zone === 'outside') prior.zone = 'outside';
    if (entry.lastAt > prior.lastAt) prior.lastAt = entry.lastAt;
  }
  return [...entries.filter((entry) => kept.has(entry)), ...folded.values()];
}

/**
 * Adds a turn's tool calls. Inside tools are left out. A call's destination is its URL host when
 * the table names a URL argument, else the table's destination; an unknown tool is named by its
 * own name. Nothing else is read from the arguments (through `toolZone`).
 */
export function addToolCalls(entries: readonly LedgerEntry[], calls: readonly TurnToolCall[], at: string): LedgerEntry[] {
  const adds: Array<Omit<LedgerEntry, 'lastAt'>> = [];
  for (const call of calls) {
    const verdict = toolZone(call.name, call.args ?? undefined);
    if (verdict.zone === 'inside' || verdict.kind === 'stack' || verdict.kind === 'mac') continue;
    const destination =
      verdict.kind === 'unknown' ? `Unknown (${toolDisplayName(call.name)})` : (verdict.host ?? verdict.destination);
    adds.push({ destination, kind: verdict.kind, zone: verdict.zone, count: 1 });
  }
  return add(entries, adds, at);
}

/** Adds one turn's words. Words that stayed inside are left out: silence is the inside state. */
export function addWords(entries: readonly LedgerEntry[], words: WordsServed, at: string): LedgerEntry[] {
  if (words.zone === 'inside') return [...entries];
  return add(
    entries,
    [{ destination: words.destination, kind: words.fellBack ? 'words-fallback' : 'words', zone: words.zone, count: 1 }],
    at
  );
}

/** Two chats' lists as one, for a chat whose session id changed. */
export function mergeLedgers(into: readonly LedgerEntry[], from: readonly LedgerEntry[]): LedgerEntry[] {
  let out = [...into];
  for (const entry of from) {
    const { lastAt, ...rest } = entry;
    out = add(out, [rest], lastAt);
  }
  return out;
}

/** Entries read back from the store or IPC, keeping only well-formed ones and only their fields. */
export function ledgerEntriesOf(value: unknown): LedgerEntry[] {
  if (!Array.isArray(value)) return [];
  const out: LedgerEntry[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const e = item as Record<string, unknown>;
    if (typeof e.destination !== 'string' || !e.destination) continue;
    if (typeof e.kind !== 'string' || !KINDS.has(e.kind)) continue;
    if (typeof e.zone !== 'string' || !ZONES.has(e.zone)) continue;
    if (typeof e.count !== 'number' || !Number.isInteger(e.count) || e.count < 1) continue;
    if (typeof e.lastAt !== 'string' || Number.isNaN(Date.parse(e.lastAt))) continue;
    out.push({
      destination: e.destination,
      kind: e.kind as LedgerKind,
      zone: e.zone as LedgerEntry['zone'],
      count: e.count,
      lastAt: e.lastAt,
    });
  }
  return keep(out);
}

const KIND_LABEL: Record<LedgerKind, string> = {
  words: 'Your words and replies',
  'words-fallback': 'Your words and replies, as a fallback',
  'web-search': 'Web searches',
  'page-read': 'Page reads',
  browser: 'Browser actions',
  commands: 'Commands',
  image: 'Image requests',
  speech: 'Speech requests',
  vision: 'Images sent to be read',
  unknown: 'Tool calls',
};

/** One destination in the inspector's list. */
export interface LedgerRow {
  destination: string;
  zone: Exclude<Zone, 'inside'>;
  /** The kinds of data sent there, in the order first recorded. */
  kinds: string[];
  count: number;
  lastAt: string;
}

/**
 * The list grouped by destination: the lowest zone among its kinds, their labels, the total
 * count and the latest time. Outside rows come before edge rows, each newest first.
 */
export function ledgerRows(entries: readonly LedgerEntry[]): LedgerRow[] {
  const byDestination = new Map<string, LedgerRow>();
  for (const entry of entries) {
    const row =
      byDestination.get(entry.destination) ??
      ({ destination: entry.destination, zone: entry.zone, kinds: [], count: 0, lastAt: entry.lastAt } satisfies LedgerRow);
    const label = KIND_LABEL[entry.kind];
    if (!row.kinds.includes(label)) row.kinds.push(label);
    row.count += entry.count;
    if (entry.zone === 'outside') row.zone = 'outside';
    if (entry.lastAt > row.lastAt) row.lastAt = entry.lastAt;
    byDestination.set(entry.destination, row);
  }
  return [...byDestination.values()].sort((a, b) => {
    if (a.zone !== b.zone) return a.zone === 'outside' ? -1 : 1;
    return b.lastAt.localeCompare(a.lastAt);
  });
}
