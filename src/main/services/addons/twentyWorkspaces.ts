import type { TwentyAccess, TwentyWorkspace } from '../../../shared/types/addons';
import { ADDON_SLUG } from '../../../shared/utils/slug';
import { textOr } from '../../../shared/utils/coerce';
import type { StackFiles } from '../stackHost/types';
import { parseEnv, upsertEnvLines } from '../assistant/stackEnv';
import { listInstanceSlugs, readInstanceJson } from './addonInstanceStore';
import { flagOn, readStackFile } from './addonScript';
import { normalizeTwentyUrl, type TwentyKeptValues } from './crmScript';

const LOCAL_URL = 'http://twenty-server:3000';

/**
 * The Twenty add-on's store (stack v0.3.13), under the user-content location, where `crm.sh`
 * writes it and the Hermes bootstraps mount it: `instances/<slug>.json` holds a workspace's
 * settings, `secrets/<slug>.key_ro` and `.key_rw` its API keys.
 */
export const TWENTY_STORE = 'addons/twenty';

const instanceFile = (slug: string) => `${TWENTY_STORE}/instances/${slug}.json`;
const secretFile = (slug: string, name: 'key_ro' | 'key_rw') => `${TWENTY_STORE}/secrets/${slug}.${name}`;

interface InstanceValues {
  url?: unknown;
  /** Set by `addon.sh connect --endpoint`: a service used from a Circle. */
  endpoint?: unknown;
  access?: unknown;
  local?: unknown;
  workspace_url?: unknown;
  workspace_id?: unknown;
  /** Stack-owned (`addon_manifest.STACK_INSTANCE_FIELDS`, stack v0.3.19–v0.3.21). */
  trust?: unknown;
  share?: unknown;
  bind?: unknown;
}

const slugs = (files: StackFiles) => listInstanceSlugs(files, TWENTY_STORE);
const readValues = async (files: StackFiles, slug: string): Promise<InstanceValues | null> =>
  readInstanceJson(files, TWENTY_STORE, slug);

/** The store counts a secret as set when its file is non-empty (`addon_store._secret_set`). */
async function hasSecret(files: StackFiles, slug: string, name: 'key_ro' | 'key_rw'): Promise<boolean> {
  try {
    return ((await files.stat('userContent', secretFile(slug, name)))?.size ?? 0) > 0;
  } catch {
    return false;
  }
}

function isLocal(values: InstanceValues): boolean {
  if (values.local === true) return true;
  return textOr(values.url, '').replace(/\/+$/, '').replace(/\/mcp$/, '') === LOCAL_URL;
}

async function readWorkspace(files: StackFiles, slug: string): Promise<TwentyWorkspace | null> {
  const values = await readValues(files, slug);
  if (!values) return null;
  // The manifest's access setting defaults to read.
  const rawAccess = textOr(values.access, '') || 'read';
  return {
    slug,
    local: isLocal(values),
    url: textOr(values.url, ''),
    workspaceUrl: textOr(values.workspace_url, ''),
    access: rawAccess === 'write' ? 'write' : 'read',
    skippedReason: rawAccess === 'read' || rawAccess === 'write' ? null : 'access must be read or write',
    hasReadKey: await hasSecret(files, slug, 'key_ro'),
    hasWriteKey: await hasSecret(files, slug, 'key_rw'),
  };
}

/** Reads every stored workspace. Keys are checked for presence only and never read. */
export async function listTwentyWorkspaces(files: StackFiles): Promise<TwentyWorkspace[]> {
  const workspaces = await Promise.all((await slugs(files)).map((slug) => readWorkspace(files, slug)));
  return workspaces
    .filter((w): w is TwentyWorkspace => w !== null)
    .sort((a, b) => Number(b.local) - Number(a.local) || a.slug.localeCompare(b.slug));
}

/** The local workspace's id and Twenty address, or null when it has no id. */
export async function localWorkspaceId(
  files: StackFiles,
  slug = 'main'
): Promise<{ id: string; workspaceUrl: string } | null> {
  const values = await readValues(files, slug);
  const id = values ? textOr(values.workspace_id, '') : '';
  if (!id) return null;
  return { id, workspaceUrl: textOr(values?.workspace_url, '') };
}

/**
 * A hosted workspace's stored `url`, `workspace_id` and `workspace_url` (empty when unset), or
 * null when `slug` isn't stored, is this Mac's own, is used from a Circle (`endpoint`) or has no
 * `url`.
 */
export async function hostedWorkspaceIdentity(
  files: StackFiles,
  slug: string
): Promise<{ url: string; workspaceId: string; workspaceUrl: string } | null> {
  const values = ADDON_SLUG.test(slug) ? await readValues(files, slug) : null;
  if (!values || isLocal(values) || typeof values.endpoint === 'string' || !textOr(values.url, '')) return null;
  return { url: textOr(values.url, ''), workspaceId: textOr(values.workspace_id, ''), workspaceUrl: textOr(values.workspace_url, '') };
}

