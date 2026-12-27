import { createHash } from 'node:crypto';
import { HOST_TOOLS, type HostToolName } from './toolCatalog';
import { upsertHermesEnvLines } from '../assistant/stackEnv';
import { editProfileEnvs } from '../assistant/hermes/hermesProfilePaths';
import type { StackFiles } from '../stackHost/types';

/**
 * What Boundary writes into Hermes so it can reach the host bridge (ADR 0027 §3), in every
 * profile Boundary writes model settings to: the stack's and the agents'.
 *
 * - Tokens go into each profile's `.env`, which Hermes loads as that profile's secrets. Hermes
 *   resolves `${BOUNDARY_BRIDGE_TOKEN}` in the MCP headers from there, so the MCP token is not
 *   in `config.yaml`, the compose environment or `docker inspect`.
 * - `config.yaml` gets an `mcp_servers.boundary` entry that points at the bridge.
 * - When the user turns the browser on, `browser.cdp_url` refers to the browser token as
 *   `${BOUNDARY_BROWSER_TOKEN}`. Hermes expands it from the profile's own `.env` each time it reads
 *   the browser section, so the token isn't in `config.yaml` either.
 * - `api-server` gets no `browser.cdp_url`: it's the stack's unattended identity (n8n, scripts),
 *   and the browser is signed in to the user's sites.
 */

export const HERMES_BRIDGE_SERVER_KEY = 'boundary';

const SAVE_TOOL: HostToolName = 'write_file';

/**
 * The Save-dialog tool under the name Hermes gives it. Hermes has its own `write_file`, which
 * saves where the agent works, so agents are told this full name and it is pinned
 * (`HERMES_PINNED_TOOLS_KEY`).
 */
export const HERMES_SAVE_TOOL_NAME = `mcp__${HERMES_BRIDGE_SERVER_KEY}__${SAVE_TOOL}`;

/**
 * Full tool names Hermes lists directly instead of behind `tool_search`. The stack's overlay
 * (`patch-tool-search-always-include.py`) reads it; Hermes alone ignores the key.
 */
export const HERMES_PINNED_TOOLS_KEY = 'tools.tool_search.always_include';
const BRIDGE_TOKEN_ENV = 'BOUNDARY_BRIDGE_TOKEN';
const BROWSER_TOKEN_ENV = 'BOUNDARY_BROWSER_TOKEN';
/** Above the bridge's 120 s approval timeout, so a slow approval reaches Hermes as "denied". */
const HERMES_BRIDGE_CALL_TIMEOUT_S = 180;
/**
 * The stack's guidance for an MCP server an app hosts (assistant docs/extending.md): a session
 * counts as healthy after one keepalive, and a parked server is retried this often (the stack's
 * overlay; plain Hermes ignores the key). No `connect_timeout`: Hermes v1.0.0 deprecates it and
 * logs a warning for each entry that sets it (`_warn_deprecated_timing_knobs` in
 * tools/mcp/transport.py), and its default, `_DEFAULT_CONNECT_TIMEOUT` in tools/mcp/models.py, is
 * the 60 s Boundary wrote, so a bridge that's down when Hermes starts is still parked, where a wake
 * can reach it, rather than abandoned. v1.0.0 deprecates `keepalive_interval` too but still
 * honours it, and its default is 180 s, so it stays.
 */
export const HERMES_BRIDGE_KEEPALIVE_S = 15;
export const HERMES_BRIDGE_PARKED_RETRY_S = 15;

/**
 * Fingerprint of the tool list, sent as a header Hermes ignores. Hermes keeps the tool list it
 * fetched when it connected, so a changed catalog has to change its config; that triggers the
 * restart that makes it list the tools again.
 */
const TOOL_CATALOG_HEADER = 'X-Boundary-Tool-Catalog';
export function toolCatalogFingerprint(tools: unknown = HOST_TOOLS): string {
  // The prefix keeps `hermes config set` from reading an all-digit hash as a number.
  return `tools-${createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 12)}`;
}

function hostBridgeMcpUrl(mcpPort: number): string {
  return `http://host.docker.internal:${mcpPort}/mcp`;
}

/** `hermes config set` pairs for one profile. The header keeps `${…}` literally for Hermes. */
export function hostBridgeHermesConfigSets(mcpPort: number): Array<[string, string]> {
  const base = `mcp_servers.${HERMES_BRIDGE_SERVER_KEY}`;
  return [
    [`${base}.url`, hostBridgeMcpUrl(mcpPort)],
    [`${base}.headers.Authorization`, `Bearer \${${BRIDGE_TOKEN_ENV}}`],
    [`${base}.headers.${TOOL_CATALOG_HEADER}`, toolCatalogFingerprint()],
    [`${base}.timeout`, String(HERMES_BRIDGE_CALL_TIMEOUT_S)],
    [`${base}.keepalive_interval`, String(HERMES_BRIDGE_KEEPALIVE_S)],
    [`${base}.parked_retry_interval`, String(HERMES_BRIDGE_PARKED_RETRY_S)],
  ];
}

/** Path Hermes's CDP driver connects to on the browser listener; also how Boundary's URL is recognised. */
const BOUNDARY_CDP_PATH = '/devtools/browser/boundary';

/**
 * `browser.cdp_url` for Boundary's browser. The `/devtools/browser/` path makes Hermes use the URL
 * as-is (no `/json/version` discovery, which the relay doesn't serve). The token rides in the
 * query because the driver can't send headers; Hermes masks CDP query strings in its logs. The
 * token is a reference Hermes expands from the profile's `.env` (base64url, so it needs no
 * escaping in a URL).
 */
export function hostBridgeCdpUrl(browserPort: number): string {
  return `ws://host.docker.internal:${browserPort}${BOUNDARY_CDP_PATH}?token=\${${BROWSER_TOKEN_ENV}}`;
}

/** Profiles that never get Boundary's browser: the stack's unattended identity. */
const PROFILES_WITHOUT_BROWSER = new Set(['api-server']);

/** Whether `profile` may hold Boundary's `browser.cdp_url`. */
export function profileGetsBoundaryBrowser(profile: string): boolean {
  return !PROFILES_WITHOUT_BROWSER.has(profile);
}

export function isBoundaryCdpUrl(value: unknown): boolean {
  return typeof value === 'string' && value.includes(BOUNDARY_CDP_PATH);
}

/**
 * Write both tokens into each profile's `.env`. Profiles whose folder doesn't exist yet are
 * skipped (Hermes creates them at bootstrap). Returns the profiles written and whether any file
 * actually changed.
 */
export async function writeHostBridgeTokensToProfiles(
  files: StackFiles,
  profiles: readonly string[],
  tokens: { mcp: string; browser: string }
): Promise<{ written: string[]; changed: boolean }> {
  return editProfileEnvs(files, profiles, (current) =>
    upsertHermesEnvLines(current, { [BRIDGE_TOKEN_ENV]: tokens.mcp, [BROWSER_TOKEN_ENV]: tokens.browser })
  );
}
