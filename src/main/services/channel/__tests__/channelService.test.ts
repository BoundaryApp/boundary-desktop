import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateChannel } from '../../../../shared/types/updates';
import { createChannelService } from '../channelService';
import { EXPIRES, active, keyPair, n8nEntry, signedChannel } from './signedChannel';

const pinned = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock('../channelKeys', () => ({
  get CHANNEL_PUBLIC_KEYS() {
    return pinned.keys;
  },
}));

const BASE = 'https://updates.example.com/feed';
const OVERRIDE = 'http://localhost:5320';
const DAY_MS = 86_400_000;
const testKey = keyPair();
const env = { BOUNDARY_CHANNEL_BASE_URL: OVERRIDE, BOUNDARY_CHANNEL_PUBLIC_KEY: testKey.pem };

let dir: string;
let settings: { channel: UpdateChannel; checksEnabled: boolean };
let serials: Record<string, number> | undefined;
/** What each URL serves; any other is a 404. */
let served: Record<string, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'channel-service-'));
  settings = { channel: 'stable', checksEnabled: true };
  serials = undefined;
  served = {
    [`${BASE}/stable-channel.json`]: signedChannel({}),
    [`${BASE}/beta-channel.json`]: signedChannel({ channel: 'beta', serial: 9, addons: [n8nEntry('2.50.17')] }),
    [`${OVERRIDE}/stable-channel.json`]: signedChannel({ addons: [n8nEntry('2.50.12')] }, testKey),
  };
  pinned.keys = [active.pem];
  vi.useFakeTimers({ now: Date.parse('2026-12-29T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function setup(opts: { isPackaged?: boolean; baseUrl?: string; env?: NodeJS.ProcessEnv; setSerials?: () => void } = {}) {
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const text = served[String(input)];
    return new Response(text ?? '', { status: text === undefined ? 404 : 200 });
  });
  const log = vi.fn();
  const service = createChannelService({
    isPackaged: opts.isPackaged ?? true,
    baseUrl: opts.baseUrl ?? BASE,
    env: opts.env ?? {},
    dir,
    settings: () => settings,
    serials: { get: () => serials, set: opts.setSerials ?? ((next) => void (serials = { ...next })) },
    fetchImpl: fetchImpl as typeof fetch,
    log,
  });
  return { service, log, urls: () => fetchImpl.mock.calls.map(([input]) => String(input)) };
}

const versions = (service: { addons(): { version: string }[] }) => service.addons().map((addon) => addon.version);

describe('createChannelService, where it reads from', () => {
  it('reads the build’s URL with the pinned keys', async () => {
    const { service, urls } = setup();
    await service.refresh();
    expect(urls()).toEqual([`${BASE}/stable-channel.json`]);
    expect(versions(service)).toEqual(['2.50.16']);
  });

  it('takes a build URL that ends in a slash', async () => {
    const { service, urls } = setup({ baseUrl: `${BASE}/` });
    await service.refresh();
    expect(urls()).toEqual([`${BASE}/stable-channel.json`]);
  });

  it('fetches nothing without a build URL or without pinned keys', async () => {
    const noBase = setup({ baseUrl: '' });
    pinned.keys = [];
    const noKeys = setup();
    for (const { service, urls } of [noBase, noKeys]) {
      service.start();
      await service.refresh();
      await vi.advanceTimersByTimeAsync(DAY_MS);
      expect(urls()).toEqual([]);
      expect(service.addons()).toEqual([]);
    }
  });

  it('ignores the environment in a packaged build', async () => {
    const both = setup({ env });
    await both.service.refresh();
    expect(both.urls()).toEqual([`${BASE}/stable-channel.json`]);
    const noBase = setup({ env, baseUrl: '' });
    pinned.keys = [];
    const noKeys = setup({ env });
    await Promise.all([noBase.service.refresh(), noKeys.service.refresh()]);
    expect([...noBase.urls(), ...noKeys.urls()]).toEqual([]);
  });

  it('reads only a whole override in an unpackaged run', async () => {
    const { service, urls } = setup({ isPackaged: false, env });
    await service.refresh();
    expect(urls()).toEqual([`${OVERRIDE}/stable-channel.json`]);
    expect(versions(service)).toEqual(['2.50.12']);
    for (const part of [{}, { BOUNDARY_CHANNEL_BASE_URL: OVERRIDE }, { BOUNDARY_CHANNEL_PUBLIC_KEY: testKey.pem }]) {
      const partial = setup({ isPackaged: false, env: part });
      await partial.service.refresh();
      expect(partial.urls()).toEqual([]);
    }
  });
});

