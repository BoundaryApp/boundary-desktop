import { ADDON_SLUG_PATTERN } from '../../../shared/utils/slug';
import { isOneOf } from '../../../shared/utils/isOneOf';
import { isRecord } from '../../../shared/utils/isRecord';

/**
 * MCP servers an agent's profile gets from the default profile. Boundary creates agent profiles
 * fresh (`clone_from: null`), so they start with none, and the stack's bootstrap only registers
 * servers in the profiles it knows about. Hermes gives a profile's sessions every server in its
 * `mcp_servers`, so copying the entry is all it takes.
 *
 * The owner chose this list. Mail stays out on purpose: it reads their real email. The
 * `boundary` host bridge stays out too; Boundary provisions it per profile with its own tokens.
 */
export const AGENT_MCP_SERVERS = ['opencode', 'searxng', 'todos'] as const;

/**
 * Todo lists' list stores (stack main 13f4732, CR 0051 R1): one `todos-<slug>` server per
 * Vikunja instance, where `todos-main` is this Mac's. Every agent gets each of them.
 */
const TODOS_INSTANCE = new RegExp(`^todos-${ADDON_SLUG_PATTERN}$`);

/** Whether agents get the default profile's server `name`, and lose it when it goes. */
export function isAgentMcpServer(name: string): boolean {
  return isOneOf(AGENT_MCP_SERVERS, name) || TODOS_INSTANCE.test(name);
}

const CODING_TOOLS_SERVER = 'opencode';
/**
 * How often Hermes checks its connection to `opencode-mcp`, in seconds; 5 is the least it takes.
 * Recreating that container ends the connection, and Hermes notices only at the next check. A
 * `coding_start_task` before then ends as `outcome_uncertain` with no task, since Hermes never
 * repeats a call that can write (`tools/mcp/handlers.py`, Hermes v1.0.0, whose default is 180).
 */
export const CODING_TOOLS_KEEPALIVE_S = 5;

function serverMap(config: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const servers = config?.mcp_servers;
  return isRecord(servers) ? servers : null;
}

function hasUrl(entry: unknown): entry is Record<string, unknown> {
  if (!isRecord(entry)) return false;
  const url = entry.url;
  return typeof url === 'string' && url.trim() !== '';
}

/**
 * The agent servers the default profile has (an entry with a url), in name order, as
 * `mcp_servers.<name>` entries to write whole into an agent's profile, so a rotated token or a
 * moved URL follows, with Boundary's keepalive on the coding tools. Entries can carry
 * Authorization headers, so they are never logged.
 */
export function defaultMcpServerEntries(
  defaultConfig: Record<string, unknown> | null | undefined
): Array<[string, Record<string, unknown>]> {
  const servers = serverMap(defaultConfig);
  if (!servers) return [];
  return Object.keys(servers)
    .filter(isAgentMcpServer)
    .sort()
    .flatMap((name): Array<[string, Record<string, unknown>]> => {
      const entry = servers[name];
      if (!hasUrl(entry)) return [];
      return [[`mcp_servers.${name}`, name === CODING_TOOLS_SERVER ? { ...entry, keepalive_interval: CODING_TOOLS_KEEPALIVE_S } : entry]];
    });
}

/** The default profile's `config set` pair for the coding tools' keepalive; none while it has no such server. */
export function codingToolsKeepaliveSets(defaultConfig: Record<string, unknown> | null | undefined): Array<[string, string]> {
  return hasUrl(serverMap(defaultConfig)?.[CODING_TOOLS_SERVER])
    ? [[`mcp_servers.${CODING_TOOLS_SERVER}.keepalive_interval`, String(CODING_TOOLS_KEEPALIVE_S)]]
    : [];
}

