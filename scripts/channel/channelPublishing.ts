/**
 * The pure parts of publishing and checking the signed channel files (docs/updates-plan.md
 * decisions 1 and 12), and the registry lookup they compare with. The commands beside this file do
 * the asking, signing and uploading.
 */
import { createHash } from 'node:crypto';
import { parseImageRef } from '../../src/main/services/addons/addonImages';
import { parseChannelFile, type ChannelAddonEntry, type ChannelFile } from '../../src/main/services/channel/channelFile';
import { openEnvelope } from '../../src/main/signedEnvelope';
import type { UpdatableAddonId } from '../../src/shared/types/addonUpdates';
import type { UpdateChannel } from '../../src/shared/types/updates';
import { isRecord } from '../../src/shared/utils/isRecord';
import { changeLine, changesBetween } from '../confidential/catalogPublishing';
import { RELEASE_URL } from '../confidential/releaseAsset';

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_DAYS = 90;
/** `channel:check` fails with fewer days than this left. */
const RENEW_DAYS = 21;
const PLATFORMS = ['linux/amd64', 'linux/arm64'];

/** What to publish, before it has a serial and dates. */
export interface ChannelDraft {
  channel: UpdateChannel;
  addons: ChannelAddonEntry[];
}

/** An image index on a registry: its own digest, and the `os/architecture` pairs it lists. */
export interface ImageIndex {
  digest: string;
  platforms: string[];
}

/** The platforms the app runs add-ons on that an image lacks. */
export function missingPlatforms({ platforms }: ImageIndex): string[] {
  return PLATFORMS.filter((platform) => !platforms.includes(platform));
}

/** What `channelProblems` compares a file with. */
export interface ChannelEvidence {
  /** The published beta file. */
  beta: ChannelFile | null;
  /** What the registry has for each entry's tag, by the entry's `ref`. */
  images: Partial<Record<string, ImageIndex>>;
  /** The repository of the pinned stack's own image, by add-on. */
  repositories: Partial<Record<UpdatableAddonId, string>>;
}

export const channelFileName = (channel: UpdateChannel): string => `${channel}-channel.json`;
export const channelUrl = (channel: UpdateChannel): string => `${RELEASE_URL}/${channelFileName(channel)}`;

const nameOf = (entry: ChannelAddonEntry): string => `${entry.id} ${entry.version}`;

/** An entry as the file holds it. */
export function publishedEntry({ id, version, key, ref, stack, migrates, summary, notes }: ChannelAddonEntry): Record<string, unknown> {
  return { id, version, images: { [key]: ref }, stack, migrates, summary, ...(notes === null ? {} : { notes }) };
}

/** `2026-12-28T18:00:00Z`: whole seconds, in UTC. */
function timestamp(time: number): string {
  return new Date(time).toISOString().replace(/\.\d+Z$/, 'Z');
}

/** The next file for the draft's channel: the published serial plus one, valid for 90 days. */
export function nextChannelFile(published: ChannelFile | null, draft: ChannelDraft, now: Date): Record<string, unknown> {
  return {
    schema: 1,
    channel: draft.channel,
    serial: (published?.serial ?? 0) + 1,
    issued: timestamp(now.getTime()),
    expires: timestamp(now.getTime() + VALID_DAYS * DAY_MS),
    addons: draft.addons.map(publishedEntry),
  };
}

/** The file as the app reads it. Throws, naming each entry, when the app would drop any. */
export function parseWhole(value: unknown, channel: UpdateChannel): ChannelFile {
  const parsed = parseChannelFile(value, channel);
  if (!parsed) throw new Error(`The app would refuse this ${channel} file.`);
  if (parsed.dropped.length > 0) {
    const listed = isRecord(value) && Array.isArray(value.addons) ? (value.addons as unknown[]) : [];
    const reasons = parsed.dropped.map(({ index, reason }) => {
      const entry = listed[index];
      return `${isRecord(entry) ? `${String(entry.id)} ${String(entry.version)}` : `#${index}`}: ${reason}`;
    });
    throw new Error(`The app would drop part of the ${channel} file.\n${reasons.join('\n')}`);
  }
  return parsed.file;
}

/**
 * A draft, `{ channel, addons }` with entries as the file holds them. Throws on anything the app
 * would drop or not read, so a misspelt field isn't lost. `migrates` is left to `channelProblems`.
 */
