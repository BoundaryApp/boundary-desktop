import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_POOL_SETTINGS } from '../../../../../shared/types/confidential';

vi.mock('electron-store', () => ({
  default: class {
    get = (): undefined => undefined;
    set = (): void => undefined;
  },
}));
vi.mock('../../../secrets/osEncryption', () => ({
  isOsEncryptionAvailable: async () => true,
  encryptToBase64: async (value: string) => `sealed:${value}`,
  tryDecryptFromBase64: async (value: string): Promise<string | null> => (value.startsWith('sealed:') ? value.slice(7) : null),
  replaceCiphertext: (): null => null,
}));

import type { ConfidentialAdapter } from '../adapter';
import { ConfidentialStore, type StoredConfidential } from '../confidentialStore';
import { createConfidentialService } from '../createConfidentialService';
import { CatalogSource } from '../catalogSource';
import type { CatalogSnapshot } from '../catalogStore';
import { loadDevCatalog } from '../devProviders';
import { createFakeAdapter } from '../fakeAdapter';
import { SpendLog } from '../spendLog';

const resourcesDir = path.resolve(__dirname, '../../../../../../resources');
const signal = new AbortController().signal;

function memoryStore<T extends object>(data: T) {
  return {
    get: <K extends keyof T>(key: K): T[K] => data[key],
    set: <K extends keyof T>(key: K, value: T[K]): void => {
      data[key] = value;
    },
  };
}

/** A passing scripted adapter standing in for a real one. */
function standIn(providerId: string): ConfidentialAdapter {
  return createFakeAdapter(providerId, { offers: [], balance: null, attestation: 'pass', toolsWork: true, keyResult: 'ok', chatResults: ['ok'] });
}

function serviceWithSpies(dir = resourcesDir, catalogSource?: CatalogSource) {
  const near = vi.fn((_opts: { apiKey: string; models: string[] }) => standIn('near'));
  const prem = vi.fn((_opts: { apiKey: string; models: string[] }) => standIn('prem'));
  const tinfoil = vi.fn((_opts: { apiKey: string; models: string[] }) => standIn('tinfoil'));
  const privatemode = vi.fn((_opts: { apiKey: string; models: string[] }) => standIn('privatemode'));
  const venice = vi.fn((_opts: { apiKey: string; models: string[] }) => standIn('venice'));
  const data: StoredConfidential = { added: [], keys: {}, settings: { ...DEFAULT_POOL_SETTINGS } };
  const service = createConfidentialService({
    enabled: true,
    resourcesDir: dir,
    ...(catalogSource ? { catalogSource } : {}),
    makeStore: () => new ConfidentialStore(memoryStore(data)),
    makeSpendLog: () => new SpendLog(memoryStore({ entries: [] }) as never),
    onChange: vi.fn(),
    liveAdapters: { near: near as never, prem: prem as never, tinfoil: tinfoil as never, privatemode: privatemode as never, venice: venice as never },
  });
  return { service, near, prem, tinfoil, privatemode, venice };
}

