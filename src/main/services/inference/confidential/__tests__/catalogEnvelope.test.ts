import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openEnvelope, verifyCatalogSignature } from '../catalogEnvelope';

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

const active = keyPair();
const spare = keyPair();
const other = keyPair();
const body = Buffer.from('{"format":1, "name":"Übung"}');
const signed = (key = active): string => sign(null, body, key.privateKey).toString('base64');
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

describe('verifyCatalogSignature', () => {
  it('accepts a valid signature', () => {
    expect(verifyCatalogSignature(body, signed(), active.pem)).toBe(true);
  });

  it('rejects a flipped byte, the wrong key and garbage base64', () => {
    const flipped = Buffer.from(body);
    flipped[5] ^= 1;
    expect(verifyCatalogSignature(flipped, signed(), active.pem)).toBe(false);
    expect(verifyCatalogSignature(body, signed(), other.pem)).toBe(false);
    expect(verifyCatalogSignature(body, '%%%not base64%%%', active.pem)).toBe(false);
    expect(verifyCatalogSignature(body, signed(), 'not a key')).toBe(false);
  });
});

describe('openEnvelope', () => {
  it('returns the exact signed bytes for either pinned key', () => {
    for (const key of [active, spare]) {
      const opened = openEnvelope(bytes({ body: body.toString('base64'), signature: signed(key) }), [active.pem, spare.pem]);
      expect(opened).toEqual({ ok: true, body });
    }
  });

  it('refuses a key that is not pinned, and any signature when none is', () => {
    const envelope = bytes({ body: body.toString('base64'), signature: signed(other) });
    expect(openEnvelope(envelope, [active.pem, spare.pem])).toEqual({ ok: false, status: 'bad-signature' });
    expect(openEnvelope(envelope, [])).toEqual({ ok: false, status: 'bad-signature' });
  });

  it('reads anything but JSON with two text fields as invalid', () => {
    for (const value of ['<html>', '', 'null', '[]', { body: 'AA==' }, { body: 1, signature: 'AA==' }]) {
      expect(openEnvelope(bytes(value), [active.pem])).toEqual({ ok: false, status: 'invalid' });
    }
  });
});
