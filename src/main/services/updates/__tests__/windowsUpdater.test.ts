import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateSnapshot } from '../../../../shared/types/updates';
import { UpdateService, type FeedKey, type UpdateStoreShape } from '../UpdateService';
import { WindowsUpdater } from '../windowsUpdater';

const KEY = '0123abcd';

/**
 * Electron's autoUpdater on Windows, as its docs describe: `checkForUpdates()` emits
 * `update-available` and downloads at once, then `update-downloaded`, with no progress events
 * between; or `update-not-available`; or `error`. Each test decides which.
 */
class FakeSquirrel extends EventEmitter {
  feedURL: string | null = null;
  setFeedURL = vi.fn(({ url }: { url: string }) => {
    this.feedURL = url;
  });
  checkForUpdates = vi.fn(() => {
    this.emit('checking-for-update');
  });
  finishDownload() {
    this.emit('update-available');
    this.emit('update-downloaded', {}, 'notes', '0.0.1-rc17', new Date(), this.feedURL);
  }
}

/** The JSON feed scripts/write-update-feed.mjs writes with --platform win32. */
function jsonFeed(version: string) {
  return {
    currentRelease: version,
    releases: [
      {
        version,
        updateTo: {
          name: `Boundary ${version}`,
          version,
          url: `builds/${version}/win32-x64/boundary-${version}-full.nupkg`,
          sha256: 'ab',
          size: 150_000_000,
          notes: 'First line\nSecond line',
          stackVersion: 'v0.3.18',
        },
      },
    ],
  };
}

function setup({ feedVersion = '0.0.1-rc.17', status = 200 } = {}) {
  const squirrel = new FakeSquirrel();
  const fetch = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) =>
    status === 200 ? Response.json(jsonFeed(feedVersion)) : new Response('Unauthorized', { status })
  );
  const feedKey: FeedKey = { stored: () => true, read: async () => KEY, write: async () => undefined };
  const updater = new WindowsUpdater({
    currentVersion: '0.0.1-rc.16',
    feedBase: 'https://updates.example.com/feed/',
    readKey: feedKey.read,
    squirrel,
    fetch,
  });
  const values: UpdateStoreShape = {};
  const installAndRestart = vi.fn();
  const log = vi.fn();
  const service = new UpdateService({
    currentVersion: '0.0.1-rc.16',
    stackVersion: 'v0.3.18',
    platform: 'win32',
    arch: 'x64',
    feedBase: 'https://updates.example.com/feed/',
    inApplications: () => true,
    feedKey,
    updater,
    squirrel,
    store: {
      get: (key) => values[key],
      set: (key, value) => {
        values[key] = value as never;
      },
    },
    runningWork: async () => [],
    callLive: () => false,
    installAndRestart,
    onChange: vi.fn(),
    log,
  });
  return { service, squirrel, fetch, installAndRestart, log, values };
}

async function available(service: UpdateService): Promise<UpdateSnapshot> {
  const snapshot = await service.check({ manual: false });
  expect(snapshot.phase).toBe('available');
  return snapshot;
}

describe('WindowsUpdater', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('checks the Windows JSON feed with the key as a bearer header', async () => {
    const { service, fetch } = setup();
    const snapshot = await available(service);
    expect(fetch).toHaveBeenCalledWith('https://updates.example.com/feed/beta-win32-x64.json', {
      headers: { Authorization: `Bearer ${KEY}` },
    });
    expect(snapshot).toMatchObject({
      version: '0.0.1-rc.17',
      summary: ['First line', 'Second line'],
      size: 150_000_000,
      stackChanges: false,
    });
  });

  it('offers nothing when the feed names this version or an older one', async () => {
    for (const feedVersion of ['0.0.1-rc.16', '0.0.1-rc.9']) {
      const { service } = setup({ feedVersion });
      expect((await service.check({ manual: false })).phase).toBe('idle');
    }
  });

  it('orders rc.10 after rc.9, as the feed check reads the dotted version', async () => {
    const squirrel = new FakeSquirrel();
    const updater = new WindowsUpdater({
      currentVersion: '0.0.1-rc.9',
      feedBase: 'https://x.test/feed',
      readKey: async () => KEY,
      squirrel,
      fetch: async () => Response.json(jsonFeed('0.0.1-rc.10')),
    });
    updater.channel = 'beta-win32-x64';
    expect((await updater.checkForUpdates())?.isUpdateAvailable).toBe(true);
  });

  it('reports a rejected key as a key error', async () => {
    const { service } = setup({ status: 401 });
    expect((await service.check({ manual: false })).error).toBe('key');
  });

  it('downloads through Squirrel with the key in the feed path, then is ready to restart', async () => {
    const { service, squirrel, installAndRestart, values } = setup();
    await available(service);
    expect(squirrel.checkForUpdates).not.toHaveBeenCalled();

    const downloading = service.download();
    await vi.advanceTimersByTimeAsync(0);
    expect(downloading).toMatchObject({ phase: 'downloading', downloadPercent: null });
    expect(squirrel.setFeedURL).toHaveBeenCalledWith({
      url: `https://updates.example.com/feed/win32-x64/${KEY}`,
    });
    expect(squirrel.checkForUpdates).toHaveBeenCalledOnce();

    squirrel.finishDownload();
    expect(service.snapshot()).toMatchObject({ phase: 'ready', downloadPercent: null });
    expect(values.installing).toEqual({ version: '0.0.1-rc.17', summary: ['First line', 'Second line'] });

    await service.restart({ force: false });
    expect(installAndRestart).toHaveBeenCalledOnce();
  });

  it('fails the download on a Squirrel error, and Try again starts Squirrel again', async () => {
    const { service, squirrel, log } = setup();
    await available(service);
    service.download();
    await vi.advanceTimersByTimeAsync(0);
    squirrel.emit('error', Object.assign(new Error('Update.exe failed'), { code: 'ERR_SQUIRREL' }));
    expect(service.snapshot()).toMatchObject({ phase: 'available', error: 'download' });
    expect(log).toHaveBeenCalledWith('update download failed', { reason: 'ERR_SQUIRREL' });

    service.download();
    await vi.advanceTimersByTimeAsync(0);
    expect(squirrel.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('fails the download when Squirrel finds nothing newer in RELEASES', async () => {
    const { service, squirrel } = setup();
    await available(service);
    service.download();
    await vi.advanceTimersByTimeAsync(0);
    squirrel.emit('update-not-available');
    expect(service.snapshot()).toMatchObject({ phase: 'available', error: 'download' });
  });

  it('waits 15 minutes, not 60 seconds, since Squirrel reports no progress', async () => {
    const { service, squirrel, log } = setup();
    await available(service);
    service.download();
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(service.snapshot().phase).toBe('downloading');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.snapshot()).toMatchObject({ phase: 'available', error: 'download' });
    expect(log).toHaveBeenCalledWith('update download failed', { reason: 'stalled' });

    // Squirrel can't be stopped. Try again waits for the run still going rather than start another.
    service.download();
    await vi.advanceTimersByTimeAsync(0);
    expect(squirrel.checkForUpdates).toHaveBeenCalledOnce();
    squirrel.finishDownload();
    expect(service.snapshot().phase).toBe('ready');
  });
});
