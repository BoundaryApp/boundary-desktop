import type { UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { stackMode } from '../assistant/localStackMode';
import { installedStackVersion } from '../assistant/provisionSovereignStack';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import type { ChannelAddonEntry } from '../channel/channelFile';
import { channelAddons } from '../channel/currentChannel';
import { stackFilesAt } from '../stackHost/activeStack';
import { defaultImageRef, installedImageRef, isNewerImage, parseImageRef } from './addonImages';
import { readAddonVersions, type AddonVersionRecords } from './addonVersionStore';

/** A published add-on version the installed stack can take (docs/updates-plan.md decision 12). */
export interface AddonOffer {
  id: UpdatableAddonId;
  version: string;
  /** The image, with its tag and digest. */
  ref: string;
  /** The `.env` key that names the image. */
  key: string;
  summary: string[];
  notes: string | null;
}

/**
 * The highest version published for the add-on that was tested on `stackVersion`, leaves the data
 * readable by the old version, comes from the repository the stack uses, is newer than the
 * installed one and hasn't failed here. Failures are matched by image, so a version published
 * again with another digest can be offered.
 */
export function offerFor(input: {
  id: UpdatableAddonId;
  entries: readonly ChannelAddonEntry[];
  /** The release of the stack that is installed. */
  stackVersion: string | null;
  /** The image the stack's own files name. */
  defaultRef: string | null;
  installedRef: string | null;
  failed: AddonVersionRecords['failed'];
}): AddonOffer | null {
  const { id, entries, stackVersion, defaultRef, installedRef, failed } = input;
  if (stackVersion === null || defaultRef === null || installedRef === null) return null;
  const repository = parseImageRef(defaultRef)?.repository;
  let best: ChannelAddonEntry | null = null;
  for (const entry of entries) {
    if (
      entry.id === id &&
      entry.stack.includes(stackVersion) &&
      entry.migrates === false &&
      repository !== undefined &&
      parseImageRef(entry.ref)?.repository === repository &&
      isNewerImage(entry.ref, best?.ref ?? installedRef) &&
      !failed.some((failure) => failure.id === id && failure.ref === entry.ref)
    ) {
      best = entry;
    }
  }
  if (!best) return null;
  const { version, ref, key, summary, notes } = best;
  return { id, version, ref, key, summary, notes };
}

/**
 * `offerFor` on the stack Boundary manages on this computer. No other stack is offered anything.
 * With `ref`, only that image counts, even after it failed here: an update that is under way, or
 * one the person tries again.
 */
export async function currentOffer(id: UpdatableAddonId, ref?: string): Promise<AddonOffer | null> {
  const entries = channelAddons().filter((entry) => entry.id === id && (ref === undefined || entry.ref === ref));
  if (entries.length === 0 || stackMode().kind !== 'managed') return null;
  // No root resolves while the stack is on another computer.
  const { root } = tryResolveAssistantRoot();
  if (!root) return null;
  const files = stackFilesAt(root);
  const [defaultRef, installedRef] = await Promise.all([defaultImageRef(files, id), installedImageRef(files, id)]);
  return offerFor({
    id,
    entries,
    stackVersion: installedStackVersion(),
    defaultRef,
    installedRef,
    failed: ref === undefined ? readAddonVersions(root).failed : [],
  });
}
