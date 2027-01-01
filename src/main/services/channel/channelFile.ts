import { isUpdatableAddonId, type UpdatableAddonId } from '../../../shared/types/addonUpdates';
import type { UpdateChannel } from '../../../shared/types/updates';
import { filledText } from '../../../shared/utils/coerce';
import { isRecord } from '../../../shared/utils/isRecord';
import { ADDON_IMAGES, parseImageRef, versionOfTag } from '../addons/addonImages';

/**
 * The body of a signed channel file (docs/updates-plan.md decisions 1 and 12). Sections and fields
 * this build doesn't know are ignored, so a later file can add them. One entry it can't accept is
 * dropped and the rest are kept.
 */

/** One add-on version, tested on the stack releases it names. */
export interface ChannelAddonEntry {
  id: UpdatableAddonId;
  version: string;
  /** The `.env` key that names the image. */
  key: string;
  /** The image, with its tag and digest. */
  ref: string;
  stack: string[];
  /** True unless the file says `false`: an unknown answer counts as migrating. */
  migrates: boolean;
  summary: string[];
  notes: string | null;
}

export interface ChannelFile {
  channel: UpdateChannel;
  serial: number;
  issued: string;
  expires: string;
  addons: ChannelAddonEntry[];
}

export type ChannelDrop = { index: number; reason: 'shape' | 'addon' | 'image' | 'digest' | 'version' };

// The zone is required: without one the date would depend on the computer's.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DIGEST = /@sha256:[0-9a-f]{64}$/;
const STACK_RELEASE = /^v\d+\.\d+\.\d+$/;
const SUMMARY_LINES = 5;
const SUMMARY_LINE_LENGTH = 200;

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function isStackList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && STACK_RELEASE.test(item));
}

function isSummary(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= SUMMARY_LINES &&
    value.every((line) => (filledText(line)?.length ?? Infinity) <= SUMMARY_LINE_LENGTH)
  );
}

function httpsUrl(value: unknown): string | null {
  return typeof value === 'string' && URL.canParse(value) && new URL(value).protocol === 'https:' ? value : null;
}

function parseAddon(value: unknown): ChannelAddonEntry | ChannelDrop['reason'] {
  if (!isRecord(value)) return 'shape';
  const { id, version, images, stack, summary } = value;
  if (!isUpdatableAddonId(id)) return 'addon';
  const { key } = ADDON_IMAGES[id];
  if (!isRecord(images) || Object.keys(images).join() !== key) return 'image';
  const ref = images[key];
  if (typeof ref !== 'string') return 'image';
  if (!DIGEST.test(ref)) return 'digest';
  const tag = parseImageRef(ref)?.tag;
  if (!tag) return 'image';
  if (typeof version !== 'string' || version !== versionOfTag(tag)) return 'version';
  if (!isStackList(stack) || !isSummary(summary)) return 'shape';
  return { id, version, key, ref, stack, migrates: value.migrates !== false, summary, notes: httpsUrl(value.notes) };
}

/** The file for `channel`, with the entries left out and why. Null when the whole file is refused. */
export function parseChannelFile(value: unknown, channel: UpdateChannel): { file: ChannelFile; dropped: ChannelDrop[] } | null {
  if (!isRecord(value) || value.schema !== 1 || value.channel !== channel) return null;
  const { serial, issued, expires } = value;
  if (typeof serial !== 'number' || !Number.isSafeInteger(serial) || serial < 1) return null;
  if (!isTimestamp(issued) || !isTimestamp(expires) || Date.parse(expires) <= Date.parse(issued)) return null;
  const addons: ChannelAddonEntry[] = [];
  const dropped: ChannelDrop[] = [];
  const listed: unknown[] = Array.isArray(value.addons) ? value.addons : [];
  listed.forEach((item, index) => {
    const parsed = parseAddon(item);
    if (typeof parsed === 'string') dropped.push({ index, reason: parsed });
    else addons.push(parsed);
  });
  return { file: { channel, serial, issued, expires, addons }, dropped };
}
