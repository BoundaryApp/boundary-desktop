import { UPDATABLE_ADDONS, type UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { ADDON_IMAGES, composeDefault, isNewerImage } from '../addons/addonImages';
import { isPendingAddonUpdateHeld, readAddonVersions, updateAddonVersions } from '../addons/addonVersionStore';
import type { StackFiles } from '../stackHost/types';
import type { ProjectEnv } from './projectEnv';
import { parseEnv } from './stackEnv';

/**
 * setup.sh never rewrites an image key that is already in `.env`, and a Boundary install's
 * `.env` began as a copy of the stack's `.env.example`. So after a pin move the kept `.env`
 * still names the old release's images, and the new tree's patches don't apply to them
 * (stack v0.3.3: a calendar-tagged Hermes image starts without its overlays). Boundary owns
 * this `.env`, so it takes every image pin from the new tree's `.env.example`, except an add-on
 * version Boundary installed that is newer than the tree's: starting an older program on data a
 * newer one wrote can break it (docs/updates-plan.md decision 12).
 */

const IMAGE_KEY = /^[A-Z][A-Z0-9_]*_IMAGE(?:_TAG)?$/;

/** `KEY=value` pairs for the image keys set (not commented out) in dotenv contents. */
export function readImagePins(contents: string): Map<string, string> {
  return new Map(Object.entries(parseEnv(contents)).filter(([key]) => IMAGE_KEY.test(key)));
}

/**
 * The changes that take every image key `.env.example` pins to its value there, and drop image
 * keys the example no longer lists (stack v0.3.3 retired `CALDAV_MCP_IMAGE`; compose falls back
 * to its own default for any key left unset). Both image tags of Hermes move together this way.
 * The keys in `kept` take its values instead.
 */
function imagePinChanges(
  envContents: string,
  exampleContents: string,
  kept: ReadonlyMap<string, string>
): { set: Record<string, string>; unset: string[] } {
  const wanted = readImagePins(exampleContents);
  // An example with no image pins means the file wasn't what we expected: change nothing.
  if (wanted.size === 0) return { set: {}, unset: [] };
  for (const [key, ref] of kept) wanted.set(key, ref);
  const current = readImagePins(envContents);
  return {
    set: Object.fromEntries([...wanted].filter(([key, value]) => current.get(key) !== value)),
    unset: [...current.keys()].filter((key) => !wanted.has(key)),
  };
}

/** Apply `imagePinChanges` to the project's `.env` through `env`. True when it changed. */
export async function syncStackImagePins(
  files: StackFiles,
  env: ProjectEnv,
  kept: ReadonlyMap<string, string> = new Map()
): Promise<boolean> {
  const [contents, example] = await Promise.all([
    files.readText('stack', '.env'),
    files.readText('stack', '.env.example'),
  ]);
  if (contents === null || example === null) return false;
  const { set, unset } = imagePinChanges(contents, example, kept);
  const removed = unset.length ? await env.unset(unset) : false;
  const written = Object.keys(set).length ? await env.set(set) : false;
  return removed || written;
}

/**
 * The image keys to keep through a stack upgrade, with their values: each add-on version Boundary
 * installed that is newer than the new tree's. The other records are deleted, so the tree's
 * version applies: it is as new, or the two can't be compared. A tree whose compose file can't be
 * read keeps the record.
 */
export async function pinsToKeep(files: StackFiles, root: string): Promise<Map<string, string>> {
  const { installed } = readAddonVersions(root);
  const recorded = UPDATABLE_ADDONS.filter((id) => installed[id]);
  const kept = new Map<string, string>();
  if (recorded.length === 0) return kept;
  const example = readImagePins((await files.readText('stack', '.env.example')) ?? '');
  const outdated: UpdatableAddonId[] = [];
  for (const id of recorded) {
    const { key, ref } = installed[id]!;
    // What the sync would leave: the example's pin, else compose's own default.
    let treeRef: string | null;
    try {
      treeRef = example.get(key) ?? composeDefault((await files.readText('stack', ADDON_IMAGES[id].composeFile)) ?? '', key);
    } catch {
      // The tree's version is unknown, and it may be the older one.
      kept.set(key, ref);
      continue;
    }
    if (treeRef && isNewerImage(ref, treeRef)) kept.set(key, ref);
    else outdated.push(id);
  }
  if (outdated.length > 0) {
    updateAddonVersions(root, (records) => {
      const next = { ...records.installed };
      for (const id of outdated) delete next[id];
      return { ...records, installed: next };
    });
  }
  return kept;
}

/**
 * Puts back the image an interrupted add-on update replaced, so a version that never gets healthy
 * can't fail the whole `up`. The update stays pending for its run to resume. Only while `.env`
 * still names the new image: later starts, or a stack upgrade since, may have moved the key on.
 * An update or Get this process is still working on is left alone. True when `.env` changed.
 */
export async function settlePendingAddonUpdate(root: string, files: StackFiles, env: ProjectEnv): Promise<boolean> {
  if (isPendingAddonUpdateHeld()) return false;
  const { pending } = readAddonVersions(root);
  if (!pending) return false;
  const { key, ref, previous } = pending;
  if (parseEnv((await files.readText('stack', '.env')) ?? '')[key] !== ref) return false;
  return previous === null ? env.unset([key]) : env.set({ [key]: previous });
}

/**
 * After an add-on's data is deleted: its next install starts from the stack's own version, with
 * no failures held against it. The key is unset first, so a failure keeps the record of the
 * version `.env` still names. A key Boundary didn't set is left alone.
 */
export async function forgetAddonVersion(root: string, env: ProjectEnv, id: UpdatableAddonId): Promise<void> {
  const { installed, pending } = readAddonVersions(root);
  if (installed[id] || pending?.id === id) await env.unset([ADDON_IMAGES[id].key]);
  updateAddonVersions(root, (records) => {
    const failed = records.failed.filter((failure) => failure.id !== id);
    const pendingHere = records.pending?.id === id;
    if (!records.installed[id] && !pendingHere && failed.length === records.failed.length) return records;
    const rest = { ...records.installed };
    delete rest[id];
    return { installed: rest, failed, pending: pendingHere ? null : records.pending };
  });
}
