/**
 * Which add-ons can be shared with a Circle, read from the stack (ADR 0076). `addon.sh list --json`
 * prints an add-on's `share` block when the stack found it valid (stack v0.3.19+), and the add-on's
 * manifest names the agent entry its instances register as (`mcp.instances.name`, such as
 * `budget-{slug}`), which no command prints at v0.3.21.
 *
 * An add-on is shareable when Boundary can put a credential on members' calls: keys made per
 * member (`share.memberKeys`: Twenty, Vikunja) or the instance's own token behind the stack's
 * loopback listeners (`share.auth`: Actual). One with neither is left out.
 */
import { isRecord } from '../../../shared/utils/isRecord';
import { parseServiceForward, type ServiceForward, type ShareLevel } from '@boundary/circles/shared';
import type { StackFiles } from '../stackHost/types';
import { addonListJson, type StackScripts } from './addonInstances';
import { readStackFile } from './addonScript';

/** An add-on whose instances can be shared, as its `share` block and manifest describe it. */
export interface ShareableAddon {
  /** The add-on's short id, such as `actual`: the `<kind>` in a service id. */
  id: string;
  /** The agent entry an instance registers as, with `{slug}` for the instance's slug. */
  entryName: string;
  levels: ShareLevel[];
  /** What a provider's gateway passes on (`share.forward`). */
  forward: ServiceForward;
  /** A member may hold their own keys (`share.handout`), for **Works while I'm offline**. */
  handout: boolean;
  /** Whose key members' calls use when Boundary can choose: their own, or the instance's. */
  keys: 'member' | 'instance';
  /** The stack's commands that make, revoke and list one member's keys, or null without them. */
  memberKeys: { create: string[]; revoke: string[]; list: string[] } | null;
  /** The stack serves shared instances through listeners (`share.listen`) Boundary turns on. */
  listens: boolean;
}

const MANIFEST_PY = 'scripts/lib/addon_manifest.py';
/** In `addon_manifest.py` from stack v0.3.21 (CR 0052 R1): `connect --endpoint` takes `share.auth` add-ons. */
const ENDPOINT_SECRETS_MARKER = 'ENDPOINT_SECRETS';
const SHORT_ID_RE = /^[a-z][a-z0-9-]*$/;

const isArgv = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string' && part !== '');

function memberKeysOf(value: unknown): ShareableAddon['memberKeys'] {
  if (!isRecord(value)) return null;
  const { create, revoke, list } = value;
  return isArgv(create) && isArgv(revoke) && isArgv(list) ? { create, revoke, list } : null;
}

/** Add-on `id`'s agent entry name pattern from its manifest, such as `todos-{slug}`; null when the manifest doesn't say. */
export async function readAddonEntryName(files: StackFiles, id: string): Promise<string | null> {
  return entryNameOf(await readStackFile(files, `addons/${id}/addon.json`));
}

/** The entry name pattern in a manifest's `mcp` (an object or a list of them), or null. */
function entryNameOf(manifestText: string | null): string | null {
  if (manifestText === null) return null;
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return null;
  }
  if (!isRecord(manifest)) return null;
  const entries = Array.isArray(manifest.mcp) ? manifest.mcp : [manifest.mcp];
  for (const entry of entries) {
    const name = isRecord(entry) && isRecord(entry.instances) ? entry.instances.name : undefined;
    if (typeof name === 'string' && name.includes('{slug}')) return name;
  }
  return null;
}

/** The add-on in one `list --json` entry, or null when it can't be shared. */
function shareableOf(entry: unknown, entryName: (id: string) => Promise<string | null>): Promise<ShareableAddon | null> | null {
  if (!isRecord(entry) || typeof entry.shortId !== 'string' || !SHORT_ID_RE.test(entry.shortId)) return null;
  const share = entry.share;
  if (!isRecord(share) || !isRecord(share.levels) || typeof share.levels.read !== 'string') return null;
  const forward = parseServiceForward(share.forward);
  if (!forward) return null;
  const memberKeys = memberKeysOf(share.memberKeys);
  const keys = memberKeys ? 'member' : isRecord(share.auth) ? 'instance' : null;
  if (!keys) return null;
  const id = entry.shortId;
  const levels: ShareLevel[] = typeof share.levels.write === 'string' ? ['read', 'write'] : ['read'];
  return entryName(id).then((name) =>
    name === null
      ? null
      : { id, entryName: name, levels, forward, handout: share.handout === true, keys, memberKeys, listens: isRecord(share.listen) }
  );
}

/**
 * Every add-on the stack can share, in `list --json` order, from one `addon.sh list --json` run.
 * Throws when the command fails.
 */
export async function readShareableAddons(stack: StackScripts, files: StackFiles): Promise<ShareableAddon[]> {
  const printed = await addonListJson(stack);
  let list: unknown;
  try {
    list = JSON.parse(printed);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const entryName = (id: string) => readAddonEntryName(files, id);
  const addons = await Promise.all(list.map((entry) => shareableOf(entry, entryName)));
  return addons.filter((addon): addon is ShareableAddon => addon !== null);
}

/**
 * Whether this stack registers a shared instance of `addon` by its endpoint: always for an add-on
 * with member keys (stack v0.3.19), and for one with `share.auth` from v0.3.21, whose
 * `addon_manifest.py` stores those credentials under `ENDPOINT_SECRETS`.
 */
export async function endpointUsable(files: StackFiles, addon: ShareableAddon): Promise<boolean> {
  if (addon.keys === 'member') return true;
  return (await readStackFile(files, MANIFEST_PY))?.includes(ENDPOINT_SECRETS_MARKER) ?? false;
}