export function readDraft(value: unknown, channel: UpdateChannel): ChannelDraft {
  if (!isRecord(value) || value.channel !== channel) throw new Error(`The draft isn’t for ${channel}.`);
  if (!Array.isArray(value.addons)) throw new Error('The draft has no addons list.');
  // The parser takes whole files, so the draft gets a serial and dates.
  const { addons } = parseWhole({ ...nextChannelFile(null, { channel, addons: [] }, new Date()), addons: value.addons }, channel);
  const readable = (value.addons as Record<string, unknown>[]).map((entry) => ({ ...entry, migrates: entry.migrates !== false }));
  const unread = changesBetween({ channel, addons: readable }, { channel, addons: addons.map(publishedEntry) });
  const extra = Object.keys(value).filter((key) => key !== 'channel' && key !== 'addons');
  if (unread.length + extra.length > 0) {
    throw new Error(`The app doesn’t read these draft values:\n${[...extra, ...unread.map(changeLine)].join('\n')}`);
  }
  return { channel, addons };
}

const sameEntry = (a: ChannelAddonEntry, b: ChannelAddonEntry): boolean =>
  JSON.stringify(publishedEntry(a)) === JSON.stringify(publishedEntry(b));

/** Why `next` can't be published over `published`, one line each. */
export function channelProblems(published: ChannelFile | null, next: ChannelFile, evidence: ChannelEvidence): string[] {
  const problems: string[] = [];
  if (published && Date.parse(next.issued) <= Date.parse(published.issued)) {
    problems.push(`The published file was issued ${published.issued}, not before now. Check this computer’s clock.`);
  }
  next.addons.forEach((entry, index) => {
    const refuse = (reason: string): unknown => problems.push(`${nameOf(entry)}: ${reason}`);
    if (next.addons.findIndex((other) => nameOf(other) === nameOf(entry)) !== index) refuse('listed twice.');
    if (entry.migrates) refuse('migrates has to be false. A version that migrates data can’t be offered yet.');

    const { repository, tag, digest } = parseImageRef(entry.ref) ?? {};
    const expected = evidence.repositories[entry.id];
    if (repository !== expected) refuse(`the image is from ${repository}, and the stack uses ${expected ?? 'none'}.`);

    const found = evidence.images[entry.ref];
    if (!found) refuse('the registry gave no index for the tag.');
    else if (found.digest !== digest) refuse(`tag ${tag} is ${found.digest} on the registry, not ${digest}.`);
    const missing = found ? missingPlatforms(found) : [];
    if (missing.length > 0) refuse(`the image has no ${missing.join(' or ')}.`);

    // One already on stable was on beta when it was added, and beta may have moved on since.
    const known = [...(evidence.beta?.addons ?? []), ...(published?.addons ?? [])];
    if (next.channel === 'stable' && !known.some((other) => sameEntry(other, entry))) {
      refuse('it isn’t on beta exactly as written here. Publish it to beta first.');
    }
  });
  return problems;
}

/** What publishing `next` changes, one line each. */
export function channelChanges(published: ChannelFile | null, next: ChannelFile): string[] {
  const before = new Map((published?.addons ?? []).map((entry) => [nameOf(entry), entry]));
  const after = new Set(next.addons.map(nameOf));
  return [
    ...next.addons.flatMap((entry) => {
      const old = before.get(nameOf(entry));
      if (!old) return [`Adds ${nameOf(entry)} for ${entry.stack.join(', ')}: ${entry.ref}`, ...entry.summary.map((line) => `  ${line}`)];
      return changesBetween(publishedEntry(old), publishedEntry(entry)).map((change) => `Changes ${nameOf(entry)} ${changeLine(change)}`);
    }),
    ...[...before.keys()].filter((name) => !after.has(name)).map((name) => `Withdraws ${name}. Installed copies stay.`),
  ];
}

/** The file in a published envelope, or why the app would refuse it. */
export function readChannel(
  bytes: Uint8Array,
  publicKeys: readonly string[],
  channel: UpdateChannel
): NonNullable<ReturnType<typeof parseChannelFile>> | 'bad-signature' | 'invalid' {
  const opened = openEnvelope(bytes, publicKeys);
  if (opened.ok === false) return opened.status;
  try {
    return parseChannelFile(JSON.parse(opened.body.toString('utf8')), channel) ?? 'invalid';
  } catch {
    return 'invalid';
  }
}

