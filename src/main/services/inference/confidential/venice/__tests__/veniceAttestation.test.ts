import { readFileSync } from 'node:fs';
import path from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveNearVerifierDeps, type NearQuoteResult, type NearVerifierDeps } from '../../near/nearAttestation';
import { verifyVeniceAttestation, type VeniceAttestationDetail } from '../veniceAttestation';

/**
 * Evidence recorded without a key by scripts/confidential/record-venice-fixtures.mjs on
 * 2026-12-09: Venice's attestation for three E2EE models (served by NEAR AI), Intel's collateral
 * and NVIDIA's NRAS reply for the first, and NVIDIA's signing keys. The clock is set to the
 * recording time so the collateral and tokens are valid.
 */
const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const readFixture = (name: string): unknown => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8'));
const recording = readFixture('recording.json') as { models: string[]; nonce: string; recordedAt: string };
const collateral = readFixture('intel-collateral.json');
const nrasReply = readFixture('nras-reply.json');
const nvidiaJwks = readFixture('nvidia-jwks.json');

vi.mock('@phala/dcap-qvl', async (importActual) => {
  const actual = await importActual<typeof import('@phala/dcap-qvl')>();
  return { ...actual, getCollateralFromPcs: vi.fn(async () => collateral) };
});

const NRAS_URL = 'https://nras.attestation.nvidia.com/v3/attest/gpu';
const JWKS_URL = 'https://nras.attestation.nvidia.com/.well-known/jwks.json';
const MODEL = 'e2ee-qwen3-8-27b';
const OTHER_NONCE = 'ab'.repeat(32);

type Reply = Record<string, unknown> & { signing_key: string; nvidia_payload: string; intel_quote: string };

