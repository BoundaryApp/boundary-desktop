/** What `bun run channel:publish` does, with its terminal, key and network passed in. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseImageRef } from '../../src/main/services/addons/addonImages';
import type { ChannelFile, parseChannelFile } from '../../src/main/services/channel/channelFile';
import type { UpdatableAddonId } from '../../src/shared/types/addonUpdates';
import type { UpdateChannel } from '../../src/shared/types/updates';
import { privateKeyPem, publicKeyOf, sealEnvelope } from '../confidential/catalogPublishing';
import { served, uploadCommand, type ReleaseDeps } from '../confidential/releaseAsset';
import {
  channelChanges,
  channelFileName,
  channelProblems,
  nextChannelFile,
  parseWhole,
  readChannel,
  readDraft,
  type ChannelDraft,
  type ChannelEvidence,
  type ImageIndex,
} from './channelPublishing';

interface ChannelPublishOptions {
  channel: UpdateChannel;
  /** The folder with `stable.json` and `beta.json`; null with `renew`. */
  drafts: string | null;
  /** Signs the published entries again, with a new serial and dates. */
  renew: boolean;
  /** Allows a channel with nothing published. */
  first: boolean;
  spare: boolean;
  /** A folder that stands in for the release, for tests. */
  out: string | null;
  keyFile: string | null;
}

export interface ChannelPublishDeps extends ReleaseDeps {
  /** A channel's published file, or null when there is none. */
  download(channel: UpdateChannel): Promise<Uint8Array | null>;
  resolveIndex(repository: string, tag: string): Promise<ImageIndex>;
  /** The repository of the pinned stack's own image for the add-on. */
  stackRepository(id: UpdatableAddonId): Promise<string>;
}

export function publishOptions(args: string[]): ChannelPublishOptions {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      drafts: { type: 'string' },
      renew: { type: 'boolean', default: false },
      first: { type: 'boolean', default: false },
      spare: { type: 'boolean', default: false },
      out: { type: 'string' },
      'key-file': { type: 'string' },
    },
  });
  const [channel, ...more] = positionals;
  if ((channel !== 'stable' && channel !== 'beta') || more.length > 0) throw new Error('Name one channel: stable or beta.');
  const { renew, first, spare, drafts = null, out = null, 'key-file': keyFile = null } = values;
  if (renew === (drafts !== null)) throw new Error('Pass --drafts <folder> to publish a draft, or --renew to sign the published entries again.');
  if (renew && first) throw new Error('--renew needs a published file, so it can’t go with --first.');
  if ((out === null) !== (keyFile === null)) throw new Error('--out and --key-file are for test runs and go together.');
  return { channel, drafts, renew, first, spare, out, keyFile };
}

/** The draft, which git has to hold as it is before a real publish. */
function draftIn(folder: string, channel: UpdateChannel, committed: boolean): ChannelDraft {
  const name = `${channel}.json`;
  const text = readFileSync(join(folder, name), 'utf8');
  if (committed) {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    let kept: string | null = null;
    try {
      kept = git('show', `HEAD:./${name}`);
    } catch {
      // Not in the last commit, or not in a repository.
    }
    if (kept !== text) throw new Error(`Commit ${join(folder, name)} first, so git records what is published.`);
  }
  return readDraft(JSON.parse(text), channel);
}

async function evidenceFor(next: ChannelFile, beta: ChannelFile | null, deps: ChannelPublishDeps): Promise<ChannelEvidence> {
  const evidence: ChannelEvidence = { beta, images: {}, repositories: {} };
  for (const { id, ref } of next.addons) {
    evidence.repositories[id] ??= await deps.stackRepository(id);
    const image = parseImageRef(ref);
    if (image?.tag) evidence.images[ref] = await deps.resolveIndex(image.repository, image.tag);
  }
  return evidence;
}

/**
 * Checks, shows, signs and uploads one channel's file. `folder` is what relative paths start from.
 * Throws with a message for the terminal when it refuses; nothing is uploaded then.
 */