/** One channel for `channel:check`. Not `ok` when it needs a person: soon to expire, or refused by the app. */
export function channelReport(
  channel: UpdateChannel,
  bytes: Uint8Array | null,
  publicKeys: readonly string[],
  now: number
): { ok: boolean; lines: string[] } {
  if (bytes === null) return { ok: true, lines: [`${channel}: nothing is published.`] };
  const read = readChannel(bytes, publicKeys, channel);
  if (typeof read === 'string') return { ok: false, lines: [`${channel}: the app refuses the published file (${read}).`] };
  const { file, dropped } = read;
  const days = (Date.parse(file.expires) - now) / DAY_MS;
  if (days <= 0) return { ok: false, lines: [`${channel}: serial ${file.serial} expired ${file.expires}. Renew it.`] };
  const lines = [
    `${channel}: serial ${file.serial}, issued ${file.issued}, expires in ${Math.floor(days)} days (${file.expires}).`,
    ...(file.addons.length === 0 ? ['  No add-on versions.'] : []),
    ...file.addons.map((entry) => `  ${nameOf(entry)} for ${entry.stack.join(', ')}${entry.migrates ? ' (migrates, so not offered)' : ''}`),
    ...dropped.map(({ index, reason }) => `  Entry ${index + 1} is dropped by the app: ${reason}.`),
  ];
  if (days < RENEW_DAYS) lines.push(`  Renew it: bun run channel:publish ${channel} --renew`);
  return { ok: days >= RENEW_DAYS && dropped.length === 0, lines };
}

const INDEX_TYPES = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'];
const MANIFEST_TYPES = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'];

/** The anonymous pull token a registry's 401 says where to get. */
async function pullToken(challenge: string | null, fetchImpl: typeof fetch): Promise<string | null> {
  const field = (name: string): string => new RegExp(`${name}="([^"]*)"`).exec(challenge ?? '')?.[1] ?? '';
  const realm = field('realm');
  if (!challenge?.startsWith('Bearer ') || !realm.startsWith('https://')) return null;
  const url = `${realm}?${new URLSearchParams({ service: field('service'), scope: field('scope') })}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  const body: unknown = res.ok ? await res.json() : null;
  if (!isRecord(body)) return null;
  const token = body.token ?? body.access_token;
  return typeof token === 'string' ? token : null;
}

/**
 * The image index a tag names now. The digest is computed from the bytes the registry sent. Throws
 * when there is no such tag, or when it names an image for one platform only.
 */
export async function resolveIndex(repository: string, tag: string, fetchImpl: typeof fetch = fetch): Promise<ImageIndex> {
  const [first, ...rest] = repository.split('/');
  const hosted = rest.length > 0 && /[.:]/.test(first);
  const host = hosted ? first : 'registry-1.docker.io';
  const path = hosted ? rest.join('/') : rest.length > 0 ? repository : `library/${repository}`;
  const get = (token: string | null): Promise<Response> =>
    fetchImpl(`https://${host}/v2/${path}/manifests/${tag}`, {
      headers: { accept: [...INDEX_TYPES, ...MANIFEST_TYPES].join(', '), ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      signal: AbortSignal.timeout(30_000),
    });
  let res = await get(null);
  if (res.status === 401) {
    const token = await pullToken(res.headers.get('www-authenticate'), fetchImpl);
    if (token !== null) res = await get(token);
  }
  if (!res.ok) throw new Error(`${host} answered ${res.status} for ${repository}:${tag}.`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const index: unknown = JSON.parse(bytes.toString('utf8'));
  if (!isRecord(index) || !Array.isArray(index.manifests)) throw new Error(`${repository}:${tag} is an image for one platform, not an index.`);
  const platforms = index.manifests.flatMap((manifest: unknown) => {
    const platform = isRecord(manifest) && isRecord(manifest.platform) ? manifest.platform : {};
    const { os, architecture } = platform;
    return typeof os === 'string' && typeof architecture === 'string' && os !== 'unknown' ? [`${os}/${architecture}`] : [];
  });
  return { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, platforms: [...new Set(platforms)] };
}
