import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pinned = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock('../catalogKeys', () => ({
  get CATALOG_PUBLIC_KEYS() {
    return pinned.keys;
  },
}));

import { CATALOG_URL } from '../catalogEnvelope';
import { createCatalogSource } from '../createCatalogSource';

const resourcesDir = path.resolve(__dirname, '../../../../../../resources');
const OVERRIDE_URL = 'http://localhost:5320/catalog.json';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const override = { BOUNDARY_CATALOG_URL: OVERRIDE_URL, BOUNDARY_CATALOG_PUBLIC_KEY: PEM };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'catalog-source-'));
  pinned.keys = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Refreshes once; returns the URLs fetched and the source. */
async function refreshed(opts: { isPackaged: boolean; env?: NodeJS.ProcessEnv }) {
  const publishedAt = new Date().toISOString();
  const body = Buffer.from(JSON.stringify({ format: 1, publishedAt, models: [], providers: [] }));
  const file = JSON.stringify({ body: body.toString('base64'), signature: sign(null, body, privateKey).toString('base64') });
  const fetchImpl = vi.fn(async (_input: string | URL | Request) => new Response(file));
  const source = createCatalogSource({ resourcesDir, dir, isPackaged: opts.isPackaged, env: opts.env ?? {}, fetchImpl: fetchImpl as typeof fetch, log: vi.fn() });
  if (!source) throw new Error('no source');
  await source.refresh();
  return { urls: fetchImpl.mock.calls.map(([input]) => String(input)), source, publishedAt };
}

describe('createCatalogSource', () => {
  it('fetches the published catalog in a packaged build with pinned keys', async () => {
    pinned.keys = [PEM];
    const { urls, source, publishedAt } = await refreshed({ isPackaged: true });
    expect(urls).toEqual([CATALOG_URL]);
    expect(source.snapshot().publishedAt).toBe(publishedAt);
  });

  it('ignores the override in a packaged build', async () => {
    pinned.keys = [PEM];
    expect((await refreshed({ isPackaged: true, env: override })).urls).toEqual([CATALOG_URL]);
    pinned.keys = [];
    expect((await refreshed({ isPackaged: true, env: override })).urls).toEqual([]);
  });

  it('uses the override in an unpackaged run', async () => {
    const { urls, source, publishedAt } = await refreshed({ isPackaged: false, env: override });
    expect(urls).toEqual([OVERRIDE_URL]);
    expect(source.snapshot().publishedAt).toBe(publishedAt);
  });

  it('does not fetch unpackaged without the whole override, or packaged with no pinned keys', async () => {
    expect((await refreshed({ isPackaged: true })).urls).toEqual([]);
    pinned.keys = [PEM];
    expect((await refreshed({ isPackaged: false })).urls).toEqual([]);
    expect((await refreshed({ isPackaged: false, env: { BOUNDARY_CATALOG_URL: OVERRIDE_URL } })).urls).toEqual([]);
    expect((await refreshed({ isPackaged: false, env: { BOUNDARY_CATALOG_PUBLIC_KEY: PEM } })).urls).toEqual([]);
  });

  it('is null when the bundled catalog can’t be read', () => {
    expect(createCatalogSource({ resourcesDir: dir, dir, isPackaged: true, env: {}, fetchImpl: fetch, log: vi.fn() })).toBeNull();
  });
});
