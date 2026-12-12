import { describe, expect, it } from 'vitest';
import { gcm } from '@noble/ciphers/aes.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { isPacked, newClientKeys, openFrom, sealTo } from '../veniceCrypto';

describe('veniceCrypto', () => {
  it('round trip', () => {
    const keys = newClientKeys();
    expect(keys.publicHex).toMatch(/^04[0-9a-f]{128}$/);
    expect(openFrom(sealTo('hi', keys.publicHex), keys)).toBe('hi');
  });

  it('accepts an enclave key without the 04 prefix', () => {
    const keys = newClientKeys();
    expect(openFrom(sealTo('héllo', keys.publicHex.slice(2)), keys)).toBe('héllo');
  });

  it('matches the documented derivation', () => {
    const enclaveSecret = hexToBytes('11'.repeat(32));
    const enclavePub = secp256k1.getPublicKey(enclaveSecret, false);
    const ephemeralSecret = hexToBytes('22'.repeat(32));
    const nonce = hexToBytes('33'.repeat(12));

    const shared = secp256k1.getSharedSecret(ephemeralSecret, enclavePub, true).slice(1);
    const key = hkdf(sha256, shared, undefined, utf8ToBytes('ecdsa_encryption'), 32);
    const expected = bytesToHex(
      concatBytes(secp256k1.getPublicKey(ephemeralSecret, false), nonce, gcm(key, nonce).encrypt(utf8ToBytes('two plus two'))),
    );

    const packed = sealTo('two plus two', bytesToHex(enclavePub), { ephemeralSecret, nonce });
    expect(packed).toBe(expected);
    expect(openFrom(packed, { secret: enclaveSecret, publicHex: bytesToHex(enclavePub) })).toBe('two plus two');
  });

  it('rejects short, non-hex and tampered input', () => {
    const keys = newClientKeys();
    const packed = sealTo('a secret', keys.publicHex);
    expect(() => openFrom(packed.slice(0, 184), keys)).toThrow();
    expect(() => openFrom(`zz${packed.slice(2)}`, keys)).toThrow();
    expect(() => openFrom(`${packed}0`, keys)).toThrow();
    const last = packed.at(-1) === '0' ? '1' : '0';
    expect(() => openFrom(packed.slice(0, -1) + last, keys)).toThrow();
    expect(() => openFrom(packed, newClientKeys())).toThrow();
  });

  it('rejects a malformed enclave key', () => {
    expect(() => sealTo('x', 'abcd')).toThrow();
    expect(() => sealTo('x', `05${'00'.repeat(64)}`)).toThrow();
  });

  it('isPacked needs hex of at least 186 characters', () => {
    expect(isPacked('a'.repeat(186))).toBe(true);
    expect(isPacked('a'.repeat(185))).toBe(false);
    expect(isPacked(`${'a'.repeat(185)}g`)).toBe(false);
    expect(isPacked('hello')).toBe(false);
  });
});
