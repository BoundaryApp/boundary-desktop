import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

/** Signed channel files for tests, made with key pairs that exist only in memory. */

export function keyPair(): { pem: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

export const active = keyPair();

const ISSUED = '2026-12-28T18:00:00Z';
export const EXPIRES = '2027-03-28T18:00:00Z';

/** One n8n version, whose digest is of the right shape and names nothing. */
export function n8nEntry(version = '2.50.16'): Record<string, unknown> {
  return {
    id: 'n8n',
    version,
    images: { N8N_IMAGE: `n8nio/n8n:${version}@sha256:${'0'.repeat(64)}` },
    stack: ['v0.3.25'],
    migrates: false,
    summary: ['Fixes.'],
  };
}

export function signedChannel(fields: Record<string, unknown>, key = active): string {
  const body = Buffer.from(
    JSON.stringify({ schema: 1, channel: 'stable', serial: 5, issued: ISSUED, expires: EXPIRES, addons: [n8nEntry()], ...fields })
  );
  return JSON.stringify({ body: body.toString('base64'), signature: sign(null, body, key.privateKey).toString('base64') });
}
