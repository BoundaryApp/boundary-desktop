import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadYaml } from '../loadYaml';
import { HERMES_PINNED_TOOLS_KEY, isBoundaryCdpUrl } from '../hostBridge/hermesProvision';
import { hermesProfileConfigRel } from './hermes/hermesProfilePaths';
import type { StackFiles } from '../stackHost/types';
import { isRecord } from '../../../shared/utils/isRecord';

/**
 * Boundary's one path for writing Hermes profile settings. Boundary works out what each profile
 * should hold, compares that with the profile's `config.yaml` on the host (the stack bind-mounts
 * data/hermes into the container), and writes only what differs: every profile in one
 * `compose exec hermes python3 -` run, as the stack's scripts/model-use.sh does, rather than
 * one `hermes config set` process (about a second of CLI start-up) per key.
 *
 * The plan goes to Python on stdin ahead of the program, so no value (an MCP entry's
 * Authorization header, the browser token in `browser.cdp_url`) reaches argv, the environment
 * or `docker inspect`.
 */

/** What one profile ('' is the default one) should hold. */
export interface DesiredHermesProfile {
  profile: string;
  /** Written when the profile's value differs. */
  set: Array<[string, string]>;
  /** Written only when the profile has no value: a profile's own max_tokens is kept. */
  setIfUnset?: Array<[string, string]>;
  /** Mappings or lists, each written whole so a rotated header or moved URL follows. */
  entries?: Array<[string, unknown]>;
  /** Lists that must contain a value; other items are kept (`skills.external_dirs`). */
  listIncludes?: Array<[string, string]>;
  /** `browser.cdp_url`: Boundary's URL, or '' to clear Boundary's URL. Someone else's is kept. */
  browserCdpUrl?: string;
  /** Dotted keys to delete, such as an agent's `mcp_servers.todos` the default profile no longer has. */
  removeEntries?: string[];
}

/** The writes one profile needs. */
export interface HermesProfileWrites {
  profile: string;
  /** Through Hermes's own `set_config_value`, which `hermes config set` uses. */
  set: Array<[string, string]>;
  entries: Array<[string, unknown]>;
  /**
   * For each list in `entries`, the values it must contain. The program adds these to the list it
   * finds in the file, so names the stack added since the plan, or a config only the container
   * can read, are kept. `entries` holds the whole list the plan expects.
   */
  listIncludes?: Array<[string, string[]]>;
  /** Dotted keys the profile has that the program deletes, before it writes `entries`. */
  remove: string[];
}

/**
 * Keys Hermes reads on every use rather than at start-up, so changing them needs no restart.
 * Hermes reads `cdp_url` on every browser call (ADR 0027 §4), and `skills.write_approval` on
 * every skill write (`write_approval_enabled` calls `load_config()`, cached by file signature).
 */
const HERMES_LIVE_KEYS = new Set(['browser.cdp_url', 'skills.write_approval']);

/**
 * Mapping entries Hermes reads on every request. `providers.boundary-chain` only names the session
 * header: `build_api_kwargs` looks it up through `get_custom_provider_session_affinity_header`,
 * which loads config.yaml by file signature, so adding or dropping a fallback needs no restart
 * (ADR 0033 §9).
 */
const HERMES_LIVE_ENTRIES = new Set([
  'providers.boundary-chain',
  // Read when a session's prompt is first built (agent/system_prompt.py `_auto_load_parts`), through
  // config caches keyed by the file's signature, so new sessions see a change (ADR 0075).
  'skills.auto_load',
  'skills.external_dirs',
  // Part of each new session's tool list, whose cache is keyed by the config file's version
  // (tools/schemas.py `_tool_defs_cache_key`). A session already open keeps its list.
  HERMES_PINNED_TOOLS_KEY,
]);

/**
 * A profile's parsed `config.yaml`: `{}` when the folder exists without one, `null` when it
 * can't be read or parsed, `undefined` when the profile's folder doesn't exist.
 */
