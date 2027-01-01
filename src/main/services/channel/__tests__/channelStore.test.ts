import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateChannel } from '../../../../shared/types/updates';
import { SIGNED_FILE_SIZE_LIMIT, SIGNED_FILE_TIMEOUT_MS } from '../../../signedEnvelope';
import { ChannelStore } from '../channelStore';
import { EXPIRES, active, keyPair, n8nEntry, signedChannel } from './signedChannel';

const DAY_MS = 86_400_000;
const spare = keyPair();
const catalogKey = keyPair();

let dir: string;
let serials: Record<UpdateChannel, number>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'channel-store-'));
  serials = { stable: 0, beta: 0 };
  vi.useFakeTimers({ now: Date.parse('2026-12-29T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function storeWith(fetchImpl: typeof fetch, channel: UpdateChannel = 'stable', log?: (message: string, data?: Record<string, unknown>) => void) {
  return new ChannelStore({
    dir,
    url: `https://updates.example.com/${channel}-channel.json`,
    channel,
    publicKeys: [active.pem, spare.pem],
    serials: { get: () => serials[channel], set: (serial) => void (serials[channel] = serial) },
    fetchImpl,
    log,
  });
}

/** A new store, as after a restart, on the same folder and serials, served `text`. */
function withFile(text: string, channel: UpdateChannel = 'stable', status = 200): ChannelStore {
  return storeWith((async () => new Response(text, { status })) as typeof fetch, channel);
}

const offline = (): ChannelStore => withFile('', 'stable', 404);
const keptPath = (): string => join(dir, 'stable-channel.json');

describe('ChannelStore', () => {
  it('accepts a signed file and returns it after a restart', async () => {
    const store = withFile(signedChannel({}));
    expect(store.current()).toBeNull();
    expect(await store.refresh()).toBe('updated');
    expect(store.current()).toMatchObject({ serial: 5, addons: [{ id: 'n8n', version: '2.50.16' }] });
    expect(serials.stable).toBe(5);
    expect(offline().current()?.serial).toBe(5);
    expect(readdirSync(dir)).toEqual(['stable-channel.json']);
  });

  it('refuses a lower serial and keeps the file it has', async () => {
    await withFile(signedChannel({})).refresh();
    const store = withFile(signedChannel({ serial: 4 }));
    expect(await store.refresh()).toBe('rollback');
    expect(store.current()?.serial).toBe(5);
  });

  it('refuses a lower serial after the kept file is removed', async () => {
    await withFile(signedChannel({})).refresh();
    rmSync(keptPath());
    const store = withFile(signedChannel({ serial: 4 }));
    expect(await store.refresh()).toBe('rollback');
    expect(store.current()).toBeNull();
  });

  it('takes the same file again after the kept copy is removed', async () => {
    await withFile(signedChannel({})).refresh();
    rmSync(keptPath());
    const store = withFile(signedChannel({}));
    expect(await store.refresh()).toBe('updated');
    expect(store.current()?.serial).toBe(5);
  });

  it('refuses other contents under a serial it accepted, and reads the same ones as unchanged', async () => {
    await withFile(signedChannel({})).refresh();
    const other = withFile(signedChannel({ addons: [n8nEntry('2.50.17')] }));
    expect(await other.refresh()).toBe('reused-serial');
    expect(other.current()?.addons[0].version).toBe('2.50.16');
    expect(await withFile(signedChannel({})).refresh()).toBe('unchanged');
    expect(await withFile(signedChannel({}, spare)).refresh()).toBe('unchanged');
  });

  it('accepts the second pinned key and refuses any other', async () => {
    expect(await withFile(signedChannel({}, spare)).refresh()).toBe('updated');
    const store = withFile(signedChannel({ serial: 6 }, catalogKey));
    expect(await store.refresh()).toBe('bad-signature');
    expect(store.current()?.serial).toBe(5);
    expect(serials.stable).toBe(5);
  });

  it('ignores a kept file edited on disk', async () => {
    await withFile(signedChannel({})).refresh();
    const kept = JSON.parse(readFileSync(keptPath(), 'utf8')) as { body: string; signature: string };
    const body = Buffer.from(kept.body, 'base64').toString('utf8').replace('Fixes.', 'Edited.');
    writeFileSync(keptPath(), JSON.stringify({ ...kept, body: Buffer.from(body).toString('base64') }));
    expect(offline().current()).toBeNull();
  });

  it('ignores a kept file older than the last serial it accepted', async () => {
    await withFile(signedChannel({ serial: 6 })).refresh();
    writeFileSync(keptPath(), signedChannel({}));
    expect(offline().current()).toBeNull();
  });

  it('stops returning a file once it expires, without a refresh', async () => {
    const store = withFile(signedChannel({}));
    await store.refresh();
    vi.setSystemTime(Date.parse(EXPIRES) - 1);
    expect(store.current()?.serial).toBe(5);
    vi.setSystemTime(Date.parse(EXPIRES));
    expect(store.current()).toBeNull();
    expect(offline().current()).toBeNull();
  });

  it('returns the file again when a clock that ran ahead is set right', async () => {
    const store = withFile(signedChannel({}));
    await store.refresh();
    vi.setSystemTime(Date.parse(EXPIRES) + DAY_MS);
    expect(await store.refresh()).toBe('expired');
    vi.setSystemTime(Date.parse('2026-12-30T12:00:00Z'));
    expect(store.current()?.serial).toBe(5);
  });

  it('refuses an expired file without raising the stored serial', async () => {
    await withFile(signedChannel({})).refresh();
    const store = withFile(signedChannel({ serial: 9, issued: '2026-12-01T00:00:00Z', expires: '2026-12-02T00:00:00Z' }));
    expect(await store.refresh()).toBe('expired');
    expect(serials.stable).toBe(5);
    expect(store.current()?.serial).toBe(5);
  });

  it('refuses a file issued more than a day ahead', async () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    expect(await withFile(signedChannel({ serial: 9, issued: at(DAY_MS + 1) })).refresh()).toBe('future');
    expect(serials.stable).toBe(0);
    expect(await withFile(signedChannel({ issued: at(DAY_MS) })).refresh()).toBe('updated');
  });

  it('keeps each channel’s file and serial apart', async () => {
    expect(await withFile(signedChannel({ channel: 'beta', serial: 9 }), 'beta').refresh()).toBe('updated');
    const stable = withFile(signedChannel({}));
    expect(await stable.refresh()).toBe('updated');
    expect(stable.current()?.serial).toBe(5);
    expect(withFile('', 'beta', 404).current()?.serial).toBe(9);
    expect(serials).toEqual({ stable: 5, beta: 9 });
  });

  it('refuses a signed file for the other channel', async () => {
    expect(await withFile(signedChannel({ channel: 'beta' })).refresh()).toBe('invalid');
  });

  it('refuses a response over the size limit', async () => {
    const text = signedChannel({});
    expect(await withFile(text.padEnd(SIGNED_FILE_SIZE_LIMIT + 1)).refresh()).toBe('invalid');
    expect(await withFile(text.padEnd(SIGNED_FILE_SIZE_LIMIT)).refresh()).toBe('updated');
  });

  it('keeps an unexpired file through a 404, a failed fetch and a page that isn’t an envelope', async () => {
    await withFile(signedChannel({})).refresh();
    const missing = offline();
    expect(await missing.refresh()).toBe('unreachable');
    expect(missing.current()?.serial).toBe(5);
    const failed = storeWith((async () => {
      throw new Error('offline');
    }) as typeof fetch);
    expect(await failed.refresh()).toBe('unreachable');
    expect(failed.current()?.serial).toBe(5);
    const page = withFile('<html>');
    expect(await page.refresh()).toBe('invalid');
    expect(page.current()?.serial).toBe(5);
  });

  it('gives up on a fetch that hangs and runs the refresh waiting behind it', async () => {
    let calls = 0;
    const store = storeWith(((_input: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls > 1) return Promise.resolve(new Response(signedChannel({})));
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as typeof fetch);
    const [first, second] = [store.refresh(), store.refresh()];
    await vi.advanceTimersByTimeAsync(SIGNED_FILE_TIMEOUT_MS - 1);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBe('unreachable');
    expect(await second).toBe('updated');
  });

  it('uses a file this run when it can’t be written', async () => {
    writeFileSync(join(dir, 'file'), '');
    dir = join(dir, 'file');
    const store = withFile(signedChannel({}));
    expect(await store.refresh()).toBe('updated');
    expect(store.current()?.serial).toBe(5);
    dir = join(dir, '..');
  });

  it('asks for a fresh copy without cookies', async () => {
    const init = vi.fn();
    await storeWith((async (_input: unknown, options?: RequestInit) => {
      init(options?.cache, options?.credentials);
      return new Response('', { status: 503 });
    }) as typeof fetch).refresh();
    expect(init).toHaveBeenCalledExactlyOnceWith('no-store', 'omit');
  });

  it('logs the status, serial and dropped entries, never their contents', async () => {
    const log = vi.fn();
    const text = signedChannel({ addons: [n8nEntry(), { ...n8nEntry(), id: 'not-an-addon' }] });
    await storeWith((async () => new Response(text)) as typeof fetch, 'stable', log).refresh();
    expect(log.mock.calls).toEqual([
      ['update channel file', { channel: 'stable', status: 'updated', serial: 5, dropped: [{ index: 1, reason: 'addon' }] }],
    ]);
  });
});