describe('createChannelService, when it fetches', () => {
  it('keeps an unpackaged run’s files and serials apart from the installed app’s', async () => {
    served[`${OVERRIDE}/stable-channel.json`] = signedChannel({ serial: 100 }, testKey);
    await setup({ isPackaged: false, env }).service.refresh();
    const installed = setup();
    await installed.service.refresh();
    expect(versions(installed.service)).toEqual(['2.50.16']);
    expect(serials).toEqual({ 'test-stable': 100, stable: 5 });
    delete served[`${BASE}/stable-channel.json`];
    await setup({ isPackaged: false, env }).service.refresh();
    expect(versions(setup().service)).toEqual(['2.50.16']);
  });

  it('logs settings that can’t be read instead of rejecting', async () => {
    const { service, log } = setup();
    settings = null as unknown as typeof settings;
    await expect(service.refresh()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('update channel refresh failed', { errorName: 'TypeError' });
  });

  it('fetches at the start and every 24 hours, however often it is started', async () => {
    const { service, urls } = setup();
    service.start();
    service.start();
    // Waits for the first fetch, whose file is written on the real disk.
    await service.refresh();
    expect(urls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(urls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(urls()).toHaveLength(3);
  });

  it('fetches nothing with checks off, on a channel change included', async () => {
    settings.checksEnabled = false;
    const { service, urls } = setup();
    service.start();
    settings.channel = 'beta';
    await service.refresh();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(urls()).toEqual([]);
    settings.checksEnabled = true;
    await service.refresh();
    expect(urls()).toEqual([`${BASE}/beta-channel.json`]);
  });

  it('serves the chosen channel’s entries only', async () => {
    const { service } = setup();
    await service.refresh();
    settings.channel = 'beta';
    expect(service.addons()).toEqual([]);
    await service.refresh();
    expect(versions(service)).toEqual(['2.50.17']);
    settings.channel = 'stable';
    expect(versions(service)).toEqual(['2.50.16']);
  });

  it('keeps each channel’s serial in the settings', async () => {
    const { service } = setup();
    await service.refresh();
    settings.channel = 'beta';
    await service.refresh();
    expect(serials).toEqual({ stable: 5, beta: 9 });
  });

  it('treats a stored serial that is not a serial as none', async () => {
    serials = { stable: 'x' } as unknown as typeof serials;
    const { service } = setup();
    await service.refresh();
    expect(serials).toEqual({ stable: 5 });
  });

  it('logs a serial that can’t be stored and takes nothing from the file', async () => {
    const { service, log } = setup({
      setSerials: () => {
        throw new Error('disk full');
      },
    });
    await service.refresh();
    expect(service.addons()).toEqual([]);
    expect(log).toHaveBeenCalledWith('update channel refresh failed', { errorName: 'Error' });
  });
});

describe('createChannelService, onChange', () => {
  it('calls back when the entries change, and not when they don’t', async () => {
    const { service } = setup();
    const changed = vi.fn();
    const off = service.onChange(changed);
    await service.refresh();
    expect(changed).toHaveBeenCalledTimes(1);
    await service.refresh();
    expect(changed).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.parse(EXPIRES));
    await service.refresh();
    expect(changed).toHaveBeenCalledTimes(2);
    off();
    vi.setSystemTime(Date.parse('2026-12-30T12:00:00Z'));
    await service.refresh();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('calls back on a channel change with checks off', async () => {
    const { service } = setup();
    await service.refresh();
    const changed = vi.fn();
    service.onChange(changed);
    settings = { channel: 'beta', checksEnabled: false };
    await service.refresh();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