export async function publishChannel(
  folder: string,
  options: ChannelPublishOptions,
  pinnedKeys: readonly string[],
  deps: ChannelPublishDeps
): Promise<void> {
  const { channel, drafts, first } = options;
  const out = options.out === null ? null : resolve(folder, options.out);
  const testKey = options.keyFile === null ? null : privateKeyPem(readFileSync(resolve(folder, options.keyFile), 'utf8'));
  const publicKeys = testKey === null ? pinnedKeys : [publicKeyOf(testKey)];
  if (publicKeys.length === 0) throw new Error('The app pins no channel keys. Run bun run channel:keys first.');

  const publishedOn = async (which: UpdateChannel): Promise<NonNullable<ReturnType<typeof parseChannelFile>> | null> => {
    const file = out === null ? null : join(out, channelFileName(which));
    const bytes = file === null ? await deps.download(which) : existsSync(file) ? readFileSync(file) : null;
    if (bytes === null) return null;
    const read = readChannel(bytes, publicKeys, which);
    // Its serial can't be trusted, and a guess below it would be ignored by every app.
    if (typeof read === 'string') throw new Error(`The published ${which} file is ${read}. Find out why before publishing over it.`);
    return read;
  };

  const live = await publishedOn(channel);
  const published = live?.file ?? null;
  const dropped = (live?.dropped ?? []).map(({ index, reason }) => `The app drops published entry ${index + 1}: ${reason}.`);
  if (options.renew && dropped.length > 0) throw new Error(`${dropped.join('\n')}\nPublish a draft instead of renewing.`);
  for (const line of dropped) deps.print(line);
  if (published === null) {
    if (options.renew) throw new Error(`There is nothing to renew on ${channel}.`);
    if (!first) throw new Error(`Nothing is published on ${channel}. If nothing ever was, pass --first. If an upload was cut short, upload the file it kept instead.`);
    deps.print(`Nothing is published on ${channel}, so this is serial 1. An app that has already accepted a file there ignores it.`);
  }
  const draft = drafts === null ? { channel, addons: published?.addons ?? [] } : draftIn(resolve(folder, drafts), channel, out === null);
  const body = Buffer.from(JSON.stringify(nextChannelFile(published, draft, new Date(deps.now()))));
  const next = parseWhole(JSON.parse(body.toString('utf8')), channel);

  const beta = channel === 'stable' ? ((await publishedOn('beta'))?.file ?? null) : null;
  const problems = channelProblems(published, next, await evidenceFor(next, beta, deps));
  if (problems.length > 0) throw new Error(`Nothing was published.\n${problems.join('\n')}`);

  const changes = channelChanges(published, next);
  for (const line of changes.length > 0 ? changes : ['No add-on version changes.']) deps.print(line);
  deps.print(`Serial ${next.serial}, valid from ${next.issued} to ${next.expires}.`);
  if (!(await deps.confirm(`Sign and publish this to ${channel}?`))) throw new Error('Stopped. Nothing was published.');

  const bytes = Buffer.from(sealEnvelope(body, testKey ?? privateKeyPem(await deps.readKey(options.spare))));
  if (typeof readChannel(bytes, publicKeys, channel) === 'string') throw new Error('The app doesn’t pin that key. Nothing was published.');

  if (out !== null) {
    const file = join(out, channelFileName(channel));
    mkdirSync(out, { recursive: true });
    writeFileSync(file, bytes);
    deps.print(`Wrote ${file}`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'channel-publish-'));
  const file = join(dir, channelFileName(channel));
  writeFileSync(file, bytes);
  deps.print(`Uploading. If this is cut short, finish it before publishing anything else:\n${uploadCommand(file)}`);
  try {
    await deps.upload(file);
  } catch {
    // The upload removes the old file first, so its serial can be gone from the release.
    throw new Error(`The upload failed. The signed file is kept. Upload it again before publishing anything else:\n${uploadCommand(file)}`);
  }
  rmSync(dir, { recursive: true, force: true });
  if (!(await served(bytes, () => deps.download(channel), deps))) {
    throw new Error(
      `The upload finished, but GitHub doesn’t serve the signed file yet. Wait until bun run channel:check shows serial ${next.serial} on ${channel}.`
    );
  }
  deps.print(`Published serial ${next.serial} on ${channel}.`);
}
