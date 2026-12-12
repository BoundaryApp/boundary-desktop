/**
 * Checks Venice's TEE attestation for an E2EE model before anything is sealed to its key.
 *
 * Recorded on 2026-12-09 (scripts/confidential/record-venice-fixtures.mjs, no key needed), every
 * mapped E2EE model is served by NEAR AI (`tee_provider: near-ai`) and its reply carries NEAR's
 * evidence: a hex TDX quote whose report data is the Ethereum address of `signing_key`
 * (Keccak-256 of the key's 64 coordinate bytes, last 20 bytes), 12 zero bytes, then our 32-byte
 * nonce; and NVIDIA GPU evidence for NRAS with the same nonce. This module requires Venice's own
 * `verified` flag, the nonce echoed, the requested model, a quote Intel's DCAP verification
 * accepts (UpToDate or OutOfDate, not debug), the key binding and nonce in the report data, and a
 * passing NRAS verdict for our nonce. The quote and GPU checks are NEAR's verifier dependencies.
 * The app compose and event log are not checked against the quote (that would be needed for B).
 *
 * Fields from https://docs.venice.ai/guides/features/tee-e2ee-models, read 2026-12-09.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesEqual, checkGpu, checkedQuote, type NearVerifierDeps } from '../near/nearAttestation';
import { isRecord } from '../../../../../shared/utils/isRecord';

export type VeniceAttestationDetail =
  | 'bad-shape'
  | 'not-verified'
  | 'nonce'
  | 'model'
  | 'quote'
  | 'tcb-status'
  | 'debug'
  | 'report-data-key'
  | 'gpu-nonce'
  | 'gpu-verdict';

export type VeniceAttestationResult =
  | { ok: true; signingKeyHex: string; tcbStatus: string }
  | { ok: false; detail: VeniceAttestationDetail; tcbStatus?: string };

const NONCE_HEX = /^[0-9a-fA-F]{64}$/;
const KEY_HEX = /^04[0-9a-fA-F]{128}$/;
const EVEN_HEX = /^(?:[0-9a-fA-F]{2})+$/;

interface Evidence {
  verified: unknown;
  nonce: string;
  model: string;
  signingKeyHex: string;
  quoteHex: string;
  gpuPayload: Record<string, unknown>;
}

function parseEvidence(reply: unknown): Evidence | null {
  if (!isRecord(reply)) return null;
  const { nonce, model, signing_key, signing_algo, intel_quote, nvidia_payload } = reply;
  if (typeof nonce !== 'string' || typeof model !== 'string') return null;
  if (signing_algo !== undefined && signing_algo !== 'ecdsa') return null;
  if (typeof signing_key !== 'string') return null;
  const key = signing_key.length === 128 ? `04${signing_key}` : signing_key;
  if (!KEY_HEX.test(key)) return null;
  try {
    secp256k1.Point.fromBytes(hexToBytes(key));
  } catch {
    return null;
  }
  if (typeof intel_quote !== 'string' || !EVEN_HEX.test(intel_quote)) return null;
  if (typeof nvidia_payload !== 'string') return null;
  let gpuPayload: unknown;
  try {
    gpuPayload = JSON.parse(nvidia_payload);
  } catch {
    return null;
  }
  if (!isRecord(gpuPayload)) return null;
  return { verified: reply.verified, nonce, model, signingKeyHex: key.toLowerCase(), quoteHex: intel_quote, gpuPayload };
}

/** The Ethereum address of an uncompressed secp256k1 key. */
function addressOf(keyHex: string): Uint8Array {
  return keccak_256(hexToBytes(keyHex).subarray(1)).subarray(12);
}

/**
 * Verifies Venice's attestation reply for `model`, requested with the 32-byte `nonceHex`.
 * Returns the enclave key to seal to only when every check passes. Throws when Intel's or
 * NVIDIA's service can't be reached or the signal aborts; the caller reports that as unreachable.
 */
export async function verifyVeniceAttestation(
  reply: unknown,
  model: string,
  nonceHex: string,
  deps: NearVerifierDeps,
  signal: AbortSignal,
): Promise<VeniceAttestationResult> {
  signal.throwIfAborted();
  const evidence = parseEvidence(reply);
  if (!evidence || !NONCE_HEX.test(nonceHex)) return { ok: false, detail: 'bad-shape' };
  if (evidence.verified !== true) return { ok: false, detail: 'not-verified' };
  if (evidence.nonce.toLowerCase() !== nonceHex.toLowerCase()) return { ok: false, detail: 'nonce' };
  if (evidence.model !== model) return { ok: false, detail: 'model' };

  const checked = await checkedQuote(evidence.quoteHex, deps, signal);
  if (checked.ok === false) return checked;
  const quote = checked.quote;
  const failed = (detail: VeniceAttestationDetail): VeniceAttestationResult => ({ ok: false, detail, tcbStatus: quote.status });

  const reportData = quote.reportData;
  if (reportData.length !== 64) return failed('report-data-key');
  if (!bytesEqual(reportData.subarray(0, 20), addressOf(evidence.signingKeyHex))) return failed('report-data-key');
  if (reportData.subarray(20, 32).some((b) => b !== 0)) return failed('report-data-key');
  if (!bytesEqual(reportData.subarray(32, 64), hexToBytes(nonceHex))) return failed('nonce');

  const gpuFailure = await checkGpu(evidence.gpuPayload, nonceHex, deps, signal);
  if (gpuFailure !== null) return failed(gpuFailure);

  return { ok: true, signingKeyHex: evidence.signingKeyHex, tcbStatus: quote.status };
}
