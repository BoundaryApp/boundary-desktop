import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  storeData: {} as Record<string, unknown>,
  undecryptable: false,
}));

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => Buffer.from(`enc:${Buffer.from(s).toString('hex')}`),
    decryptStringAsync: async (b: Buffer) => {
      if (h.undecryptable) throw new Error('cannot decrypt');
      return { result: Buffer.from(b.toString().slice(4), 'hex').toString(), shouldReEncrypt: false };
    },
  },
}));

vi.mock('electron-store', () => ({
  default: class {
    constructor(opts: { defaults: Record<string, unknown> }) {
      for (const [key, value] of Object.entries(opts.defaults)) {
        if (!(key in h.storeData)) h.storeData[key] = structuredClone(value);
      }
    }
    get(key: string) {
      return structuredClone(h.storeData[key]);
    }
    set(key: string, value: unknown) {
      h.storeData[key] = structuredClone(value);
    }
  },
}));

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

import {
  integrationKeyBindings,
  integrationKeyPlaceholders,
  listIntegrationKeys,
  removeIntegrationKey,
  saveIntegrationKey,
  savedKeyFor,
} from '../integrationKeyStore';

const base = {
  name: 'EXAMPLE_API_KEY',
  host: 'api.example.com',
  placement: { kind: 'bearer' } as const,
  key: 'sk-real-secret-value',
  agent: 'researcher',
};

beforeEach(() => {
  for (const key of Object.keys(h.storeData)) delete h.storeData[key];
  h.storeData.keys = {};
  h.undecryptable = false;
});

describe('integrationKeyStore', () => {
  it('mints a bdk_ placeholder', async () => {
    const { placeholder } = await saveIntegrationKey(base);
    expect(placeholder).toMatch(/^bdk_[A-Za-z0-9_-]{43}$/);
    expect(integrationKeyPlaceholders()).toEqual({ EXAMPLE_API_KEY: placeholder });
  });

  it('trims key and host', async () => {
    await saveIntegrationKey({ ...base, host: ' API.example.com\n', key: '  sk-real-secret-value\n' });
    const [binding] = await integrationKeyBindings();
    expect(binding.host).toBe('api.example.com');
    expect(binding.key).toBe('sk-real-secret-value');
  });

  it('refuses an invalid host, placement name or empty key', async () => {
    await expect(saveIntegrationKey({ ...base, host: 'localhost' })).rejects.toThrow();
    await expect(
      saveIntegrationKey({ ...base, placement: { kind: 'header', name: 'Host' } })
    ).rejects.toThrow();
    await expect(saveIntegrationKey({ ...base, key: '  ' })).rejects.toThrow();
    expect(listIntegrationKeys()).toEqual([]);
  });

  it('a second save for the same name replaces the binding and keeps its placeholder (review item 4)', async () => {
    const first = await saveIntegrationKey(base);
    const second = await saveIntegrationKey({ ...base, key: 'sk-other', host: 'api2.example.com' });
    expect(second.placeholder).toBe(first.placeholder);
    const bindings = await integrationKeyBindings();
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ host: 'api2.example.com', key: 'sk-other', placeholder: second.placeholder });
  });

  it('mints a new placeholder for a new name, and for a name saved again after removal', async () => {
    const first = await saveIntegrationKey(base);
    const other = await saveIntegrationKey({ ...base, name: 'OTHER_API_KEY' });
    expect(other.placeholder).not.toBe(first.placeholder);
    removeIntegrationKey('EXAMPLE_API_KEY');
    const again = await saveIntegrationKey(base);
    expect(again.placeholder).not.toBe(first.placeholder);
  });

  it.each(['lower_key', 'MY-KEY', '1KEY', '', 'A KEY', 'KEY\n', `K${'A'.repeat(64)}`])(
    'refuses the variable name %j before storing anything (review item 3)',
    async (name) => {
      await expect(saveIntegrationKey({ ...base, name })).rejects.toThrow(/capital letters, digits and underscores/);
      expect(listIntegrationKeys()).toEqual([]);
    }
  );

  it('never stores the key in plain text', async () => {
    await saveIntegrationKey(base);
    expect(JSON.stringify(h.storeData)).not.toContain('sk-real-secret-value');
  });

  it('lists summaries without key or placeholder', async () => {
    await saveIntegrationKey(base);
    const [summary] = listIntegrationKeys();
    expect(summary).toEqual({
      name: 'EXAMPLE_API_KEY',
      host: 'api.example.com',
      placement: { kind: 'bearer' },
      agent: 'researcher',
      savedAt: expect.any(String),
    });
  });

  it('returns the saved key summary with its placeholder', async () => {
    const { placeholder } = await saveIntegrationKey(base);
    expect(await savedKeyFor('EXAMPLE_API_KEY')).toMatchObject({ host: 'api.example.com', placeholder });
    expect(await savedKeyFor('OTHER')).toBeNull();
  });

  it('removes a key', async () => {
    await saveIntegrationKey(base);
    expect(removeIntegrationKey('EXAMPLE_API_KEY')).toBe(true);
    expect(removeIntegrationKey('EXAMPLE_API_KEY')).toBe(false);
    expect(listIntegrationKeys()).toEqual([]);
    expect(integrationKeyPlaceholders()).toEqual({});
  });

  it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty'])(
    'finds no saved key named %s, which only the prototype has',
    async (name) => {
      const { savedKeySummary } = await import('../integrationKeyStore');
      await saveIntegrationKey(base);
      expect(savedKeySummary(name)).toBeNull();
      expect(await savedKeyFor(name)).toBeNull();
      expect(removeIntegrationKey(name)).toBe(false);
      expect(Object.keys(integrationKeyPlaceholders())).toEqual(['EXAMPLE_API_KEY']);
    }
  );

  it('treats an undecryptable key as missing', async () => {
    await saveIntegrationKey(base);
    h.undecryptable = true;
    expect(await savedKeyFor('EXAMPLE_API_KEY')).toBeNull();
    expect(await integrationKeyBindings()).toEqual([]);
  });
});

describe('savedKeySummary (sync, for parking a request)', () => {
  it('names a saved key until a decrypt fails, and again after a new save', async () => {
    const { savedKeySummary } = await import('../integrationKeyStore');
    await saveIntegrationKey(base);
    expect(savedKeySummary('EXAMPLE_API_KEY')).toMatchObject({ host: 'api.example.com' });
    h.undecryptable = true;
    await integrationKeyBindings();
    expect(savedKeySummary('EXAMPLE_API_KEY')).toBeNull();
    h.undecryptable = false;
    await saveIntegrationKey(base);
    expect(savedKeySummary('EXAMPLE_API_KEY')).toMatchObject({ host: 'api.example.com' });
    expect(savedKeySummary('OTHER')).toBeNull();
  });
});

describe('integrationKeySecretValues (bug report masking)', () => {
  it('gives every placeholder and every key that decrypts', async () => {
    const { integrationKeySecretValues } = await import('../integrationKeyStore');
    const { placeholder } = await saveIntegrationKey(base);
    expect((await integrationKeySecretValues()).sort()).toEqual([placeholder, 'sk-real-secret-value'].sort());
  });
});

describe('keys a header can carry (review finding 4)', () => {
  it.each(['sk-a\nb', 'sk-a\rb', 'sk-\u00e9', 'sk-a\u0000b'])('refuses %j', async (key) => {
    await expect(saveIntegrationKey({ ...base, key })).rejects.toThrow();
    expect(listIntegrationKeys()).toEqual([]);
  });
});
