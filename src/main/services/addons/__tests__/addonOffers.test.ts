import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAddonEntry } from '../../channel/channelFile';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import type { StackFiles } from '../../stackHost/types';
import type { AddonVersionRecords } from '../addonVersionStore';

const h = vi.hoisted(() => ({
  kind: 'managed' as 'managed' | 'local',
  root: '/stack' as string | null,
  stackVersion: 'v0.3.25' as string | null,
  entries: [] as unknown[],
  files: null as unknown,
  records: { installed: {}, failed: [] as unknown[], pending: null as unknown },
}));

vi.mock('../../assistant/localStackMode', () => ({ stackMode: () => ({ kind: h.kind }) }));
vi.mock('../../assistant/resolveAssistantRoot', () => ({ tryResolveAssistantRoot: () => ({ root: h.root }) }));
vi.mock('../../assistant/provisionSovereignStack', () => ({ installedStackVersion: () => h.stackVersion }));
vi.mock('../../channel/currentChannel', () => ({ channelAddons: () => h.entries }));
vi.mock('../../stackHost/activeStack', () => ({ stackFilesAt: () => h.files }));
vi.mock('../addonVersionStore', () => ({ readAddonVersions: () => h.records }));

import { currentOffer, offerFor } from '../addonOffers';

const digest = (c: string) => `@sha256:${c.repeat(64)}`;

function entry(change: Partial<ChannelAddonEntry> = {}): ChannelAddonEntry {
  const version = change.version ?? '2.50.16';
  return {
    id: 'n8n',
    version,
    key: 'N8N_IMAGE',
    ref: `n8nio/n8n:${version}${digest('a')}`,
    stack: ['v0.3.25'],
    migrates: false,
    summary: ['Fixes.'],
    notes: null,
    ...change,
  };
}

type Input = Parameters<typeof offerFor>[0];

/** The offer for a stack on 2.50.8 with one good entry, with `change` applied. */
const offer = (change: Partial<Input> = {}) =>
  offerFor({
    id: 'n8n',
    entries: [entry()],
    stackVersion: 'v0.3.25',
    defaultRef: 'n8nio/n8n:2.50.8',
    installedRef: 'n8nio/n8n:2.50.8',
    failed: [],
    ...change,
  });

const failure = (ref: string): AddonVersionRecords['failed'][number] => ({
  id: 'n8n',
  ref,
  version: '2.50.16',
  at: '2026-12-28T12:00:00.000Z',
});

describe('offerFor', () => {
  it('offers a newer version tested on this stack', () => {
    expect(offer()).toEqual({
      id: 'n8n',
      version: '2.50.16',
      ref: `n8nio/n8n:2.50.16${digest('a')}`,
      key: 'N8N_IMAGE',
      summary: ['Fixes.'],
      notes: null,
    });
  });

  it.each<[string, Partial<Input>]>([
    ['another add-on’s entry', { entries: [entry({ id: 'lightrag' })] }],
    ['another stack release', { entries: [entry({ stack: ['v0.3.25'] })], stackVersion: 'v0.3.26' }],
    ['an unknown stack release', { stackVersion: null }],
    ['a version that migrates data', { entries: [entry({ migrates: true })] }],
    ['migrates left out', { entries: [entry({ migrates: undefined })] }],
    ['another repository', { entries: [entry({ ref: `ghcr.io/evil/n8n:2.50.16${digest('a')}` })] }],
    ['a stack with no default image', { defaultRef: null }],
    ['the installed version with another digest', { installedRef: `n8nio/n8n:2.50.16${digest('b')}` }],
    ['an older version', { installedRef: 'n8nio/n8n:2.51.0' }],
    ['an installed tag that isn’t a version', { installedRef: 'n8nio/n8n:latest' }],
    ['an unreadable installed image', { installedRef: null }],
    ['an image that failed here', { failed: [failure(`n8nio/n8n:2.50.16${digest('a')}`)] }],
  ])('offers nothing for %s', (_name, change) => {
    expect(offer(change)).toBeNull();
  });

  it('reads Docker Hub’s long name as the same repository', () => {
    expect(offer({ entries: [entry({ ref: `docker.io/n8nio/n8n:2.50.16${digest('a')}` })] })?.version).toBe('2.50.16');
    expect(offer({ defaultRef: 'docker.io/n8nio/n8n:2.50.8' })?.version).toBe('2.50.16');
  });

  it('offers a version again once it’s published with another digest', () => {
    const failed = [failure(`n8nio/n8n:2.50.16${digest('b')}`)];
    expect(offer({ failed })?.ref).toBe(`n8nio/n8n:2.50.16${digest('a')}`);
  });

  it('picks the highest version, whatever the order', () => {
    const entries = [entry({ version: '2.50.9' }), entry({ version: '2.50.16' }), entry({ version: '2.50.12' })];
    expect(offer({ entries })?.version).toBe('2.50.16');
    expect(offer({ entries, failed: [failure(entries[1].ref)] })?.version).toBe('2.50.12');
  });
});

describe('currentOffer', () => {
  beforeEach(() => {
    h.kind = 'managed';
    h.root = '/stack';
    h.stackVersion = 'v0.3.25';
    h.entries = [entry()];
    h.records = { installed: {}, failed: [], pending: null };
    h.files = createFakeStackFiles({
      'stack:.env': 'N8N_IMAGE=n8nio/n8n:2.50.8\n',
      'stack:addons/n8n/compose.yml': 'image: ${N8N_IMAGE:-n8nio/n8n:2.50.8}\n',
    });
  });

  it('reads the installed stack, its image and the failures', async () => {
    expect((await currentOffer('n8n'))?.version).toBe('2.50.16');
    h.records = { ...h.records, failed: [failure(entry().ref)] };
    expect(await currentOffer('n8n')).toBeNull();
  });

  it('asked for one image, offers that one even after it failed here', async () => {
    const [older, newer] = [entry({ version: '2.50.12' }), entry()];
    h.entries = [older, newer];
    h.records = { ...h.records, failed: [failure(older.ref)] };
    expect((await currentOffer('n8n', older.ref))?.version).toBe('2.50.12');
    expect(await currentOffer('n8n', 'n8nio/n8n:2.50.13')).toBeNull();
    h.stackVersion = 'v0.3.26';
    expect(await currentOffer('n8n', older.ref)).toBeNull();
  });

  it('judges the stack as it is, not as this build would install it', async () => {
    h.stackVersion = 'v0.3.24';
    expect(await currentOffer('n8n')).toBeNull();
  });

  it('offers nothing on a developer’s checkout, or with no stack on this computer', async () => {
    h.kind = 'local';
    expect(await currentOffer('n8n')).toBeNull();
    h.kind = 'managed';
    h.root = null;
    expect(await currentOffer('n8n')).toBeNull();
  });

  it('reads no files when nothing is published for the add-on', async () => {
    h.files = new Proxy({} as StackFiles, {
      get: () => {
        throw new Error('read');
      },
    });
    expect(await currentOffer('twenty')).toBeNull();
  });
});
