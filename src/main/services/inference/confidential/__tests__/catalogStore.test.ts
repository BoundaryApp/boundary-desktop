import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGNED_FILE_SIZE_LIMIT, SIGNED_FILE_TIMEOUT_MS } from '../../../../signedEnvelope';
import { CATALOG_FUTURE_LIMIT_MS, CATALOG_STALE_AFTER_MS, CatalogStore } from '../catalogStore';

const URL = 'https://catalog.example.com/confidential/catalog.json';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const spare = generateKeyPairSync('ed25519');
const SPARE_PEM = spare.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const other = generateKeyPairSync('ed25519');

function catalogBytes(publishedAt: string, extra: Record<string, unknown> = {}): Buffer {
  return Buffer.from(
    JSON.stringify({
      format: 1,
      publishedAt,
      models: [{ id: 'qwen', name: 'Qwen 3.8 27B' }],
      providers: [],
      ...extra,
    })
  );
}

function signed(body: Buffer, key = privateKey): string {
  return sign(null, body, key).toString('base64');
}

function envelope(body: Buffer, signature: string): string {
  return JSON.stringify({ body: body.toString('base64'), signature });
}

/** Serves any bytes at the catalog URL and 404 elsewhere. */
function raw(text: string, status = 200): typeof fetch {
  return (async (input: string | URL | Request) =>
    String(input) === URL ? new Response(text, { status }) : new Response('not found', { status: 404 })) as typeof fetch;
}

/** Serves one signed catalog. */
function server(body: Buffer, signature: string, status = 200): typeof fetch {
  return raw(envelope(body, signature), status);
}

let dir: string;
let now = Date.parse('2026-11-08T12:00:00Z');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'catalog-store-'));
  now = Date.parse('2026-11-08T12:00:00Z');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function store(fetchImpl: typeof fetch, baselinePublishedAt: string | null = null): CatalogStore {
  return new CatalogStore({ dir, url: URL, publicKeys: [PUBLIC_PEM, SPARE_PEM], baselinePublishedAt, fetchImpl, now: () => now });
}

