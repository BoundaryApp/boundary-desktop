import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationKeyBinding } from '../../../../shared/types/integrationKeys';

const h = vi.hoisted(() => ({
  storeData: { keys: {} } as Record<string, unknown>,
  caps: { hostFolders: true, hostCallbacks: true } as Record<string, boolean>,
  ports: { mcp: 4100, browser: 4101 } as { mcp?: number; browser?: number },
  pushed: [] as IntegrationKeyBinding[][],
  removedEnv: [] as Array<{ profiles: string[]; names: string[] }>,
  /** While set, decrypting waits on it, so a sync can be held part-way. */
  decryptGate: null as Promise<void> | null,
}));

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TMPDIR ?? '/tmp' },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => Buffer.from(`enc:${Buffer.from(s).toString('hex')}`),
    decryptStringAsync: async (b: Buffer) => {
      if (h.decryptGate) await h.decryptGate;
      return { result: Buffer.from(b.toString().slice(4), 'hex').toString(), shouldReEncrypt: false };
    },
  },
}));
vi.mock('electron-store', () => ({
  default: class {
    get(key: string) {
      return structuredClone(h.storeData[key]);
    }
    set(key: string, value: unknown) {
      h.storeData[key] = structuredClone(value);
    }
  },
}));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../../stackHost/capabilities', () => ({ hasStackCapability: (name: string) => h.caps[name] ?? false }));
vi.mock('../../hostBridge/hostBridgeStore', () => ({ getHostBridgePorts: () => h.ports }));
vi.mock('../../stackHost/activeStack', () => ({ getStackFiles: () => 'stack-files' }));
vi.mock('../../assistant/hermes/hermesAgentStore', () => ({
  listStoredAgents: () => [
    { slug: 'assistant', builtIn: true },
    { slug: 'researcher', builtIn: false },
  ],
}));
vi.mock('../../assistant/hermes/hermesProfilePaths', () => ({
  removeEnvValuesFromProfiles: async (files: string, profiles: string[], names: string[]) => {
    if (files !== 'stack-files') throw new Error('wrong files');
    h.removedEnv.push({ profiles, names });
    return { changed: true };
  },
}));

import { integrationKeysDir } from '../integrationKeysFile';
import {
  integrationKeysHere,
  registerBindingsSink,
  removeKeyEverywhere,
  saveKeyFromCard,
  syncIntegrationKeys,
} from '../integrationKeysService';
import { listIntegrationKeys } from '../integrationKeyStore';

const readKeysEnv = () => fs.readFileSync(path.join(integrationKeysDir(), 'keys.env'), 'utf8');

// Stands in for the bridge service, which registers itself as it loads.
registerBindingsSink((bindings) => h.pushed.push(bindings));

beforeEach(() => {
  h.storeData = { keys: {} };
  h.caps = { hostFolders: true, hostCallbacks: true };
  h.ports = { mcp: 4100, browser: 4101 };
  h.pushed = [];
  h.removedEnv = [];
  h.decryptGate = null;
  fs.rmSync(integrationKeysDir(), { recursive: true, force: true });
});

describe('integrationKeysService', () => {
  it('keys are here only on a stack that binds folders and calls back to this Mac', () => {
    expect(integrationKeysHere()).toBe(true);
    h.caps.hostCallbacks = false;
    expect(integrationKeysHere()).toBe(false);
    h.caps = { hostFolders: false, hostCallbacks: true };
    expect(integrationKeysHere()).toBe(false);
  });

  it('a save writes keys.env and pushes the bindings before it returns', async () => {
    const { placeholder } = await saveKeyFromCard({
      name: 'EXAMPLE_KEY',
      host: 'api.example.com',
      placement: { kind: 'bearer' },
      key: 'sk-real',
      agent: 'researcher',
    });
    expect(readKeysEnv()).toContain(`EXAMPLE_KEY=${placeholder}\n`);
    expect(readKeysEnv()).toContain('BOUNDARY_KEYS_URL=http://host.docker.internal:4100/keys\n');
    expect(readKeysEnv()).not.toContain('sk-real');
    expect(h.pushed.at(-1)).toEqual([
      { name: 'EXAMPLE_KEY', host: 'api.example.com', placement: { kind: 'bearer' }, placeholder, key: 'sk-real' },
    ]);
  });

  it('saving again under the same name leaves keys.env and the placeholder as they were (review item 4)', async () => {
    const input = { name: 'EXAMPLE_KEY', host: 'api.example.com', placement: { kind: 'bearer' as const }, key: 'sk-real', agent: null as string | null };
    const first = await saveKeyFromCard(input);
    const fileBefore = readKeysEnv();
    const second = await saveKeyFromCard({ ...input, key: 'sk-new' });
    expect(second.placeholder).toBe(first.placeholder);
    expect(readKeysEnv()).toBe(fileBefore);
    expect(h.pushed.at(-1)).toEqual([expect.objectContaining({ placeholder: first.placeholder, key: 'sk-new' })]);
  });

  it('refuses a name keys.env and the route can’t carry, with a message the card shows (review item 3)', async () => {
    await expect(
      saveKeyFromCard({ name: 'my-key', host: 'api.example.com', placement: { kind: 'bearer' }, key: 'sk-real', agent: null })
    ).rejects.toThrow('Boundary can’t keep a key named "my-key"');
    expect(listIntegrationKeys()).toEqual([]);
    expect(h.pushed).toEqual([]);
  });

  it('sync writes the file without a URL when the bridge has no port yet', async () => {
    h.ports = {};
    await syncIntegrationKeys();
    expect(readKeysEnv()).not.toContain('BOUNDARY_KEYS_URL');
    expect(h.pushed).toEqual([[]]);
  });
});

describe('removeKeyEverywhere (ADR 0082 §6)', () => {
  it('drops the key from the store, keys.env, the bridge and every profile .env', async () => {
    await saveKeyFromCard({ name: 'EXAMPLE_KEY', host: 'api.example.com', placement: { kind: 'bearer' }, key: 'k', agent: null });
    expect(await removeKeyEverywhere('EXAMPLE_KEY')).toEqual({ removed: true });
    expect(listIntegrationKeys()).toEqual([]);
    expect(readKeysEnv()).not.toContain('EXAMPLE_KEY');
    expect(h.pushed.at(-1)).toEqual([]);
    expect(h.removedEnv).toEqual([{ profiles: ['', 'researcher'], names: ['EXAMPLE_KEY'] }]);
  });

  it('says nothing was removed for an unknown name', async () => {
    expect(await removeKeyEverywhere('NOPE')).toEqual({ removed: false });
    expect(h.removedEnv).toEqual([]);
  });
});

describe('overlapping syncs (review finding 1)', () => {
  it('a sync that started before a removal never pushes the removed key last', async () => {
    await saveKeyFromCard({ name: 'EXAMPLE_KEY', host: 'api.example.com', placement: { kind: 'bearer' }, key: 'k', agent: null });
    let open = () => undefined as void;
    h.decryptGate = new Promise<void>((resolve) => (open = resolve));
    const slow = syncIntegrationKeys();
    await new Promise((resolve) => setImmediate(resolve));
    const removal = removeKeyEverywhere('EXAMPLE_KEY');
    await new Promise((resolve) => setImmediate(resolve));
    open();
    await Promise.all([slow, removal]);
    expect(h.pushed.at(-1)).toEqual([]);
  });
});
