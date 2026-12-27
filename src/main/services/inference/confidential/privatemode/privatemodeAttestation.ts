/**
 * Privatemode's hardware check and secret exchange, through Privatemode's own client compiled to
 * WebAssembly (`privatemode-ai`). Boundary fetches the manifest from Edgeless's CDN, then the
 * client attests Privatemode's Contrast coordinator against that manifest's reference values
 * (`initialize`), exchanges a 32-byte secret with the attested deployment over HPKE
 * (`updateSecret`), and hands the secret back (`exportSecret`). Chats are then sealed to that
 * secret (oae.ts), so they open only inside the deployment the coordinator vouches for.
 *
 * The manifest isn't signed, so Boundary's catalog pins it. When the SHA-256 of the exact bytes
 * fetched is one the catalog lists (`manifestSha256`), the check reports level A. Otherwise, when
 * the hash of the manifest's hardware settings (`hardwareSha256Of`) is one the catalog lists
 * (`hardwareSha256`), the check reports level B: a release Boundary hasn't reviewed, on hardware
 * settings it has. Otherwise it fails as `manifest-unpinned` before the client runs. Those same
 * bytes are what the client attests against. The client takes no abort signal: an abort returns at
 * once and the client is closed when its work settles.
 */
import { createHash } from 'node:crypto';
import type { AdapterFailure } from '../adapter';
import type { TrustLevel } from '../../../../../shared/types/confidential';
import { discard, parseJson, readBoundedBytes, settleOrAbort } from '../adapterKit';
import { isRecord } from '../../../../../shared/utils/isRecord';
import { errorText } from '../../../../../shared/utils/errorText';

export const API_BASE_URL = 'https://api.privatemode.ai';
/** The manifest Privatemode's deployment runs now. */
export const MANIFEST_URL = 'https://cdn.confidential.cloud/privatemode/v2/manifest.json';
const MANIFEST_LIMIT = 1024 * 1024;
const SECRET_BYTES = 32;

/** The client `createPrivatemodeClient()` returns, reduced to what Boundary calls. */
export interface PrivatemodeWasmClient {
  initialize(manifestBase64: string, authType: string, authValue: string, apiBaseUrl: string, logging: boolean): Promise<unknown>;
  updateSecret(): Promise<unknown>;
  exportSecret(): string;
  close(): void;
}

/** The loaded WebAssembly module. Tests pass a stand-in. */
export interface PrivatemodeWasm {
  /** The client's version, sent as `Privatemode-Version`. */
  version: string;
  /** The text of the client's manifest-mismatch error. */
  manifestMismatch: string;
  createClient(): PrivatemodeWasmClient;
}

export interface PrivatemodeSecret {
  /** Sent as `Privatemode-Secret-ID`. */
  id: string;
  data: Uint8Array;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

/**
 * `manifestSha256` is the fetched manifest's digest, set once the manifest was read, so a refused
 * manifest's digest can be logged and compared with Privatemode's release.
 */
export type PrivatemodeAttestation =
  | { ok: true; secret: PrivatemodeSecret; version: string; manifestSha256: string; level: Extract<TrustLevel, 'A' | 'B'> }
  | { ok: false; failure: AdapterFailure; manifestSha256?: string };

/** `ReferenceValues` fields that measure the code, so change with every release. */
const MEASUREMENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  snp: ['TrustedMeasurement'],
  tdx: ['MrTd', 'Rtmrs'],
};

/** JSON with object keys sorted at every depth, no whitespace and array order kept. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * True when two keys of one object, at any depth, differ only in case. Privatemode's client is
 * Go, whose JSON decoder matches field names without regard to case, so it could read a different
 * key than the one hashed here.
 */
function hasCaseTwins(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasCaseTwins);
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (new Set(keys.map((key) => key.toLowerCase())).size !== keys.length) return true;
  return keys.some((key) => hasCaseTwins(value[key]));
}

