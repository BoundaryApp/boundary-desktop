import type { AddonId } from '../../../shared/types/addons';
import { isUpdatableAddonId, type UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { isRecord } from '../../../shared/utils/isRecord';
import { parseEnv } from '../assistant/stackEnv';
import type { StackFiles } from '../stackHost/types';
import { readStackFile } from './addonScript';

export interface AddonImage {
  /** The `.env` key naming the image. Compose has a default for it in `composeFile`. */
  key: string;
  composeFile: string;
  /** The long-running services on this image. */
  services: readonly string[];
  /** Services to restart once `services` are healthy. */
  restartAfter: readonly string[];
  healthTimeoutMs: number;
}

/** Checked against stack v0.3.25; `addonImages.stack.test.ts` checks it against the pinned tag. */
export const ADDON_IMAGES: Record<UpdatableAddonId, AddonImage> = {
  twenty: {
    key: 'TWENTY_IMAGE',
    composeFile: 'addons/twenty/compose.yml',
    services: ['twenty-server', 'twenty-worker'],
    restartAfter: [],
    // It migrates its database before it reports healthy.
    healthTimeoutMs: 900_000,
  },
  actual: {
    key: 'ACTUAL_SERVER_IMAGE',
    composeFile: 'addons/actual/compose.yml',
    services: ['actual-server'],
    restartAfter: [],
    healthTimeoutMs: 300_000,
  },
  n8n: {
    key: 'N8N_IMAGE',
    composeFile: 'addons/n8n/compose.yml',
    services: ['n8n'],
    restartAfter: [],
    healthTimeoutMs: 300_000,
  },
  lightrag: {
    key: 'LIGHTRAG_IMAGE',
    composeFile: 'addons/lightrag/compose.yml',
    services: ['lightrag'],
    restartAfter: [],
    healthTimeoutMs: 300_000,
  },
  vikunja: {
    key: 'VIKUNJA_IMAGE',
    composeFile: 'addons/vikunja/compose.yml',
    services: ['vikunja'],
    // Its nginx looks up `vikunja`'s address once, when it starts.
    restartAfter: ['vikunja-proxy'],
    healthTimeoutMs: 300_000,
  },
};

export interface ImageRef {
  repository: string;
  tag: string | null;
  digest: string | null;
}

// A registry may have a port, so only a colon after the last slash starts the tag.
const IMAGE_REF =
  /^((?:[A-Za-z0-9.-]+(?::\d+)?\/)?[a-z0-9]+(?:[._/-]+[a-z0-9]+)*)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(sha256:[0-9a-f]{64}))?$/;

/** An image reference's parts, without Docker Hub's own prefixes; null when it isn't one. */
export function parseImageRef(ref: string): ImageRef | null {
  const match = IMAGE_REF.exec(ref);
  if (!match) return null;
  return {
    repository: match[1].replace(/^docker\.io\/(?:library\/)?/, ''),
    tag: match[2] ?? null,
    digest: match[3] ?? null,
  };
}

const DOTTED_NUMBERS = /^\d+(?:\.\d+)+$/;

/** The version a tag names (`v2.71.0` is `2.71.0`); null for `latest`, a prerelease or a variant. */
export function versionOfTag(tag: string): string | null {
  const version = tag.replace(/^v/, '');
  return DOTTED_NUMBERS.test(version) ? version : null;
}

/**
 * Below, equal to or above 0 as version `a` is older than, the same as or newer than `b`, with
 * missing parts read as 0. Null unless both are dotted numbers.
 */
export function compareAddonVersions(a: string, b: string): number | null {
  if (!DOTTED_NUMBERS.test(a) || !DOTTED_NUMBERS.test(b)) return null;
  const [left, right] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Whether image `ref` is a newer version of the program in image `than`: both parse, come from
 * the same repository and have version tags that compare.
 */
export function isNewerImage(ref: string, than: string): boolean {
  const [next, current] = [parseImageRef(ref), parseImageRef(than)];
  if (!next?.tag || !current?.tag || next.repository !== current.repository) return false;
  const [version, currentVersion] = [versionOfTag(next.tag), versionOfTag(current.tag)];
  return version !== null && currentVersion !== null && (compareAddonVersions(version, currentVersion) ?? 0) > 0;
}

/** The `ref` in a compose file's first `${key:-ref}` outside a comment. */
export function composeDefault(composeText: string, key: string): string | null {
  const marker = `\${${key}:-`;
  for (const line of composeText.split('\n')) {
    if (line.trimStart().startsWith('#')) continue;
    const start = line.indexOf(marker);
    if (start < 0) continue;
    const end = line.indexOf('}', start);
    return line.slice(start + marker.length, end < 0 ? undefined : end).trim() || null;
  }
  return null;
}

/** The image the stack's own files name for the add-on. */
export async function defaultImageRef(files: StackFiles, id: UpdatableAddonId): Promise<string | null> {
  const { composeFile, key } = ADDON_IMAGES[id];
  const text = await readStackFile(files, composeFile);
  return text === null ? null : composeDefault(text, key);
}

/**
 * The image compose starts the add-on with: `.env`'s value, else the stack's default. Null when
 * `.env` can't be read, since the default could then be the wrong answer. Running containers
 * aren't asked, because Podman can list one by digest alone.
 */
export async function installedImageRef(files: StackFiles, id: UpdatableAddonId): Promise<string | null> {
  let env: string | null;
  try {
    env = await files.readText('stack', '.env');
  } catch {
    return null;
  }
  return parseEnv(env ?? '')[ADDON_IMAGES[id].key] || defaultImageRef(files, id);
}

async function manifestVersion(files: StackFiles, id: AddonId): Promise<string | null> {
  try {
    const manifest: unknown = JSON.parse((await readStackFile(files, `addons/${id}/addon.json`)) ?? 'null');
    return isRecord(manifest) && typeof manifest.version === 'string' ? manifest.version || null : null;
  } catch {
    return null;
  }
}

/**
 * The version the stack runs for the add-on, or would install: the image tag's, or the manifest's
 * for one built from the stack's tree. Null when neither names a version.
 */
export async function installedAddonVersion(files: StackFiles, id: AddonId): Promise<string | null> {
  if (!isUpdatableAddonId(id)) return manifestVersion(files, id);
  const ref = await installedImageRef(files, id);
  const tag = ref === null ? null : (parseImageRef(ref)?.tag ?? null);
  return tag === null ? null : versionOfTag(tag);
}
