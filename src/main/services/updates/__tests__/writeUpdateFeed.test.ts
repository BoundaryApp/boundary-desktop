import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseUpdateInfo } from 'electron-updater/out/providers/Provider';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import {
  buildChannelFile,
  buildFeed,
  feedLabel,
  parseOptions,
  pinnedStackVersion,
} from '../../../../../scripts/write-update-feed.mjs';

const release = {
  version: '0.0.1',
  url: 'https://example.com/a.zip',
  sha256: 'ab',
  size: 1,
  notes: 'Line',
  pubDate: '2026-11-02T18:00:00Z',
};

describe('write-update-feed', () => {
  it('finds the pinned stack version in the constants file', () => {
    const source = readFileSync('src/shared/assistantStackConstants.ts', 'utf8');
    expect(pinnedStackVersion(source)).toBe(SOVEREIGN_AGENT_STACK_VERSION);
  });

  it('labels a final release above its RCs on the beta feed only', () => {
    expect(feedLabel('beta', '0.0.1')).toBe('0.0.1-rc.999999');
    expect(feedLabel('stable', '0.0.1')).toBe('0.0.1');
    expect(feedLabel('beta', '0.0.1-rc.10')).toBe('0.0.1-rc.10');
  });

  it('keeps the real version in updateTo under a label', () => {
    const feed = buildFeed({ ...release, channel: 'beta', stackVersion: undefined });
    expect(feed.currentRelease).toBe('0.0.1-rc.999999');
    expect(feed.releases[0].version).toBe('0.0.1-rc.999999');
    expect(feed.releases[0].updateTo.version).toBe('0.0.1');
    expect(feed.releases[0].updateTo.sha256).toBe('ab');
  });

  it('writes a channel file electron-updater reads, with the real version and no label', async () => {
    const text = JSON.stringify(buildChannelFile({ ...release, sha512: 'cd', stackVersion: 'v0.3.7' }));
    const info = parseUpdateInfo(text, 'beta-darwin-arm64-mac.yml', new URL('https://x.test/'));
    expect(info).toMatchObject({
      version: '0.0.1',
      releaseNotes: 'Line',
      stackVersion: 'v0.3.7',
      files: [{ url: 'https://example.com/a.zip', sha512: 'cd', size: 1 }],
    });
  });

  describe('command line', () => {
    const base = ['--channel', 'beta', '--version', '0.0.1-labs.16', '--repo', 'o/r', '--out', 'f.json'];

    it('defaults to darwin, which needs the channel file', () => {
      expect(() => parseOptions([...base, '--zip', 'a.zip'])).toThrow('--channel-out');
      expect(parseOptions([...base, '--zip', 'a.zip', '--channel-out', 'f.yml'])).toMatchObject({
        platform: 'darwin',
        channelOut: 'f.yml',
      });
    });

    it('writes the JSON feed only for win32', () => {
      const nupkg = 'boundary_labs-0.0.1-labs16-full.nupkg';
      expect(parseOptions([...base, '--platform', 'win32', '--zip', nupkg])).toMatchObject({
        platform: 'win32',
        zip: nupkg,
        channelOut: undefined,
      });
      expect(() =>
        parseOptions([...base, '--platform', 'win32', '--zip', nupkg, '--channel-out', 'f.yml'])
      ).toThrow('win32 has the JSON feed only');
    });

    it('rejects an unknown platform or argument', () => {
      expect(() => parseOptions([...base, '--zip', 'a', '--platform', 'linux'])).toThrow('--platform');
      expect(() => parseOptions([...base, '--zip', 'a', '--channel-out', 'f', '--zips', 'b'])).toThrow(
        'Unknown argument: --zips'
      );
    });
  });

  it('keeps the dotted Labs version as currentRelease, which names the Windows bucket folder', () => {
    const feed = buildFeed({ ...release, version: '0.0.1-labs.16', channel: 'beta', stackVersion: undefined });
    expect(feed.currentRelease).toBe('0.0.1-labs.16');
  });
});