/**
 * The manifest's hardware settings: its `ReferenceValues` with the measurement fields removed
 * (`snp[].TrustedMeasurement`, `tdx[].MrTd`, `tdx[].Rtmrs`). Every other key is kept, including
 * ones Boundary doesn't know. Null when `ReferenceValues` isn't an object, one of its platform values
 * isn't a list of objects, or the manifest has two keys that differ only in case.
 */
export function hardwareSettingsOf(manifest: unknown): Record<string, unknown> | null {
  if (!isRecord(manifest) || !isRecord(manifest.ReferenceValues) || hasCaseTwins(manifest)) return null;
  const hardware: Record<string, unknown> = {};
  for (const [platform, entries] of Object.entries(manifest.ReferenceValues)) {
    if (!Array.isArray(entries) || !entries.every(isRecord)) return null;
    const removed = MEASUREMENT_FIELDS[platform] ?? [];
    hardware[platform] = entries.map((entry: Record<string, unknown>) => Object.fromEntries(Object.entries(entry).filter(([key]) => !removed.includes(key))));
  }
  return hardware;
}

/**
 * The lowercase hex SHA-256 of `hardwareSettingsOf` as canonical JSON, so a new hardware field
 * changes the hash. Null when the settings can't be read.
 */
export function hardwareSha256Of(manifest: unknown): string | null {
  const hardware = hardwareSettingsOf(manifest);
  return hardware && createHash('sha256').update(canonicalJson(hardware)).digest('hex');
}

/**
 * A client error as a failure. The client reports only Go error text, so the fixed parts of it
 * are matched here: an HTTP 401 from the attest or secret call is a bad key, a 402 no balance, a
 * 5xx, a 429, a failed request or a timeout means the check couldn't run, and a manifest that
 * doesn't match or anything else is a failed check. The text itself is never passed on or logged;
 * it may quote a URL.
 */
export function classifyClientError(message: string, manifestMismatch: string): AdapterFailure {
  if (manifestMismatch !== '' && message.includes(manifestMismatch)) return { kind: 'attestation-failed', detail: 'manifest-mismatch' };
  // `Unauthorized (status code: 401)` or `unexpected status code[:] 401`; the 1.64.0, 1.66.0 and 1.69.0 clients have
  // the `status code: %d` and `unexpected status code %d` formats, not one confirmed full text.
  if (/status code:? 401\b/.test(message)) return { kind: 'bad-key' };
  const status = /unexpected status code:? (\d{3})/.exec(message);
  if (status) {
    const code = Number(status[1]);
    if (code === 402) return { kind: 'no-balance' };
    if (code === 429 || code >= 500) return { kind: 'unreachable', detail: 'attestation' };
    return { kind: 'attestation-failed', detail: 'verifier' };
  }
  if (message.includes('doing request:') || message.includes('context deadline exceeded')) return { kind: 'unreachable', detail: 'attestation' };
  return { kind: 'attestation-failed', detail: 'verifier' };
}

/** The exported secret, or null when it isn't `{id, data (base64 of 32 bytes), expiresAtUnix}`. */
export function parseSecret(json: string): PrivatemodeSecret | null {
  const parsed = parseJson(json);
  if (!isRecord(parsed) || typeof parsed.id !== 'string' || parsed.id === '' || typeof parsed.data !== 'string') return null;
  if (typeof parsed.expiresAtUnix !== 'number' || !Number.isFinite(parsed.expiresAtUnix)) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(parsed.data)) return null;
  const data = new Uint8Array(Buffer.from(parsed.data, 'base64'));
  if (data.length !== SECRET_BYTES) return null;
  return { id: parsed.id, data, expiresAt: parsed.expiresAtUnix * 1000 };
}

function messageOf(err: unknown): string {
  return typeof err === 'string' ? err : errorText(err, '');
}

/**
 * Fetches the manifest and runs the client's attestation and secret exchange. Network failures,
 * a CDN or API that fails or rate-limits, an abort and a module that won't load are
 * `unreachable`; everything else that stops the check is `attestation-failed`, except a refused
 * key (`bad-key`) or an empty account (`no-balance`). A manifest whose SHA-256 is in
 * `manifestPins` passes at level A; one whose hardware hash is in `hardwarePins` passes at level B.
 * Any other is `attestation-failed` / `manifest-unpinned` (or `manifest` when its reference values
 * can't be read), and the client never sees it or the key.
 */