/**
 * The agent servers an agent's profile has that the default profile no longer gives (missing, or
 * without a url), as `mcp_servers.<name>` keys to delete: `todos` after the move to list stores,
 * or a `todos-<slug>` whose store was disconnected. Servers that aren't agent servers are the
 * agent's own and stay. Empty when either config is unknown.
 *
 * Matching is by name only: an agent-only `todos-<x>` entry, one the default profile never had,
 * is pruned here as well. Nothing writes those today. Sharing a list store with a Circle (CR 0051
 * R3) will, so it needs an ownership marker on its entries or an exclusion in this filter.
 */
export function staleAgentMcpEntries(
  agentConfig: Record<string, unknown> | null | undefined,
  defaultConfig: Record<string, unknown> | null | undefined
): string[] {
  if (!agentConfig || !defaultConfig) return [];
  const agentServers = serverMap(agentConfig);
  if (!agentServers) return [];
  const kept = serverMap(defaultConfig) ?? {};
  return Object.keys(agentServers)
    .filter((name) => isAgentMcpServer(name) && !hasUrl(kept[name]))
    .sort()
    .map((name) => `mcp_servers.${name}`);
}

/** `${NAME}` and Cursor-style `${env:NAME}`, as Hermes's `_interpolate_env_vars` reads them. */
const ENV_REF = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Names of the `${VAR}`s the entries reference, in order without duplicates. Hermes resolves each
 * from the profile's own `.env` and refuses a server whose url or headers keep one unresolved
 * (`tools/mcp_tool_config.py`, v0.22.7), so an agent's copied entry needs the values too: the
 * stack's 0.3.15 `todos` entry sends `Bearer ${TODOS_KEY}`.
 */
export function mcpEnvRefs(entries: ReadonlyArray<[string, unknown]>): string[] {
  const names = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const m of value.matchAll(ENV_REF)) names.add(m[1]!);
    } else if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(walk);
    }
  };
  for (const [, value] of entries) walk(value);
  return [...names];
}

/**
 * The `${VAR}` names the agent's own copied `todos-<slug>` entries reference (`TODOS_MAIN_KEY`,
 * `TODOS_TEAM_KEY`), for dropping its tokens when Todo lists turns off. Taken from the agent's
 * config rather than its `.env` names or the instance files, which may be gone after a removal,
 * so a name the agent set for its own use stays.
 */
export function listStoreEnvRefs(agentConfig: Record<string, unknown> | null | undefined): string[] {
  const servers = serverMap(agentConfig) ?? {};
  return mcpEnvRefs(Object.entries(servers).filter(([name]) => TODOS_INSTANCE.test(name)));
}

/**
 * What an agent's `.env` needs for its MCP servers: `values`, the default profile's values for the
 * `${VAR}`s of the entries it gets; and `drop`, the names its stale entries referenced that no
 * kept entry (copied or its own) references, such as `TODOS_KEY` after the move to `todos-main`.
 */
export function agentMcpEnvPlan(
  defaultConfig: Record<string, unknown> | null | undefined,
  defaultEnv: Record<string, string>,
  agentConfig: Record<string, unknown> | null | undefined
): { values: Record<string, string>; drop: string[] } {
  const copied = defaultMcpServerEntries(defaultConfig);
  const values = agentEnvValues(defaultEnv, mcpEnvRefs(copied));
  const stale = new Set(staleAgentMcpEntries(agentConfig, defaultConfig));
  if (stale.size === 0) return { values, drop: [] };
  const own = Object.entries(serverMap(agentConfig) ?? {}).map(([name, entry]): [string, unknown] => [`mcp_servers.${name}`, entry]);
  const used = new Set(mcpEnvRefs([...copied, ...own.filter(([key]) => !stale.has(key))]));
  const drop = mcpEnvRefs(own.filter(([key]) => stale.has(key))).filter((name) => !used.has(name) && !(name in values));
  return { values, drop };
}

/**
 * The default profile's values for `names`, leaving out any it doesn't set: an agent then keeps
 * what it has rather than getting an empty value.
 */
export function agentEnvValues(defaultEnv: Record<string, string>, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = defaultEnv[name];
    if (value) out[name] = value;
  }
  return out;
}
