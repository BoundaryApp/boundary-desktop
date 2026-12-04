import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import DHT from 'hyperdht';

// The real deps read the store and the keychain; every test here passes fakes.
vi.mock('../../../assistant/stackLinkKeyDeps', () => ({ defaultStackLinkKeyDeps: {} }));

import {
  StackLinkKeyError,
  loadStackLinkKey,
  publicKeyFromSeed,
  stackLinkPublicKey,
  type StackLinkKeyDeps,
} from '../stackLinkKey';

const sealed = (text: string) => `sealed:${Buffer.from(text).toString('base64')}`;
const unseal = (stored: string) =>
  stored.startsWith('sealed:') ? Buffer.from(stored.slice(7), 'base64').toString() : null;

function fakeDeps(initial: { seed?: string; publicKey?: string } = {}, encryption = true) {
  const state = { ...initial };
  const deps = {
    encryptionAvailable: vi.fn(async () => encryption),
    encrypt: vi.fn(async (text: string) => sealed(text)),
    decrypt: vi.fn(async (stored: string, _reseal: (next: string) => void) =>
      encryption ? unseal(stored) : null
    ),
    read: vi.fn(() => ({ ...state })),
    write: vi.fn((value: { seed: string; publicKey: string }) => {
      Object.assign(state, value);
    }),
    randomSeed: vi.fn(() => randomBytes(32)),
  } satisfies StackLinkKeyDeps;
  return { deps, state };
}

describe('stack link key', () => {
  it("derives the same public key as hyperdht's keyPair(seed)", () => {
    for (let i = 0; i < 10; i++) {
      const seed = randomBytes(32);
      expect(publicKeyFromSeed(seed)).toBe(DHT.keyPair(seed).publicKey.toString('hex'));
    }
  });

  it('makes and stores a key on first use, encrypted, with the plain public key', async () => {
    const { deps, state } = fakeDeps();
    const publicKey = await stackLinkPublicKey(deps);

    expect(publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(deps.randomSeed).toHaveBeenCalledTimes(1);
    expect(deps.write).toHaveBeenCalledTimes(1);
    expect(state.publicKey).toBe(publicKey);
    const seedHex = unseal(state.seed!);
    expect(seedHex).toMatch(/^[0-9a-f]{64}$/);
    expect(state.seed).not.toContain(seedHex!);
    expect(publicKeyFromSeed(Buffer.from(seedHex!, 'hex'))).toBe(publicKey);
  });

  it('makes one key when two callers ask at once on a fresh install', async () => {
    const { deps, state } = fakeDeps();
    const [a, b, c] = await Promise.all([
      stackLinkPublicKey(deps),
      loadStackLinkKey(deps),
      stackLinkPublicKey(deps),
    ]);

    expect(deps.randomSeed).toHaveBeenCalledTimes(1);
    expect(deps.write).toHaveBeenCalledTimes(1);
    expect(a).toBe(state.publicKey);
    expect(b.publicKey).toBe(state.publicKey);
    expect(c).toBe(state.publicKey);
  });

  it('returns the stored key without making another', async () => {
    const seed = randomBytes(32);
    const publicKey = publicKeyFromSeed(seed);
    const { deps } = fakeDeps({ seed: sealed(seed.toString('hex')), publicKey });

    const loaded = await loadStackLinkKey(deps);

    expect(loaded.seed.equals(seed)).toBe(true);
    expect(loaded.publicKey).toBe(publicKey);
    expect(deps.randomSeed).not.toHaveBeenCalled();
    expect(deps.encrypt).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });

  it('refuses to make a key without OS encryption', async () => {
    const { deps } = fakeDeps({}, false);

    await expect(stackLinkPublicKey(deps)).rejects.toThrow(
      new StackLinkKeyError(
        "Reaching a computer by listener key needs the system keychain to keep this computer's key, and it isn't available."
      )
    );
    await expect(loadStackLinkKey(deps)).rejects.toBeInstanceOf(StackLinkKeyError);
    expect(deps.randomSeed).not.toHaveBeenCalled();
    expect(deps.encrypt).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });

  it("throws and keeps the stored seed when it won't decrypt", async () => {
    const { deps, state } = fakeDeps({ seed: 'from-another-keychain', publicKey: 'a'.repeat(64) });
    deps.decrypt.mockResolvedValue(null);

    await expect(loadStackLinkKey(deps)).rejects.toThrow(
      new StackLinkKeyError("This computer's listener key is stored but the keychain won't open it.")
    );
    expect(deps.write).not.toHaveBeenCalled();
    expect(deps.randomSeed).not.toHaveBeenCalled();
    expect(state.seed).toBe('from-another-keychain');
  });

  it("rewrites a cached public key that doesn't match the seed", async () => {
    const seed = randomBytes(32);
    const stored = sealed(seed.toString('hex'));
    const { deps, state } = fakeDeps({ seed: stored, publicKey: 'b'.repeat(64) });

    const loaded = await loadStackLinkKey(deps);

    expect(loaded.publicKey).toBe(publicKeyFromSeed(seed));
    expect(deps.write).toHaveBeenCalledTimes(1);
    expect(state).toEqual({ seed: stored, publicKey: publicKeyFromSeed(seed) });
    expect(deps.randomSeed).not.toHaveBeenCalled();
  });

  it('loads the key when rewriting the cached public key fails', async () => {
    const seed = randomBytes(32);
    const { deps } = fakeDeps({ seed: sealed(seed.toString('hex')), publicKey: 'b'.repeat(64) });
    deps.write.mockImplementation(() => {
      throw new Error('store is read-only');
    });

    const loaded = await loadStackLinkKey(deps);

    expect(loaded.publicKey).toBe(publicKeyFromSeed(seed));
    expect(deps.randomSeed).not.toHaveBeenCalled();
  });

  it('keeps the resealed seed when the keychain asks for it', async () => {
    const seed = randomBytes(32);
    const publicKey = publicKeyFromSeed(seed);
    const { deps, state } = fakeDeps({ seed: sealed(seed.toString('hex')), publicKey });
    deps.decrypt.mockImplementation(async (stored, reseal) => {
      reseal('resealed');
      return unseal(stored);
    });

    await loadStackLinkKey(deps);

    expect(state).toEqual({ seed: 'resealed', publicKey });
  });

  it('reads the public key without decrypting when both are stored', async () => {
    const publicKey = 'c'.repeat(64);
    const { deps } = fakeDeps({ seed: 'sealed-seed', publicKey });

    expect(await stackLinkPublicKey(deps)).toBe(publicKey);
    expect(deps.decrypt).not.toHaveBeenCalled();
    expect(deps.encryptionAvailable).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });
});
