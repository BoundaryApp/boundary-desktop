import { createPrivateKey, createPublicKey } from 'node:crypto';
import { StackLinkKeyError } from './linkErrors';
import { defaultStackLinkKeyDeps } from '../../assistant/stackLinkKeyDeps';

/**
 * This install's HyperDHT key pair, which a stack's listener lets in by its public key. The
 * 32-byte seed is kept encrypted by the OS keychain in the assistant-stack store and never leaves
 * this computer; the public key is cached beside it in plain so showing it doesn't open the
 * keychain. Nothing here logs.
 */

export interface StackLinkKeyDeps {
  encryptionAvailable(): Promise<boolean>;
  encrypt(text: string): Promise<string>;
  /** Null when the stored value won't decrypt. `reseal` gets a fresh ciphertext to store. */
  decrypt(stored: string, reseal: (next: string) => void): Promise<string | null>;
  read(): { seed?: string; publicKey?: string };
  write(value: { seed: string; publicKey: string }): void;
  randomSeed(): Buffer;
}

// Lives in linkErrors so a module that only classifies errors needn't load the key store.
export { StackLinkKeyError };

const NO_KEYCHAIN =
  "Reaching a computer by listener key needs the system keychain to keep this computer's key, and it isn't available.";
const WONT_OPEN = "This computer's listener key is stored but the keychain won't open it.";

const SEED_BYTES = 32;
const SEED_HEX = /^[0-9a-f]{64}$/;
const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/;
/** PKCS#8 DER header for an Ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The Ed25519 public key for `seed`, as `hyperdht`'s `keyPair(seed)` makes it, lowercase hex. */
export function publicKeyFromSeed(seed: Buffer): string {
  if (seed.length !== SEED_BYTES) throw new StackLinkKeyError('A listener key seed is 32 bytes.');
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return spki.subarray(spki.length - SEED_BYTES).toString('hex');
}

type StackLinkKey = { seed: Buffer; publicKey: string };

/** Key creation in flight, per deps, so callers on a fresh install share one new key. */
const creating = new WeakMap<StackLinkKeyDeps, Promise<StackLinkKey>>();

/** Decrypts the stored seed. A seed that won't decrypt throws and is never replaced. */
async function openStored(
  deps: StackLinkKeyDeps,
  stored: { seed: string; publicKey?: string }
): Promise<StackLinkKey> {
  let resealed: string | undefined;
  const text = await deps.decrypt(stored.seed, (next) => {
    resealed = next;
  });
  if (text === null || !SEED_HEX.test(text)) throw new StackLinkKeyError(WONT_OPEN);
  const seed = Buffer.from(text, 'hex');
  const publicKey = publicKeyFromSeed(seed);
  // The plain public key is only a cache of what the seed gives, and the old ciphertext still
  // opens, so a failed write here doesn't stop this load; the next one tries again.
  if (resealed !== undefined || stored.publicKey !== publicKey) {
    try {
      deps.write({ seed: resealed ?? stored.seed, publicKey });
    } catch {
      // Left for the next load.
    }
  }
  return { seed, publicKey };
}

async function create(deps: StackLinkKeyDeps): Promise<StackLinkKey> {
  if (!(await deps.encryptionAvailable())) throw new StackLinkKeyError(NO_KEYCHAIN);
  const seed = deps.randomSeed();
  const publicKey = publicKeyFromSeed(seed);
  const sealedSeed = await deps.encrypt(seed.toString('hex'));
  // Never write over a seed that appeared meanwhile.
  const now = deps.read();
  if (now.seed) return openStored(deps, { seed: now.seed, publicKey: now.publicKey });
  deps.write({ seed: sealedSeed, publicKey });
  return { seed, publicKey };
}

/** This install's key pair, made and stored on first use. */
export async function loadStackLinkKey(
  deps: StackLinkKeyDeps = defaultStackLinkKeyDeps
): Promise<StackLinkKey> {
  const pending = creating.get(deps);
  if (pending) return pending;
  const stored = deps.read();
  if (stored.seed) return openStored(deps, { seed: stored.seed, publicKey: stored.publicKey });
  const next = create(deps).finally(() => creating.delete(deps));
  creating.set(deps, next);
  return next;
}

/**
 * This install's public key, lowercase hex, made on first use. A stored key is read from the plain
 * cache without opening the keychain.
 */
export async function stackLinkPublicKey(
  deps: StackLinkKeyDeps = defaultStackLinkKeyDeps
): Promise<string> {
  if (!creating.has(deps)) {
    const stored = deps.read();
    if (stored.seed && stored.publicKey && PUBLIC_KEY_HEX.test(stored.publicKey)) {
      return stored.publicKey;
    }
  }
  return (await loadStackLinkKey(deps)).publicKey;
}
