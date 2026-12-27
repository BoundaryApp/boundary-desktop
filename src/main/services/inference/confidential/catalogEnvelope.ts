import { createPublicKey, verify } from 'node:crypto';
import { isRecord } from '../../../../shared/utils/isRecord';
import { parseJson } from './adapterKit';

/**
 * The published confidential catalog's file format (ADR 0047 §4): one JSON object,
 * `{ "body": base64 of the exact catalog bytes, "signature": base64 Ed25519 }`. One file means an
 * app never sees a new body beside an old signature. The app, the publish command and the
 * release watch all open it here.
 */

/** The published catalog: one file on the public repository's rolling `update-feed` release. */
export const CATALOG_URL = 'https://github.com/BoundaryApp/boundary-desktop/releases/download/update-feed/confidential-catalog.json';

type OpenedEnvelope = { ok: true; body: Buffer } | { ok: false; status: 'bad-signature' | 'invalid' };

/** True when `signatureBase64` is a valid Ed25519 signature of `body` under the key. Never throws. */
export function verifyCatalogSignature(body: Buffer, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    const signature = Buffer.from(signatureBase64.trim(), 'base64');
    if (signature.length === 0) return false;
    return verify(null, body, createPublicKey(publicKeyPem), signature);
  } catch {
    return false;
  }
}

/**
 * The signed bytes, when any of `publicKeys` signed them. `invalid` means the file isn't JSON with
 * the two text fields, such as a sign-in page served in its place.
 */
export function openEnvelope(bytes: Uint8Array, publicKeys: readonly string[]): OpenedEnvelope {
  const envelope = parseJson(new TextDecoder().decode(bytes));
  if (!isRecord(envelope) || typeof envelope.body !== 'string' || typeof envelope.signature !== 'string') {
    return { ok: false, status: 'invalid' };
  }
  const { signature } = envelope;
  const body = Buffer.from(envelope.body, 'base64');
  if (!publicKeys.some((key) => verifyCatalogSignature(body, signature, key))) return { ok: false, status: 'bad-signature' };
  return { ok: true, body };
}
