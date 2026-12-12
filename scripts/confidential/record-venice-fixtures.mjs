#!/usr/bin/env node
/**
 * Records the public evidence veniceAttestation.test.ts verifies offline: Venice's TEE
 * attestation for each E2EE model Boundary maps, Intel's collateral and NVIDIA's NRAS reply for
 * the first one, and NVIDIA's signing keys. No API key is used; Venice's attestation endpoint
 * answered without one on 2026-12-09. Run it with `bun run record:venice-fixtures` and commit
 * the fixtures it writes.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCollateralFromPcs } from '@phala/dcap-qvl';

const MODELS = ['e2ee-qwen3-8-27b', 'e2ee-deepseek-v4-1-flash-1017', 'e2ee-glm-5-3-flash'];
const ATTESTATION_URL = 'https://api.venice.ai/api/v1/tee/attestation';
const NRAS_URL = 'https://nras.attestation.nvidia.com/v3/attest/gpu';
const JWKS_URL = 'https://nras.attestation.nvidia.com/.well-known/jwks.json';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = join(root, 'src/main/services/inference/confidential/venice/__tests__/fixtures');

async function json(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url.split('?')[0]} answered ${res.status}`);
  return res.json();
}

function write(name, value) {
  writeFileSync(join(out, name), `${JSON.stringify(value, null, 2)}\n`);
  console.log(`wrote ${name}`);
}

const nonce = randomBytes(32).toString('hex');
const attestations = {};
for (const model of MODELS) {
  const query = new URLSearchParams({ model, nonce });
  attestations[model] = await json(`${ATTESTATION_URL}?${query}`);
  const a = attestations[model];
  console.log(`${model}: tee_provider=${a.tee_provider} upstream=${a.upstream_model} gpu=${typeof a.nvidia_payload === 'string'}`);
}

const first = attestations[MODELS[0]];
const collateral = await getCollateralFromPcs(Buffer.from(first.intel_quote, 'hex'));
const nras = await json(NRAS_URL, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: first.nvidia_payload,
});
const jwks = await json(JWKS_URL);
const recordedAt = new Date();

mkdirSync(out, { recursive: true });
write('recording.json', {
  models: MODELS,
  nonce,
  recordedAt: recordedAt.toISOString(),
  recordedAtSecs: Math.floor(recordedAt.getTime() / 1000),
});
write('attestations.json', attestations);
write('intel-collateral.json', collateral);
write('nras-reply.json', nras);
write('nvidia-jwks.json', jwks);