export async function attestPrivatemode(opts: {
  apiKey: string;
  /** Lowercase hex SHA-256 digests of the manifests the catalog accepts. Empty accepts none. */
  manifestPins: readonly string[];
  /** Lowercase hex digests (`hardwareSha256Of`) of the hardware settings the catalog accepts at level B. */
  hardwarePins: readonly string[];
  fetch: typeof fetch;
  wasm: () => Promise<PrivatemodeWasm>;
  signal: AbortSignal;
  now: number;
}): Promise<PrivatemodeAttestation> {
  const { signal } = opts;
  const unreachable = (detail: string): PrivatemodeAttestation => ({ ok: false, failure: { kind: 'unreachable', detail: signal.aborted ? 'aborted' : detail } });
  const failed = (failure: AdapterFailure): PrivatemodeAttestation => ({ ok: false, failure });

  const loaded = await settleOrAbort(opts.wasm(), signal);
  if (loaded.kind === 'aborted') return unreachable('aborted');
  if (loaded.kind === 'failed') return unreachable('verifier unavailable');
  const wasm = loaded.value;

  let res: Response;
  try {
    res = await opts.fetch(MANIFEST_URL, { signal });
  } catch {
    return unreachable('manifest');
  }
  if (!res.ok) {
    discard(res);
    return unreachable('manifest');
  }
  const manifest = await readBoundedBytes(res, MANIFEST_LIMIT, signal);
  if (signal.aborted) return unreachable('aborted');
  if (manifest === null) return failed({ kind: 'attestation-failed', detail: 'manifest' });
  const manifestSha256 = createHash('sha256').update(manifest).digest('hex');
  const parsed = parseJson(new TextDecoder().decode(manifest));
  let level: 'A' | 'B' = 'A';
  if (opts.manifestPins.includes(manifestSha256)) {
    if (!isRecord(parsed)) return { ok: false, failure: { kind: 'attestation-failed', detail: 'manifest' }, manifestSha256 };
  } else {
    // A hardware hash exists only for a manifest object with readable reference values.
    const hardwareSha256 = hardwareSha256Of(parsed);
    if (hardwareSha256 === null) return { ok: false, failure: { kind: 'attestation-failed', detail: 'manifest' }, manifestSha256 };
    if (!opts.hardwarePins.includes(hardwareSha256)) {
      return { ok: false, failure: { kind: 'attestation-failed', detail: 'manifest-unpinned' }, manifestSha256 };
    }
    level = 'B';
  }

  let client: PrivatemodeWasmClient;
  try {
    client = wasm.createClient();
  } catch {
    return unreachable('verifier unavailable');
  }
  const close = (): void => {
    try {
      client.close();
    } catch {
      // Nothing to undo.
    }
  };
  const work = (async (): Promise<string> => {
    await client.initialize(Buffer.from(manifest).toString('base64'), 'apiKey', opts.apiKey, API_BASE_URL, false);
    await client.updateSecret();
    return client.exportSecret();
  })();
  const outcome = work.then(
    (json) => ({ ok: true as const, json }),
    (err: unknown) => ({ ok: false as const, failure: classifyClientError(messageOf(err), wasm.manifestMismatch) })
  );
  const settled = await settleOrAbort(outcome, signal);
  if (settled.kind !== 'done') {
    // The client keeps working after an abort; close it once it is done.
    void outcome.then(close, close);
    return unreachable('aborted');
  }
  close();
  if (settled.value.ok === false) return { ok: false, failure: settled.value.failure, manifestSha256 };
  const secret = parseSecret(settled.value.json);
  if (secret === null) return { ok: false, failure: { kind: 'attestation-failed', detail: 'secret' }, manifestSha256 };
  if (!(secret.expiresAt > opts.now)) return { ok: false, failure: { kind: 'attestation-failed', detail: 'secret-expired' }, manifestSha256 };
  return { ok: true, secret, version: wasm.version, manifestSha256, level };
}
