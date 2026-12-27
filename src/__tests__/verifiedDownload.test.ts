import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECHECK_AFTER_MS, verifyDownload } from '../../scripts/verified-download.mjs';

const url = 'https://example.com/stack.zip';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const expected = hash('stack');
const start = 1_800_000_000_000;
const expired = start + RECHECK_AFTER_MS;

const serves = (body: string, status = 200) => vi.fn(async () => new Response(body, { status }));
const offline = () =>
  vi.fn(async (): Promise<Response> => {
    throw new TypeError('fetch failed', { cause: new Error('connect timeout') });
  });

describe('verifyDownload', () => {
  let cacheDir: string;
  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'verified-download-'));
  });
  afterEach(() => rmSync(cacheDir, { recursive: true, force: true }));

  const verify = (fetchUrl: ReturnType<typeof serves>, options = {}) =>
    verifyDownload({ url, expected, cacheDir, fetchUrl, now: start, ...options });

  it('downloads once, then answers from the record until it expires', async () => {
    expect(await verify(serves('stack'))).toMatchObject({ ok: true, source: 'download' });

    const again = serves('stack');
    expect(await verify(again, { now: expired - 1 })).toMatchObject({ source: 'record', matchedAt: start });
    expect(again).not.toHaveBeenCalled();
    expect(await verify(again, { now: expired })).toMatchObject({ source: 'download' });
  });

  it('downloads again when the checksum or the URL changes', async () => {
    await verify(serves('stack'));
    const fetchUrl = serves('new');
    expect(await verify(fetchUrl, { expected: hash('new') })).toMatchObject({ source: 'download' });
    expect(await verify(fetchUrl, { url: 'https://example.com/other.zip' })).toMatchObject({ ok: false });
    expect(fetchUrl).toHaveBeenCalledTimes(2);
  });

  it('fails on a wrong checksum, records nothing, and ignores an expired match', async () => {
    const wrong = { ok: false, reason: expect.stringContaining(`actual ${hash('changed')}`) };
    expect(await verify(serves('changed'))).toEqual(wrong);
    expect(readdirSync(cacheDir)).toEqual([]);

    await verify(serves('stack'));
    expect(await verify(serves('changed'), { now: expired })).toEqual(wrong);
  });

  it.each([
    ['no connection', offline],
    ['a server error', () => serves('', 503)],
    ['rate limiting', () => serves('', 429)],
  ])('with %s, passes on an expired match and fails without one', async (_name, unavailable) => {
    expect(await verify(unavailable())).toMatchObject({ ok: false });
    await verify(serves('stack'));
    expect(await verify(unavailable(), { now: expired })).toMatchObject({ ok: true, source: 'old-record', matchedAt: start });
  });

  it('fails when the file is gone, even with an expired match', async () => {
    await verify(serves('stack'));
    expect(await verify(serves('', 404), { now: expired })).toMatchObject({ ok: false });
  });

  it('downloads when the record is unreadable or dated in the future', async () => {
    await verify(serves('stack'));
    expect(await verify(serves('stack'), { now: start - 1 })).toMatchObject({ source: 'download' });
    writeFileSync(join(cacheDir, readdirSync(cacheDir)[0]!), '{');
    expect(await verify(serves('stack'))).toMatchObject({ source: 'download' });
  });

  it('downloads every time without a cache folder', async () => {
    const fetchUrl = serves('stack');
    await verify(fetchUrl, { cacheDir: null });
    await verify(fetchUrl, { cacheDir: null });
    expect(fetchUrl).toHaveBeenCalledTimes(2);
  });
});