/** Replaces a store file in one step. A new file gets mode 600; an existing one keeps its mode. */
function writeFile(files: StackFiles, relPath: string, contents: string): Promise<void> {
  return files.writeText('userContent', relPath, contents, { mode: 0o600 });
}

const instanceText = (values: object): string => `${JSON.stringify(values, null, 2)}\n`;

/**
 * Sets the workspace's `access` setting, as `crm.sh access` does through `addon_cli configure`,
 * after the same key check. Other settings stay as they are.
 */
export async function setTwentyWorkspaceAccess(files: StackFiles, slug: string, access: TwentyAccess): Promise<void> {
  const values = ADDON_SLUG.test(slug) ? await readValues(files, slug) : null;
  if (!values) throw new Error(`crm-${slug} has no workspace in the add-on store.`);
  if (access === 'read' && !(await hasSecret(files, slug, 'key_ro'))) {
    throw new Error(`crm-${slug} has no read-only key. Connect it again with one.`);
  }
  if (access === 'write' && !(await hasSecret(files, slug, 'key_rw'))) {
    throw new Error(`crm-${slug} has no read-write key. Connect it again with one.`);
  }
  await writeFile(files, instanceFile(slug), instanceText({ ...values, access }));
}

/**
 * True when a hosted workspace is stored, so the bootstraps would register it only with
 * `TWENTY_MCP_ENABLED` on. An instance registered by endpoint (a service used from a Circle)
 * registers whether the flag is on or not, so it doesn't count.
 */
export async function hasActiveHostedWorkspaces(files: StackFiles): Promise<boolean> {
  for (const slug of await slugs(files)) {
    const values = await readValues(files, slug);
    if (values && !isLocal(values) && typeof values.endpoint !== 'string') return true;
  }
  return false;
}

/**
 * Sets `TWENTY_MCP_ENABLED` in the stack's `.env` to what `twentyFlags` gives for the store and
 * `.env`'s own `TWENTY_LOCAL_ENABLED`: 1 while this Mac's Twenty is on or a hosted workspace is
 * stored, else 0. The bootstraps read it from `.env` (compose's `${TWENTY_MCP_ENABLED:-0}`), so a
 * workspace added or removed without `crm.sh`, or removed with it (`crm.sh remove` leaves the
 * flag), needs this before the next reload. Nothing happens when the stack has no `.env`.
 */
export async function syncTwentyMcpFlag(files: StackFiles): Promise<void> {
  const before = await files.readText('stack', '.env');
  if (before === null) return;
  const local = parseEnv(before).TWENTY_LOCAL_ENABLED === '1';
  const value = local || (await hasActiveHostedWorkspaces(files)) ? '1' : '0';
  const after = upsertEnvLines(before, { TWENTY_MCP_ENABLED: value });
  if (after !== before) await files.writeText('stack', '.env', after);
}

/**
 * What workspace `slug` keeps when it is connected again at `url`: its stored `workspace_url`,
 * `workspace_id`, `trust`, `share` and `bind`, each only when set. Nothing when the slug isn't
 * stored, is registered by endpoint, or `url` is another address: that is another workspace, so
 * its id, sharing and bindings don't carry over.
 */
export async function keptOnReconnect(files: StackFiles, slug: string, url: string): Promise<TwentyKeptValues> {
  const values = ADDON_SLUG.test(slug) ? await readValues(files, slug) : null;
  if (!values || typeof values.endpoint === 'string') return {};
  if (normalizeTwentyUrl(textOr(values.url, '')) !== normalizeTwentyUrl(url)) return {};
  const kept: TwentyKeptValues = {};
  if (textOr(values.workspace_url, '')) kept.workspace_url = textOr(values.workspace_url, '');
  if (textOr(values.workspace_id, '')) kept.workspace_id = textOr(values.workspace_id, '');
  for (const name of ['trust', 'share', 'bind'] as const) {
    if (values[name] !== undefined && values[name] !== null) kept[name] = values[name];
  }
  return kept;
}

/**
 * Whether the stack's `crm.sh add` hands the workspace to `addon.sh connect twenty` (stack
 * v0.3.18), so the add-on has a connect hook that `addon.sh connect` runs. Before that `crm.sh
 * add --force` merged into the stored workspace itself.
 */
export async function twentyConnectHookAvailable(files: StackFiles): Promise<boolean> {
  return (await readStackFile(files, 'scripts/crm.sh'))?.includes('addon_human crm twenty connect') ?? false;
}

/**
 * Sets `TWENTY_MCP_ENABLED=1` in the stack's `.env` when it is off, as `crm.sh add` does after
 * connecting, and says whether it did: Hermes then needs a reload to register the workspace.
 */
export async function turnOnTwentyMcpFlag(files: StackFiles): Promise<boolean> {
  const before = await files.readText('stack', '.env');
  if (before === null || flagOn(parseEnv(before).TWENTY_MCP_ENABLED)) return false;
  await files.writeText('stack', '.env', upsertEnvLines(before, { TWENTY_MCP_ENABLED: '1' }));
  return true;
}
