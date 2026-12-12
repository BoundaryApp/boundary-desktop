/**
 * Venice end-to-end encryption for E2EE models.
 *
 * Each sealed value is its own envelope: a fresh secp256k1 ephemeral key, ECDH with the
 * recipient's public key (the shared x-coordinate), HKDF-SHA256 with no salt and info
 * `ecdsa_encryption` to a 32-byte key, then AES-256-GCM with a 12-byte random nonce. The packed
 * form is hex of ephemeral public key (65 bytes, uncompressed) ‖ nonce (12) ‖ ciphertext ‖ tag (16).
 * Requests seal user and system content to the attested enclave key; replies are sealed the same
 * way to the client key sent in `X-Venice-TEE-Client-Pub-Key`.
 *
 * Read from https://docs.venice.ai/guides/features/tee-e2ee-models on 2026-12-09.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export interface VeniceClientKeys {
  secret: Uint8Array;
  /** Uncompressed public key, 130 lowercase hex characters starting `04`. */
  publicHex: string;
}

const HKDF_INFO = utf8ToBytes('ecdsa_encryption');
const PUBLIC_BYTES = 65;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** Ephemeral key, nonce and tag with an empty plaintext, as hex. */
const MIN_PACKED_HEX = (PUBLIC_BYTES + NONCE_BYTES + TAG_BYTES) * 2;
const HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function newClientKeys(): VeniceClientKeys {
  const secret = secp256k1.utils.randomSecretKey();
  return { secret, publicHex: bytesToHex(secp256k1.getPublicKey(secret, false)) };
}

/** Whether `value` has the packed shape: even-length hex, at least 186 characters. */
export function isPacked(value: string): boolean {
  return typeof value === 'string' && value.length >= MIN_PACKED_HEX && HEX_RE.test(value);
}

/** The enclave key as 65 uncompressed bytes; Venice may send it without the `04` prefix. */
function enclavePoint(enclaveKeyHex: string): Uint8Array {
  if (typeof enclaveKeyHex !== 'string') throw new Error('Venice enclave key isn’t hex');
  const hex = enclaveKeyHex.length === 128 ? `04${enclaveKeyHex}` : enclaveKeyHex;
  if (hex.length !== PUBLIC_BYTES * 2 || !HEX_RE.test(hex)) throw new Error('Venice enclave key isn’t a 65-byte hex value');
  const bytes = hexToBytes(hex);
  try {
    secp256k1.Point.fromBytes(bytes);
  } catch {
    throw new Error('Venice enclave key isn’t a valid secp256k1 point');
  }
  return bytes;
}

function aesKey(secret: Uint8Array, peer: Uint8Array): Uint8Array {
  const shared = secp256k1.getSharedSecret(secret, peer, true).slice(1);
  return hkdf(sha256, shared, undefined, HKDF_INFO, 32);
}

/** Seals `plain` to `enclaveKeyHex`. `inputs` fixes the ephemeral key and nonce for tests. */
export function sealTo(
  plain: string,
  enclaveKeyHex: string,
  inputs: { ephemeralSecret?: Uint8Array; nonce?: Uint8Array } = {},
): string {
  const peer = enclavePoint(enclaveKeyHex);
  const ephemeralSecret = inputs.ephemeralSecret ?? secp256k1.utils.randomSecretKey();
  const nonce = inputs.nonce ?? randomBytes(NONCE_BYTES);
  if (nonce.length !== NONCE_BYTES) throw new Error('Venice nonce must be 12 bytes');
  const sealed = gcm(aesKey(ephemeralSecret, peer), nonce).encrypt(utf8ToBytes(plain));
  return bytesToHex(concatBytes(secp256k1.getPublicKey(ephemeralSecret, false), nonce, sealed));
}

/** Opens a packed value sealed to `client`. Throws a fixed message on any failure, never quoting the input. */
export function openFrom(packedHex: string, client: VeniceClientKeys): string {
  if (!isPacked(packedHex)) throw new Error('Venice value isn’t packed hex');
  const raw = hexToBytes(packedHex);
  try {
    const key = aesKey(client.secret, raw.subarray(0, PUBLIC_BYTES));
    const nonce = raw.subarray(PUBLIC_BYTES, PUBLIC_BYTES + NONCE_BYTES);
    return utf8.decode(gcm(key, nonce).decrypt(raw.subarray(PUBLIC_BYTES + NONCE_BYTES)));
  } catch {
    throw new Error('Venice value didn’t decrypt');
  }
}
