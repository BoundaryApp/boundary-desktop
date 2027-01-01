/**
 * Boundary zones (ADR 0081): who could read what travels on each route out of a chat. Pure:
 * callers pass what they already know about the route, and nothing here reads settings or the
 * network.
 */
import type { HostNoun } from './hostRunLabel';
import { meetsLevel, type TrustLevel } from './types/confidential';
import { APP_NAME } from './buildIdentity';

/** Ranked inside, then edge, then outside (ADR 0081 §1). */
export type Zone = 'inside' | 'edge' | 'outside';

export interface ZoneVerdict {
  zone: Zone;
  /** The data stays on this Mac: the ring's dot. */
  onThisMac: boolean;
  destination: string;
  reason: string;
}

/**
 * Where a local slot's model runs. `other-machine` is any machine the caller can't place on this
 * Mac or on one the user says is theirs (ADR 0081 §3).
 */
export type LocalMachine = 'this-mac' | 'own-machine' | 'other-machine';

/** A chain entry's route for the words, as the caller resolved it. */
export type ModelRoute =
  | { kind: 'local'; machine: LocalMachine }
  /** OpenRouter, a catalog slot (ADR 0074) or any other slot whose model runs at a company. */
  | { kind: 'cloud'; name: string }
  /** A model a Circle member shares (ADR 0034). */
  | { kind: 'peer'; member: string }
  | {
      kind: 'pool';
      /**
       * The provider answering this session, once the pool has resolved (ADR 0047 §7). Null
       * before then.
       */
      provider: { name: string; level: TrustLevel } | null;
      /** The lowest level this chat's pools may use: the chat or project floor. */
      floor: TrustLevel;
      /** Levels of the user's added providers for the pool's model, when known. */
      addedLevels?: readonly TrustLevel[];
    };

const hostTitle = (host: HostNoun): string => host.replace('this', 'This');

const ZONE_RANK: Record<Zone, number> = { inside: 3, edge: 2, outside: 1 };
const LEVEL_ORDER: readonly TrustLevel[] = ['C', 'B', 'A'];

/** True when `zone` is further out than `than`. */
export function isLowerZone(zone: Zone, than: Zone): boolean {
  return ZONE_RANK[zone] < ZONE_RANK[than];
}

/** A confidential provider's zone by its level (ADR 0047 §6, ADR 0081 §3). */
export function zoneForLevel(level: TrustLevel): Zone {
  if (level === 'A') return 'inside';
  if (level === 'B') return 'edge';
  return 'outside';
}

const LEVEL_REASON: Record<TrustLevel, string> = {
  A: `Level A: ${APP_NAME} checks the hardware and the code it runs, so nobody can read it on the way or where it lands.`,
  B: `Level B: ${APP_NAME} checks the hardware but not the code in it, so nobody can read it if the provider runs what it says.`,
  C: `Level C: ${APP_NAME} can’t check that the provider is unable to read it.`,
};

/**
 * The lowest level a pool may use before it has a provider (study decision 5): the lowest added
 * provider level that meets the floor, or the floor when none is known.
 */
export function poolLowestLevel(floor: TrustLevel, addedLevels?: readonly TrustLevel[]): TrustLevel {
  const allowed = (addedLevels ?? []).filter((level) => meetsLevel(level, floor));
  return LEVEL_ORDER.find((level) => allowed.includes(level)) ?? floor;
}

/** `host` names the computer Boundary runs on; callers off macOS pass their own. */
export function modelRouteZone(route: ModelRoute, host: HostNoun = 'this Mac'): ZoneVerdict {
  switch (route.kind) {
    case 'local':
      if (route.machine === 'this-mac') {
        return { zone: 'inside', onThisMac: true, destination: hostTitle(host), reason: `The model runs on ${host}.` };
      }
      if (route.machine === 'own-machine') {
        return {
          zone: 'inside',
          onThisMac: false,
          destination: 'Your own machine',
          reason: 'The model runs on a machine you said is yours.',
        };
      }
      return {
        zone: 'outside',
        onThisMac: false,
        destination: 'Another machine',
        reason: `The model runs on a machine ${APP_NAME} can’t confirm is yours, so its operator could read it.`,
      };
    case 'cloud':
      return {
        zone: 'outside',
        onThisMac: false,
        destination: route.name,
        reason: `${route.name} can read what it receives.`,
      };
    case 'peer':
      return {
        zone: 'outside',
        onThisMac: false,
        destination: route.member,
        reason: `${route.member} shares this model from their own computer and can read what it receives.`,
      };
    case 'pool': {
      if (route.provider) {
        return {
          zone: zoneForLevel(route.provider.level),
          onThisMac: false,
          destination: route.provider.name,
          reason: LEVEL_REASON[route.provider.level],
        };
      }
      const level = poolLowestLevel(route.floor, route.addedLevels);
      return {
        zone: zoneForLevel(level),
        onThisMac: false,
        destination: 'A confidential provider',
        reason: `No provider is chosen yet, so this shows the lowest level the pool may use. ${LEVEL_REASON[level]}`,
      };
    }
  }
}