describe('CatalogStore', () => {
  it('stores a verified catalog and returns it after a restart', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    const first = await store(server(body, signed(body))).refresh();
    expect(first.lastRefresh?.status).toBe('updated');
    expect(first.catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');

    const reloaded = await store(server(Buffer.from(''), '', 503)).load();
    expect(reloaded.catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
    expect(reloaded.lastRefresh).toBeNull();
  });

  it('rejects a bad signature and keeps the cached catalog', async () => {
    const good = catalogBytes('2026-11-08T00:00:00Z');
    await store(server(good, signed(good))).refresh();
    const newer = catalogBytes('2026-11-09T00:00:00Z');
    const result = await store(server(newer, signed(newer, other.privateKey))).refresh();
    expect(result.lastRefresh?.status).toBe('bad-signature');
    expect(result.catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
  });

  it('rejects an older validly signed catalog', async () => {
    const current = catalogBytes('2026-11-08T00:00:00Z');
    await store(server(current, signed(current))).refresh();
    const older = catalogBytes('2026-11-01T00:00:00Z');
    const result = await store(server(older, signed(older))).refresh();
    expect(result.lastRefresh?.status).toBe('rollback');
    expect(result.catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
  });

  it('reports unchanged for the same publishedAt', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    const s = store(server(body, signed(body)));
    await s.refresh();
    expect((await s.refresh()).lastRefresh?.status).toBe('unchanged');
  });

  it('reports unreachable on a 503 and on a thrown fetch', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    await store(server(body, signed(body))).refresh();
    const down = await store(server(body, signed(body), 503)).refresh();
    expect(down.lastRefresh?.status).toBe('unreachable');
    const thrown = await store((async () => {
      throw new Error('offline');
    }) as typeof fetch).refresh();
    expect(thrown.lastRefresh?.status).toBe('unreachable');
    expect(thrown.catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
  });

  it('reports invalid for a signed catalog that fails parseCatalog', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z', { format: 2 });
    const result = await store(server(body, signed(body))).refresh();
    expect(result.lastRefresh?.status).toBe('invalid');
    expect(result.catalog).toBeNull();
  });

  it('ignores a catalog edited on disk', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    await store(server(body, signed(body))).refresh();
    const path = join(dir, 'confidential-catalog.json');
    const envelope = JSON.parse(readFileSync(path, 'utf8')) as { body: string; signature: string };
    const edited = Buffer.from(envelope.body, 'base64').toString('utf8').replace('Qwen', 'Kwen');
    writeFileSync(path, JSON.stringify({ ...envelope, body: Buffer.from(edited).toString('base64') }));
    const loaded = await store(server(body, signed(body))).load();
    expect(loaded.catalog).toBeNull();
    expect(loaded.lastRefresh?.status).toBe('bad-signature');
  });

  it('marks the catalog stale after 7 days', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    const s = store(server(body, signed(body)));
    await s.refresh();
    now = Date.parse('2026-11-08T00:00:00Z') + CATALOG_STALE_AFTER_MS;
    expect(s.snapshot().stale).toBe(false);
    now += 1;
    expect(s.snapshot().stale).toBe(true);
  });

  it('keeps the catalog and its signature together in one file', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    await store(server(body, signed(body))).refresh();
    expect(readdirSync(dir)).toEqual(['confidential-catalog.json']);
  });

  it('runs concurrent refreshes one at a time, so the newest catalog wins on disk and in memory', async () => {
    const v2 = catalogBytes('2026-11-08T00:00:00Z');
    const v3 = catalogBytes('2026-11-09T00:00:00Z');
    const served = [v2, v3];
    let call = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      expect(String(input)).toBe(URL);
      const body = served[Math.min(call++, 1)];
      await new Promise((resolve) => setImmediate(resolve));
      return new Response(envelope(body, signed(body)));
    }) as typeof fetch;
    const s = store(fetchImpl);
    const [first, second] = await Promise.all([s.refresh(), s.refresh()]);
    expect(call).toBe(2);
    expect(first.lastRefresh?.status).toBe('updated');
    expect(second.catalog?.publishedAt).toBe('2026-11-09T00:00:00Z');
    expect(s.snapshot().catalog?.publishedAt).toBe('2026-11-09T00:00:00Z');
    expect((await store(server(Buffer.from(''), '', 503)).load()).catalog?.publishedAt).toBe('2026-11-09T00:00:00Z');
  });

  it('gives up on a fetch that hangs and lets the next refresh run', async () => {
    vi.useFakeTimers();
    try {
      const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as typeof fetch;
      const s = store(hanging);
      await s.load(); // the disk read is real I/O; do it before the fake clock moves
      const first = s.refresh();
      await vi.advanceTimersByTimeAsync(SIGNED_FILE_TIMEOUT_MS);
      expect((await first).lastRefresh?.status).toBe('unreachable');
      const second = s.refresh();
      await vi.advanceTimersByTimeAsync(SIGNED_FILE_TIMEOUT_MS);
      expect((await second).lastRefresh?.status).toBe('unreachable');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the kept catalog when a signed refresh fails to parse', async () => {
    const good = catalogBytes('2026-11-08T00:00:00Z');
    await store(server(good, signed(good))).refresh();
    const bad = catalogBytes('2026-11-09T00:00:00Z', { format: 2 });
    const result = await store(server(bad, signed(bad))).refresh();
    expect(result.lastRefresh?.status).toBe('invalid');
    expect(result.catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
  });

  it('accepts a signature from either pinned key', async () => {
    const first = catalogBytes('2026-11-07T00:00:00Z');
    expect((await store(server(first, signed(first))).refresh()).lastRefresh?.status).toBe('updated');
    const second = catalogBytes('2026-11-08T00:00:00Z');
    expect((await store(server(second, signed(second, spare.privateKey))).refresh()).lastRefresh?.status).toBe('updated');
    expect((await store(raw('', 503)).load()).catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
  });

  it('refuses a signature from a key that is not pinned', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    const result = await store(server(body, signed(body, other.privateKey))).refresh();
    expect(result.lastRefresh?.status).toBe('bad-signature');
    expect(result.catalog).toBeNull();
  });

  it('reads a response that is not an envelope as invalid', async () => {
    expect((await store(raw('<html>')).refresh()).lastRefresh?.status).toBe('invalid');
  });

  it('refuses a response over the size limit', async () => {
    const good = catalogBytes('2026-11-07T00:00:00Z');
    await store(server(good, signed(good))).refresh();
    const body = catalogBytes('2026-11-08T00:00:00Z');
    const text = envelope(body, signed(body));
    const over = await store(raw(text.padEnd(SIGNED_FILE_SIZE_LIMIT + 1))).refresh();
    expect(over.lastRefresh?.status).toBe('invalid');
    expect(over.catalog?.publishedAt).toBe('2026-11-07T00:00:00Z');
    expect((await store(raw(text.padEnd(SIGNED_FILE_SIZE_LIMIT))).refresh()).lastRefresh?.status).toBe('updated');
  });

  it('refuses a catalog dated more than a day ahead', async () => {
    const ahead = catalogBytes(new Date(now + CATALOG_FUTURE_LIMIT_MS + 1).toISOString());
    const refused = await store(server(ahead, signed(ahead))).refresh();
    expect(refused.lastRefresh?.status).toBe('future');
    expect(refused.catalog).toBeNull();
    const atLimit = catalogBytes(new Date(now + CATALOG_FUTURE_LIMIT_MS).toISOString());
    expect((await store(server(atLimit, signed(atLimit))).refresh()).lastRefresh?.status).toBe('updated');
  });

  it('keeps a stored catalog when the clock reads earlier than its date', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    await store(server(body, signed(body))).refresh();
    now = Date.parse('2026-01-01T00:00:00Z');
    expect((await store(raw('', 503)).load()).catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
  });

  it('refuses a catalog older than the baseline with nothing kept', async () => {
    const body = catalogBytes('2026-11-06T00:00:00Z');
    const result = await store(server(body, signed(body)), '2026-11-07T00:00:00Z').refresh();
    expect(result.lastRefresh?.status).toBe('rollback');
    expect(result.catalog).toBeNull();
  });

  it('compares with the baseline when it is newer than the kept catalog', async () => {
    const kept = catalogBytes('2026-11-05T00:00:00Z');
    await store(server(kept, signed(kept))).refresh();
    const between = catalogBytes('2026-11-06T00:00:00Z');
    expect((await store(server(between, signed(between)), '2026-11-07T00:00:00Z').refresh()).lastRefresh?.status).toBe('rollback');
  });

  it('reads the baseline’s own date as unchanged', async () => {
    const body = catalogBytes('2026-11-07T00:00:00Z');
    expect((await store(server(body, signed(body)), '2026-11-07T00:00:00Z').refresh()).lastRefresh?.status).toBe('unchanged');
  });

  it('uses a new catalog this run when it can’t be written', async () => {
    const body = catalogBytes('2026-11-08T00:00:00Z');
    writeFileSync(join(dir, 'file'), '');
    const s = new CatalogStore({ dir: join(dir, 'file'), url: URL, publicKeys: [PUBLIC_PEM], baselinePublishedAt: null, fetchImpl: server(body, signed(body)), now: () => now });
    const result = await s.refresh();
    expect(result.lastRefresh?.status).toBe('updated');
    expect(result.catalog?.publishedAt).toBe('2026-11-08T00:00:00Z');
  });

  it('asks for a fresh copy without cookies', async () => {
    const init = vi.fn();
    await store((async (_input: string | URL | Request, options?: RequestInit) => {
      init(options?.cache, options?.credentials);
      return new Response('', { status: 503 });
    }) as typeof fetch).refresh();
    expect(init).toHaveBeenCalledExactlyOnceWith('no-store', 'omit');
  });
});