describe('createConfidentialService', () => {
  it('says chutes and phala are dev stand-ins and the providers with real adapters are not', () => {
    const { service } = serviceWithSpies();
    expect(service.isDevStandIn('chutes')).toBe(true);
    expect(service.isDevStandIn('phala')).toBe(true);
    for (const id of ['near', 'prem', 'tinfoil', 'privatemode', 'venice', 'unknown']) expect(service.isDevStandIn(id)).toBe(false);
  });

  it('says no provider is a dev stand-in while the pool is off', () => {
    const service = createConfidentialService({ enabled: false, resourcesDir: '/nowhere', makeStore: vi.fn(), makeSpendLog: vi.fn(), onChange: vi.fn() });
    expect(service.isDevStandIn('chutes')).toBe(false);
  });

  it('builds no store when the flag is off, and reports disabled', async () => {
    const makeStore = vi.fn();
    const makeSpendLog = vi.fn();
    const service = createConfidentialService({
      enabled: false,
      resourcesDir: '/nowhere',
      makeStore,
      makeSpendLog,
      onChange: vi.fn(),
    });
    expect(makeStore).not.toHaveBeenCalled();
    expect(await service.spend()).toBeNull();
    expect(await service.state()).toEqual({ enabled: false });
    expect(await service.removeProvider('prem')).toEqual({ enabled: false });
    await service.refreshLive();
    expect(await service.rank('qwen', { privateProject: false })).toBeNull();
    expect(makeStore).not.toHaveBeenCalled();
    expect(makeSpendLog).not.toHaveBeenCalled();
  });

  it('builds the store and the spend log when the flag is on', () => {
    const makeStore = vi.fn(() => ({}) as never);
    const makeSpendLog = vi.fn(() => ({}) as never);
    createConfidentialService({ enabled: true, resourcesDir: '/nowhere', makeStore, makeSpendLog, onChange: vi.fn() });
    expect(makeStore).toHaveBeenCalledTimes(1);
    expect(makeSpendLog).toHaveBeenCalledTimes(1);
  });

  it('builds the real adapter for near, prem, tinfoil and privatemode and dev fakes for the rest', async () => {
    const { service, near, prem, tinfoil, privatemode } = serviceWithSpies();
    for (const id of ['near', 'prem', 'tinfoil', 'privatemode', 'chutes']) expect((await service.addProvider(id, `sk-${id}`)).added).toBe(true);
    expect(near).toHaveBeenCalledTimes(1);
    expect(prem).toHaveBeenCalledTimes(1);
    expect(tinfoil).toHaveBeenCalledTimes(1);
    expect(privatemode).toHaveBeenCalledTimes(1);
    const chutes = await service.adapter('chutes');
    if (!chutes) throw new Error('no chutes adapter');
    const body = JSON.stringify({ model: 'qwen3.8-27b', messages: [{ role: 'user', content: 'hi' }] });
    const result = await chutes.chat(body, signal);
    if (result.ok === false) throw new Error('chat failed');
    expect(await result.response.text()).toContain('Chutes’s dev stand-in');
    expect(near).toHaveBeenCalledTimes(1);
    expect(prem).toHaveBeenCalledTimes(1);
  });

  it('passes Privatemode empty pin lists when the catalog has none, so every manifest is refused', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'confidential-catalog-'));
    try {
      const raw = JSON.parse(readFileSync(path.join(resourcesDir, 'confidential', 'dev-catalog.json'), 'utf8')) as { providers: Record<string, unknown>[] };
      const entry = raw.providers.find((provider) => provider.id === 'privatemode');
      if (entry) {
        delete entry.manifestSha256;
        delete entry.hardwareSha256;
        entry.level = 'B';
      }
      mkdirSync(path.join(dir, 'confidential'));
      writeFileSync(path.join(dir, 'confidential', 'dev-catalog.json'), JSON.stringify(raw));
      const { service, privatemode } = serviceWithSpies(dir);
      await service.addProvider('privatemode', 'sk-privatemode');
      expect(privatemode).toHaveBeenCalledWith(expect.objectContaining({ manifestSha256: [], hardwareSha256: [] }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('venice uses the live adapter', async () => {
    const { service, venice } = serviceWithSpies();
    expect((await service.addProvider('venice', 'sk-venice')).added).toBe(true);
    expect(venice).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'sk-venice',
        models: ['e2ee-qwen3-8-27b', 'e2ee-deepseek-v4-1-flash-1017', 'e2ee-glm-5-3-flash'],
        log: expect.any(Function),
      })
    );
  });

  it('passes the catalog’s provider model ids to each adapter', async () => {
    const { service, near, prem, tinfoil, privatemode } = serviceWithSpies();
    await service.addProvider('near', 'sk-near');
    await service.addProvider('prem', 'sk-prem');
    await service.addProvider('tinfoil', 'sk-tinfoil');
    await service.addProvider('privatemode', 'sk-privatemode');
    expect(near).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'sk-near',
        models: ['Qwen/Qwen3.8-27B', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'z-ai/glm-5.3-flash'],
        log: expect.any(Function),
      })
    );
    expect(prem).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'sk-prem', models: ['qwen38-27b', 'deepseek-v4.1-flash-1017'], log: expect.any(Function) })
    );
    expect(tinfoil).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-tinfoil', models: ['deepseek-v4-1-flash'], log: expect.any(Function) }));
    expect(privatemode).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'sk-privatemode',
        models: ['glm-5.3-flash'],
        manifestSha256: ['c56cd6f5b77bf411034995f5f8688962ed5b3be2452597981747377a233bf73f'],
        hardwareSha256: ['e01d82994eec3966cc9f34e2df62d7e15df595d4e34c8f33eee1fe69ee5d5533'],
        log: expect.any(Function),
      })
    );
  });

  it('builds adapters and stand-ins from the catalog in use', async () => {
    const bundled = loadDevCatalog(resourcesDir)!;
    const pin = 'f'.repeat(64);
    const published = {
      ...bundled,
      publishedAt: '2099-01-01T00:00:00Z',
      providers: bundled.providers.map((p) => (p.id === 'privatemode' ? { ...p, manifestSha256: [pin] } : p)),
    };
    const kept: CatalogSnapshot = { catalog: published, publishedAt: published.publishedAt, stale: false, lastRefresh: null, dropped: [] };
    const store = { load: async () => kept, refresh: async () => kept, snapshot: () => kept };
    const source = new CatalogSource({ bundled, store });
    const { service, privatemode } = serviceWithSpies(resourcesDir, source);
    await service.addProvider('privatemode', 'sk-privatemode');
    expect(privatemode).toHaveBeenLastCalledWith(expect.objectContaining({ manifestSha256: bundled.providers.find((p) => p.id === 'privatemode')?.manifestSha256 }));
    await source.load();
    await service.addProvider('privatemode', 'sk-privatemode');
    expect(privatemode).toHaveBeenLastCalledWith(expect.objectContaining({ manifestSha256: [pin] }));
    expect(await service.state()).toMatchObject({ catalog: { publishedAt: '2099-01-01T00:00:00Z' } });
    expect(service.isDevStandIn('chutes')).toBe(true);
    expect((await service.addProvider('chutes', 'sk-chutes')).added).toBe(true);
  });

  it('names a provider the published catalog withdrew from the bundled one', async () => {
    const bundled = loadDevCatalog(resourcesDir)!;
    const near = bundled.providers.find((p) => p.id === 'near')!;
    const published = { ...bundled, publishedAt: '2099-01-01T00:00:00Z', providers: bundled.providers.filter((p) => p.id !== 'near') };
    let kept: CatalogSnapshot = { catalog: null, publishedAt: null, stale: false, lastRefresh: null, dropped: [] };
    const store = { load: async () => kept, refresh: async () => kept, snapshot: () => kept };
    const source = new CatalogSource({ bundled, store });
    const { service } = serviceWithSpies(resourcesDir, source);
    await service.addProvider('near', 'near-key');
    kept = { ...kept, catalog: published, publishedAt: published.publishedAt };
    await source.refresh();
    expect(await service.state()).toMatchObject({ withdrawn: [{ id: 'near', name: near.name }] });
  });

  it('asks the source for a newer catalog when a check finds an unreviewed release', async () => {
    const source = new CatalogSource({ bundled: loadDevCatalog(resourcesDir)!, store: null });
    const asked = vi.spyOn(source, 'releaseUnreviewed');
    const { service, privatemode } = serviceWithSpies(resourcesDir, source);
    privatemode.mockImplementation(() => ({ ...standIn('privatemode'), verifyAttestation: async () => ({ ok: false, detail: 'manifest-unpinned' }) }));
    await service.addProvider('privatemode', 'sk-privatemode');
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