/**
 * The first entry after `answering` whose zone is lower than the answering entry's, or -1
 * (ADR 0081 §5). `zones` follows the chain's order.
 */
export function lowerZoneFallback(zones: readonly Zone[], answering: number): number {
  const current = zones[answering];
  if (current === undefined) return -1;
  for (let index = answering + 1; index < zones.length; index += 1) {
    if (isLowerZone(zones[index], current)) return index;
  }
  return -1;
}

/** How a crossing line words a tool's data (ADR 0081 §8). */
export type ToolKind =
  | 'stack'
  | 'mac'
  | 'web-search'
  | 'page-read'
  | 'browser'
  | 'commands'
  | 'image'
  | 'speech'
  | 'vision';

/** The kinds that can reach past the inside: every tool kind but the stack's and this computer's. */
export type CrossingKind = Exclude<ToolKind, 'stack' | 'mac'> | 'unknown';

interface ToolEntry {
  kind: ToolKind;
  zone: Zone;
  destination: string;
  reason: string;
  /** The argument holding the URL whose host is the destination. */
  urlArg?: string;
}

export interface ToolVerdict extends ZoneVerdict {
  name: string;
  kind: ToolKind | 'unknown';
  /** The destination's host, from the URL argument only; never other arguments. */
  host: string | null;
}

const hostToolReason = (host: HostNoun): string => `${APP_NAME} runs this tool on ${host}.`;
const STACK: Omit<ToolEntry, 'kind'> = {
  zone: 'inside',
  destination: 'Your stack',
  reason: 'This tool reads and writes inside your stack.',
};
/** `toolZone` words these two for the caller's host. */
const MAC: Omit<ToolEntry, 'kind'> = {
  zone: 'inside',
  destination: hostTitle('this Mac'),
  reason: hostToolReason('this Mac'),
};
const PAGE_READ: ToolEntry = {
  kind: 'page-read',
  zone: 'outside',
  destination: 'The page’s site',
  reason: 'The site sees the request for its page.',
  urlArg: 'url',
};
const SEARCH_GATE: ToolEntry = {
  kind: 'web-search',
  zone: 'outside',
  destination: 'Search engines, through your search gate',
  reason: 'The search engine sees each query.',
};
const HERMES_WEB: ToolEntry = {
  kind: 'web-search',
  zone: 'outside',
  destination: 'Web search services',
  reason: 'The service sees each query and page it fetches.',
};
const BROWSER: ToolEntry = {
  kind: 'browser',
  zone: 'outside',
  destination: 'The sites the agent opens',
  reason: 'Each site sees what the agent types or sends to it.',
};
const COMMANDS: ToolEntry = {
  kind: 'commands',
  zone: 'outside',
  destination: 'Wherever a command sends it',
  reason: `A command can reach the internet, and ${APP_NAME} can’t tell where from the command.`,
};

const KANBAN_INSIDE = [
  'kanban_show',
  'kanban_list',
  'kanban_complete',
  'kanban_block',
  'kanban_request_review',
  'kanban_request_changes',
  'kanban_heartbeat',
  'kanban_comment',
  'kanban_create',
  'kanban_link',
  'kanban_unblock',
  'kanban_update',
  'kanban_archive',
  'kanban_attach',
  'kanban_attachments',
] as const;

/**
 * Tool names as Hermes registers them (MCP tools as `mcp__<server>__<tool>`). An inside entry
 * needs its destination confirmed in the tool's source (ADR 0081 §6); see the ADR's first table.
 */
