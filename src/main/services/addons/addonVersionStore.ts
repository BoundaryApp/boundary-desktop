import { isUpdatableAddonId, type UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { recordOf } from '../../../shared/utils/isRecord';
import { getStoredAddonVersions, setStoredAddonVersions } from '../assistant/AssistantStackStore';
import { ADDON_IMAGES, parseImageRef } from './addonImages';

// The add-on versions Boundary installed itself, per resolved stack root. A stack upgrade takes
// every image from the new tree, so these say which newer ones to keep (stackImagePins.ts).

/** An add-on image and the `.env` key that names it. */
interface AddonImageRecord {
  key: string;
  ref: string;
}

/** An update that wrote its key and hasn't finished. A null `previous` means the key was unset. */
export interface PendingAddonUpdate extends AddonImageRecord {
  id: UpdatableAddonId;
  previous: string | null;
}

export interface AddonVersionRecords {
  installed: Partial<Record<UpdatableAddonId, AddonImageRecord>>;
  /** Images that didn't start here and aren't offered again. */
  failed: { id: UpdatableAddonId; ref: string; version: string; at: string }[];
  pending: PendingAddonUpdate | null;
}

/** The record when it names `id`'s own key and an image. A start writes both to `.env`, so nothing else passes. */
function imageRecord(id: UpdatableAddonId, value: unknown): AddonImageRecord | null {
  const { key, ref } = recordOf(value);
  return key === ADDON_IMAGES[id].key && typeof ref === 'string' && parseImageRef(ref) ? { key, ref } : null;
}

function pendingUpdate(value: unknown): PendingAddonUpdate | null {
  const { id, previous } = recordOf(value);
  if (!isUpdatableAddonId(id)) return null;
  const image = imageRecord(id, value);
  if (!image) return null;
  if (previous === null) return { id, ...image, previous: null };
  return typeof previous === 'string' ? { id, ...image, previous } : null;
}

function failures(value: unknown): AddonVersionRecords['failed'] {
  return (Array.isArray(value) ? value : []).flatMap((item: unknown) => {
    const { id, ref, version, at } = recordOf(item);
    return isUpdatableAddonId(id) && typeof ref === 'string' && typeof version === 'string' && typeof at === 'string'
      ? [{ id, ref, version, at }]
      : [];
  });
}

/** The records of the stack at `root` (a resolved root path), without any this build can't use. */
export function readAddonVersions(root: string): AddonVersionRecords {
  const stored = recordOf(getStoredAddonVersions(root));
  const installed: AddonVersionRecords['installed'] = {};
  for (const [id, value] of Object.entries(recordOf(stored.installed))) {
    const image = isUpdatableAddonId(id) ? imageRecord(id, value) : null;
    if (image) installed[id as UpdatableAddonId] = image;
  }
  return { installed, failed: failures(stored.failed), pending: pendingUpdate(stored.pending) };
}

/** Stores what `change` returns. Returning the records it was given writes nothing. */
export function updateAddonVersions(root: string, change: (records: AddonVersionRecords) => AddonVersionRecords): void {
  const records = readAddonVersions(root);
  const next = change(records);
  if (next !== records) setStoredAddonVersions(root, next);
}

let holds = 0;

/**
 * Keeps a start of the stack from settling the pending update while `work` runs. That is for one a
 * crash cut off; settling one still under way would put the earlier image back beneath it.
 */
export async function holdPendingAddonUpdate<T>(work: () => Promise<T>): Promise<T> {
  holds += 1;
  try {
    return await work();
  } finally {
    holds -= 1;
  }
}

/** Whether this process is still working on the pending update. */
export const isPendingAddonUpdateHeld = (): boolean => holds > 0;