function freshReply(model = MODEL): Reply {
  return (readFixture('attestations.json') as Record<string, Reply>)[model];
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function fixtureFetch(): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const url = String(input);
    if (url === NRAS_URL && init?.method === 'POST') return jsonResponse(nrasReply);
    if (url === JWKS_URL) return jsonResponse(nvidiaJwks);
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

const fixtureDeps = (): NearVerifierDeps => liveNearVerifierDeps(fixtureFetch());

/** Deps whose quote check returns the real result with `change` applied. */
function quoteDeps(change: (q: NearQuoteResult) => NearQuoteResult): NearVerifierDeps {
  const live = fixtureDeps();
  return { ...live, verifyQuote: async (hex, signal) => change(await live.verifyQuote(hex, signal)) };
}

const signal = (): AbortSignal => new AbortController().signal;

async function detailOf(
  reply: unknown,
  deps: NearVerifierDeps = fixtureDeps(),
  opts: { model?: string; nonce?: string } = {},
): Promise<VeniceAttestationDetail> {
  const result = await verifyVeniceAttestation(reply, opts.model ?? MODEL, opts.nonce ?? recording.nonce, deps, signal());
  if (result.ok === false) return result.detail;
  throw new Error('expected the attestation to fail');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(recording.recordedAt));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('verifyVeniceAttestation', () => {
  it('passes recorded evidence and returns the bound key', async () => {
    const reply = freshReply();
    const result = await verifyVeniceAttestation(reply, MODEL, recording.nonce, fixtureDeps(), signal());
    expect(result).toEqual({
      ok: true,
      signingKeyHex: reply.signing_key.toLowerCase(),
      tcbStatus: expect.stringMatching(/^(UpToDate|OutOfDate)$/),
    });
  });

  it('records a NEAR-served, key-bound reply for every mapped model', () => {
    for (const model of recording.models) {
      const reply = freshReply(model);
      expect(reply.tee_provider).toBe('near-ai');
      expect(reply.model).toBe(model);
      expect(typeof reply.nvidia_payload).toBe('string');
    }
  });

  it('fails unverified', async () => {
    expect(await detailOf({ ...freshReply(), verified: false })).toBe('not-verified');
  });

  it('fails wrong nonce', async () => {
    expect(await detailOf(freshReply(), fixtureDeps(), { nonce: OTHER_NONCE })).toBe('nonce');
  });

  it('fails when the report data holds another nonce', async () => {
    const deps = quoteDeps((q) => {
      const reportData = q.reportData.slice();
      reportData[63] ^= 1;
      return { ...q, reportData };
    });
    expect(await detailOf(freshReply(), deps)).toBe('nonce');
  });

  it('fails wrong model', async () => {
    expect(await detailOf(freshReply(), fixtureDeps(), { model: 'e2ee-glm-5-3-flash' })).toBe('model');
  });

  it('fails debug quote', async () => {
    expect(await detailOf(freshReply(), quoteDeps((q) => ({ ...q, debug: true })))).toBe('debug');
  });

  it('fails a TCB status other than UpToDate or OutOfDate', async () => {
    expect(await detailOf(freshReply(), quoteDeps((q) => ({ ...q, status: 'Revoked' })))).toBe('tcb-status');
  });

  it('fails a flipped quote byte', async () => {
    const reply = freshReply();
    const quote = hexToBytes(reply.intel_quote);
    quote[700] ^= 0xff;
    expect(await detailOf({ ...reply, intel_quote: bytesToHex(quote) })).toBe('quote');
  });

  it('fails when report data names another key', async () => {
    const other = bytesToHex(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), false));
    expect(await detailOf({ ...freshReply(), signing_key: other })).toBe('report-data-key');
  });

  it('fails when the report data carries no binding', async () => {
    const deps = quoteDeps((q) => {
      const reportData = q.reportData.slice();
      reportData.fill(0, 0, 32);
      return { ...q, reportData };
    });
    expect(await detailOf(freshReply(), deps)).toBe('report-data-key');
  });

  it('fails when the padding after the address isn’t zero', async () => {
    const deps = quoteDeps((q) => {
      const reportData = q.reportData.slice();
      reportData[25] = 1;
      return { ...q, reportData };
    });
    expect(await detailOf(freshReply(), deps)).toBe('report-data-key');
  });

  it('fails GPU nonce mismatch', async () => {
    const reply = freshReply();
    const payload = JSON.parse(reply.nvidia_payload) as Record<string, unknown>;
    expect(await detailOf({ ...reply, nvidia_payload: JSON.stringify({ ...payload, nonce: OTHER_NONCE }) })).toBe('gpu-nonce');
  });

  it('fails a false GPU verdict', async () => {
    const deps = { ...fixtureDeps(), verifyGpu: async () => ({ verdict: false, nonce: recording.nonce }) };
    expect(await detailOf(freshReply(), deps)).toBe('gpu-verdict');
  });

  it('fails a GPU verdict signed for another nonce', async () => {
    const deps = { ...fixtureDeps(), verifyGpu: async () => ({ verdict: true, nonce: OTHER_NONCE }) };
    expect(await detailOf(freshReply(), deps)).toBe('gpu-nonce');
  });

  it('fails malformed evidence without calling a service', async () => {
    const deps: NearVerifierDeps = {
      verifyQuote: vi.fn(async () => {
        throw new Error('not called');
      }),
      verifyGpu: vi.fn(async () => {
        throw new Error('not called');
      }),
    };
    const reply = freshReply();
    for (const bad of [
      null,
      'text',
      { ...reply, signing_key: 'abcd' },
      { ...reply, intel_quote: 'not hex' },
      { ...reply, nvidia_payload: '{' },
      { ...reply, nonce: 7 },
      { ...reply, signing_algo: 'ed25519' },
    ]) {
      expect(await detailOf(bad, deps)).toBe('bad-shape');
    }
    expect(deps.verifyQuote).not.toHaveBeenCalled();
    expect(deps.verifyGpu).not.toHaveBeenCalled();
  });

  it('throws when a service can’t be reached rather than passing', async () => {
    const deps = {
      ...fixtureDeps(),
      verifyGpu: async (): Promise<never> => {
        throw new Error('NRAS is unavailable');
      },
    };
    await expect(verifyVeniceAttestation(freshReply(), MODEL, recording.nonce, deps, signal())).rejects.toThrow();
  });
});
