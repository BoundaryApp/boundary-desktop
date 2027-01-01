import { createPublicKey, verify } from 'node:crypto';
import { isRecord } from '../shared/utils/isRecord';
import { discard, parseJson, readBoundedBytes } from './services/inference/confidential/adapterKit';

/**
 * The format of the files Boundary publishes signed: one JSON object,
 * `{ "body": base64 of the exact bytes, "signature": base64 Ed25519 }`. One file means an app never
 * sees a new body beside an old signature. The envelope doesn't say what kind of file it holds, so
 * each kind has its own keys.
 */

/** How long one fetch waits for the file. */
export const SIGNED_FILE_TIMEOUT_MS = 30_000;

/** The largest response read, in bytes. */
export const SIGNED_FILE_SIZE_LIMIT = 1_048_576;

type OpenedEnvelope = { ok: true; body: Buffer } | { ok: false; status: 'bad-signature' | 'invalid' };

type FetchedFile =
  | { ok: true; body: Buffer; bytes: Uint8Array }
  | { ok: false; status: 'bad-signature' | 'invalid' | 'unreachable' };

/** True when `signatureBase64` is a valid Ed25519 signature of `body` under the key. Never throws. */
export function verifySignature(body: Buffer, signatureBase64: string, publicKeyPem: string): boolean {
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
  if (!publicKeys.some((key) => verifySignature(body, signature, key))) return { ok: false, status: 'bad-signature' };
  return { ok: true, body };
}

/**
 * Fetches an envelope and opens it. It sends no credentials, takes no cached copy, gives up after
 * `SIGNED_FILE_TIMEOUT_MS` and reads at most `SIGNED_FILE_SIZE_LIMIT` bytes. `bytes` is the file
 * as served, for a copy on disk that can be verified again.
 */
export async function fetchEnvelope(url: string, publicKeys: readonly string[], fetchImpl: typeof fetch): Promise<FetchedFile> {
  let bytes: Uint8Array | null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIGNED_FILE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: controller.signal, cache: 'no-store', credentials: 'omit' });
    if (!res.ok) {
      discard(res);
      return { ok: false, status: 'unreachable' };
    }
    bytes = await readBoundedBytes(res, SIGNED_FILE_SIZE_LIMIT, controller.signal);
    if (controller.signal.aborted) return { ok: false, status: 'unreachable' };
  } catch {
    return { ok: false, status: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
  if (bytes === null) return { ok: false, status: 'invalid' };
  const opened = openEnvelope(bytes, publicKeys);
  return opened.ok === true ? { ...opened, bytes } : opened;
}