const TOOL_TABLE: Readonly<Record<string, ToolEntry>> = {
  read_file: { kind: 'stack', ...STACK },
  write_file: { kind: 'stack', ...STACK },
  patch: { kind: 'stack', ...STACK },
  search_files: { kind: 'stack', ...STACK },
  clarify: { kind: 'stack', ...STACK },
  todo_list: { kind: 'stack', ...STACK },
  memory: { kind: 'stack', ...STACK },
  session_search: { kind: 'stack', ...STACK },
  skills_list: { kind: 'stack', ...STACK },
  skill_view: { kind: 'stack', ...STACK },
  skill_manage: { kind: 'stack', ...STACK },
  cronjob_manage: { kind: 'stack', ...STACK },
  ...Object.fromEntries(KANBAN_INSIDE.map((name) => [name, { kind: 'stack', ...STACK } satisfies ToolEntry])),
  kanban_attach_url: PAGE_READ,

  mcp__boundary__read_file: { kind: 'mac', ...MAC },
  mcp__boundary__write_file: { kind: 'mac', ...MAC },
  mcp__boundary__pick_files: { kind: 'mac', ...MAC },
  mcp__boundary__clipboard_read: { kind: 'mac', ...MAC },
  mcp__boundary__clipboard_write: { kind: 'mac', ...MAC },
  mcp__boundary__desktop_notification: { kind: 'mac', ...MAC },
  mcp__boundary__get_app_status: { kind: 'mac', ...MAC },
  mcp__boundary__get_recent_problems: { kind: 'mac', ...MAC },
  mcp__boundary__propose_plan: { kind: 'mac', ...MAC },
  mcp__boundary__finish_step: { kind: 'mac', ...MAC },
  mcp__boundary__open_url: {
    ...PAGE_READ,
    reason: 'The page opens in your browser, and its site sees the visit.',
  },
  mcp__boundary__host_run: COMMANDS,

  mcp__searxng__searxng_web_search: SEARCH_GATE,
  mcp__searxng__searxng_search_suggestions: SEARCH_GATE,
  mcp__searxng__web_url_read: PAGE_READ,
  web_search: HERMES_WEB,
  web_extract: HERMES_WEB,

  browser_exec: BROWSER,
  browser_cdp: BROWSER,
  browser_dialog: BROWSER,
  browser_vault: BROWSER,

  terminal: COMMANDS,
  process_manage: COMMANDS,
  execute_code: COMMANDS,

  image_generate: {
    kind: 'image',
    zone: 'outside',
    destination: 'An image generation service',
    reason: 'The service sees the prompt for each image.',
  },
  text_to_speech: {
    kind: 'speech',
    zone: 'outside',
    destination: 'A speech service',
    reason: 'The service sees the text it reads aloud.',
  },
  vision_analyze: {
    kind: 'vision',
    zone: 'outside',
    destination: 'The chat’s model, or an image service',
    reason:
      'When the chat’s model can’t read images, Hermes can send the image to OpenRouter, Nous Portal or DeepInfra.',
  },
};

export const UNKNOWN_TOOL_REASON = `${APP_NAME} doesn’t know where this tool sends data.`;

/** The http(s) URL's host, or null. Nothing else from the arguments is read. */
function hostFrom(args: Readonly<Record<string, unknown>> | undefined, urlArg: string | undefined): string | null {
  if (!urlArg) return null;
  const value = args?.[urlArg];
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname || null;
  } catch {
    return null;
  }
}

/** A tool's zone and destination; a name missing from the table is outside (ADR 0081 §6). */
export function toolZone(
  name: string,
  args?: Readonly<Record<string, unknown>>,
  host: HostNoun = 'this Mac'
): ToolVerdict {
  const entry = Object.hasOwn(TOOL_TABLE, name) ? TOOL_TABLE[name] : undefined;
  if (!entry) {
    return {
      name,
      kind: 'unknown',
      zone: 'outside',
      onThisMac: false,
      destination: 'Unknown',
      reason: UNKNOWN_TOOL_REASON,
      host: null,
    };
  }
  return {
    name,
    kind: entry.kind,
    zone: entry.zone,
    onThisMac: entry.kind === 'mac',
    destination: entry.kind === 'mac' ? hostTitle(host) : entry.destination,
    reason: entry.kind === 'mac' ? hostToolReason(host) : entry.reason,
    host: hostFrom(args, entry.urlArg),
  };
}

export interface CrossingVerdict extends ToolVerdict {
  kind: CrossingKind;
  zone: Exclude<Zone, 'inside'>;
}

/** The verdict of a call that reached past the inside; null for one that stayed in. */
export function crossingVerdict(
  name: string,
  args?: Readonly<Record<string, unknown>> | null
): CrossingVerdict | null {
  const verdict = toolZone(name, args ?? undefined);
  const { kind, zone } = verdict;
  if (zone === 'inside' || kind === 'stack' || kind === 'mac') return null;
  return { ...verdict, kind, zone };
}

/** The server and tool in an MCP tool's name, `mcp__<server>__<tool>`; null for any other name. */
export function mcpToolParts(name: string): { server: string; tool: string } | null {
  const match = /^mcp__([^_].*?)__(.+)$/.exec(name);
  return match ? { server: match[1], tool: match[2] } : null;
}

/** Whether the table has this exact name, so it is one Boundary wrote down and not one a person chose. */
export function isKnownTool(name: string): boolean {
  return Object.hasOwn(TOOL_TABLE, name);
}

/** Every tool name the table knows, for tests and the help page. */
export function knownToolNames(): string[] {
  return Object.keys(TOOL_TABLE);
}