export async function readHermesProfileConfig(
  files: StackFiles,
  profile: string
): Promise<Record<string, unknown> | null | undefined> {
  const configRel = hermesProfileConfigRel(profile);
  if (!(await files.exists('data', path.posix.dirname(configRel)))) return undefined;
  let text: string | null;
  try {
    text = await files.readText('data', configRel);
  } catch {
    return null;
  }
  if (text === null) return {};
  try {
    const parsed = loadYaml(text);
    if (parsed === undefined || parsed === null) return {};
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A value that is only `${NAME}`: how Hermes (v0.3.18 stack) stores a credential it moved to the
 * profile's `.env`. `hermes config set model.api_key X` saves X as HERMES_MODEL_API_KEY in `.env`
 * and writes `${HERMES_MODEL_API_KEY}` into config.yaml (hermes_cli/config_secret_refs.py), and
 * `save_config` keeps the reference. Same pattern as that file's `_ENV_REF_ONLY_RE`.
 */
const ENV_REF_ONLY = /^\$\{([^}]+)\}$/;

function envRefName(value: unknown): string | undefined {
  return typeof value === 'string' ? ENV_REF_ONLY.exec(value.trim())?.[1] : undefined;
}

/** The `.env` names a profile's stored values reference at the scalar keys `desired` writes. */
export function hermesEnvRefNames(desired: DesiredHermesProfile, current: Record<string, unknown> | null): string[] {
  if (current === null) return [];
  const keys = desired.set.map(([key]) => key);
  if (desired.browserCdpUrl) keys.push('browser.cdp_url');
  const names = keys.map((key) => envRefName(valueAt(current, key))).filter((name) => name !== undefined);
  return [...new Set(names)];
}

function valueAt(config: Record<string, unknown>, key: string): unknown {
  let node: unknown = config;
  for (const part of key.split('.')) {
    if (!isRecord(node)) return undefined;
    node = node[part];
  }
  return node;
}

/** `hermes config set` turns "180" into 180 and "true" into true, so compare as text. */
function sameScalar(current: unknown, desired: string): boolean {
  if (current === undefined || current === null || typeof current === 'object') return false;
  return String(current) === desired;
}

/**
 * The writes that bring `current` to `desired`. An unreadable config (`null`) gets every
 * `set` and entry, but no `setIfUnset` (it may have its own value) and no clear of
 * `browser.cdp_url` (it may not be Boundary's).
 */
export function planHermesProfileWrites(
  desired: DesiredHermesProfile,
  current: Record<string, unknown> | null,
  /** The profile's `.env`, for values stored as `${NAME}` (hermesEnvRefNames says when it's needed). */
  env: Readonly<Record<string, string>> = {}
): HermesProfileWrites {
  const set: Array<[string, string]> = [];
  const differs = (key: string, value: string) => {
    if (current === null) return true;
    const stored = valueAt(current, key);
    if (sameScalar(stored, value)) return false;
    // Hermes keeps a secret as `${NAME}` with the value in `.env`: compare that value. A name
    // `.env` lacks, or a different value there, still gets the key written.
    const ref = envRefName(stored);
    return ref === undefined || env[ref] !== value;
  };
  for (const [key, value] of desired.set) {
    if (differs(key, value)) set.push([key, value]);
  }
  for (const [key, value] of desired.setIfUnset ?? []) {
    if (current !== null && valueAt(current, key) == null) set.push([key, value]);
  }
  if (desired.browserCdpUrl !== undefined) {
    const key = 'browser.cdp_url';
    if (desired.browserCdpUrl) {
      if (differs(key, desired.browserCdpUrl)) set.push([key, desired.browserCdpUrl]);
    } else if (current !== null && isBoundaryCdpUrl(valueAt(current, key))) {
      set.push([key, '']);
    }
  }
  const entries = (desired.entries ?? []).filter(
    ([key, value]) => current === null || !isDeepStrictEqual(valueAt(current, key), value)
  );
  // Several values for one list add up to one write of that list.
  const lists = new Map<string, unknown[]>();
  for (const [key, value] of desired.listIncludes ?? []) {
    const pending = lists.get(key);
    const existing = current === null ? undefined : valueAt(current, key);
    const list = pending ?? (Array.isArray(existing) ? existing : []);
    if (list.includes(value)) continue;
    const next = [...list, value];
    lists.set(key, next);
    const at = entries.findIndex(([k]) => k === key);
    if (at >= 0) entries[at] = [key, next];
    else entries.push([key, next]);
  }
  const listIncludes = [...lists.keys()].map((key): [string, string[]] => [
    key,
    (desired.listIncludes ?? []).filter(([k]) => k === key).map(([, value]) => value),
  ]);
  // Only keys the profile has: an unreadable config removes nothing.
  const remove = (desired.removeEntries ?? []).filter((key) => current !== null && valueAt(current, key) !== undefined);
  return { profile: desired.profile, set, entries, ...(listIncludes.length ? { listIncludes } : {}), remove };
}

export function hasHermesWrites(writes: HermesProfileWrites): boolean {
  return writes.set.length > 0 || writes.entries.length > 0 || writes.remove.length > 0;
}

/**
 * An untrusted MCP entry's `read_tools` list: the stack overlay reads it from config.yaml on each
 * gated call (cached by file signature), so a change applies to the next call (CR 0059 R1).
 */
const MCP_READ_TOOLS_KEY = /^mcp_servers\.[^.]+\.read_tools$/;

function isLiveEntry(key: string): boolean {
  return HERMES_LIVE_ENTRIES.has(key) || MCP_READ_TOOLS_KEY.test(key);
}

/** True when a write changes something Hermes reads only at start-up. */
export function hermesWritesNeedRestart(writes: readonly HermesProfileWrites[]): boolean {
  return writes.some(
    (w) =>
      w.entries.some(([key]) => !isLiveEntry(key)) ||
      w.set.some(([key]) => !HERMES_LIVE_KEYS.has(key)) ||
      // Hermes reads mcp_servers at start-up (tools/mcp_tool_config.py).
      w.remove.some((key) => !HERMES_LIVE_ENTRIES.has(key))
  );
}

/** `compose exec` args for the one-run apply; the program and plan go on stdin. */
export const HERMES_CONFIG_APPLY_ARGS = ['exec', '-T', 'hermes', 'python3', '-'];

const RESULT_PREFIX = 'HERMES_CONFIG_APPLY ';

/**
 * Runs in the hermes container. Scalars go through Hermes's `set_config_value` under each
 * profile's home, as model-use.sh does, so they are stored exactly as `hermes config set`
 * stores them. Mappings go through the YAML writer the stack's bootstrap uses for header maps,
 * since `config set` takes one scalar. A profile that fails is reported by exception type and
 * key, never by value, and the rest are still written. `set_config_value` refuses a key it
 * considers invalid with `sys.exit(1)`, so SystemExit counts as a profile's failure too.
 */
const HERMES_CONFIG_APPLY_PROGRAM = String.raw`
import contextlib
import io
import json
import os
import sys
from pathlib import Path

from hermes_cli.config import set_config_value
from hermes_constants import reset_hermes_home_override, set_hermes_home_override

sys.path.insert(0, "/opt/hermes")
try:
    import yaml
except ImportError:  # Hermes v0.22+ ships ruamel only; hermes_yaml wraps it
    import hermes_yaml as yaml
from utils import atomic_yaml_write

plan = json.loads(PLAN_JSON)
root = Path(os.environ.get("HERMES_HOME") or "/opt/data")
results = []


class _NothingToRemove(Exception):
    # Removals for a profile without config.yaml: nothing to delete, nothing written.
    pass


def fail(result, exc, key):
    # The first failure is reported; later keys are still written.
    if "error" not in result:
        result["error"] = type(exc).__name__
        if key:
            result["key"] = key


for item in plan["profiles"]:
    name = item["profile"]
    home = root / "profiles" / name if name else root
    result = {"profile": name, "written": 0}
    key = None
    try:
        if not home.is_dir():
            raise FileNotFoundError("no profile folder")
        if item["set"]:
            token = set_hermes_home_override(home)
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    for key, value in item["set"]:
                        try:
                            set_config_value(key, value)
                            result["written"] += 1
                        except (Exception, SystemExit) as exc:
                            fail(result, exc, key)
            finally:
                reset_hermes_home_override(token)
        remove = item.get("remove") or []
        if item["entries"] or remove:
            key = None
            config_path = home / "config.yaml"
            try:
                with open(config_path) as fh:
                    config = yaml.safe_load(fh) or {}
            except FileNotFoundError:
                if not item["entries"]:
                    raise _NothingToRemove()
                config = {}  # A new profile without one yet; Hermes fills in its defaults.
            removed = 0
            for key in remove:
                node = config
                parts = key.split(".")
                for part in parts[:-1]:
                    node = node.get(part) if isinstance(node, dict) else None
                if isinstance(node, dict) and parts[-1] in node:
                    del node[parts[-1]]
                    removed += 1
            includes = dict(item.get("listIncludes") or [])
            for key, value in item["entries"]:
                node = config
                parts = key.split(".")
                for part in parts[:-1]:
                    child = node.get(part)
                    if not isinstance(child, dict):
                        child = {}
                        node[part] = child
                    node = child
                existing = node.get(parts[-1])
                if key in includes and isinstance(existing, list):
                    value = list(existing) + [v for v in includes[key] if v not in existing]
                node[parts[-1]] = value
            if item["entries"] or removed:
                atomic_yaml_write(str(config_path), config)
            result["written"] += len(item["entries"]) + removed
    except _NothingToRemove:
        pass
    except (Exception, SystemExit) as exc:
        fail(result, exc, key)
    results.append(result)
print("${RESULT_PREFIX}" + json.dumps({"profiles": results}))
`;

/** What goes on stdin: the plan as a Python string literal, then the program. */
export function buildHermesConfigApplyInput(writes: readonly HermesProfileWrites[]): string {
  const plan = { profiles: writes.map(({ profile, set, entries, listIncludes, remove }) => ({ profile, set, entries, listIncludes, remove })) };
  // A JSON string literal is a valid Python string literal.
  return `PLAN_JSON = ${JSON.stringify(JSON.stringify(plan))}\n${HERMES_CONFIG_APPLY_PROGRAM}`;
}

export interface HermesConfigApplyResult {
  profile: string;
  written: number;
  /** Exception type of the profile's first failure; the program still writes the keys after it. */
  error?: string;
  /** The key being written at the first failure. */
  key?: string;
}

/** The program's result line, or null when it didn't finish (no such line). */
export function parseHermesConfigApplyOutput(stdout: string): HermesConfigApplyResult[] | null {
  const line = stdout
    .split('\n')
    .reverse()
    .find((l) => l.startsWith(RESULT_PREFIX));
  if (!line) return null;
  try {
    const parsed = JSON.parse(line.slice(RESULT_PREFIX.length)) as { profiles?: unknown };
    return Array.isArray(parsed.profiles) ? (parsed.profiles as HermesConfigApplyResult[]) : null;
  } catch {
    return null;
  }
}
