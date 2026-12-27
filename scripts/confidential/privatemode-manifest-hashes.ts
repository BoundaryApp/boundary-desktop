#!/usr/bin/env bun
/**
 * Prints the two digests Boundary's catalog pins for a Privatemode manifest: `manifestSha256`
 * (the exact bytes, level A) and `hardwareSha256` (its hardware settings, level B). Pass a manifest
 * file, or nothing to read the one Privatemode's CDN serves now. Run it with
 * `bun run privatemode:hashes [file]`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MANIFEST_URL, hardwareSha256Of } from '../../src/main/services/inference/confidential/privatemode/privatemodeAttestation';

async function manifestBytes(file: string | undefined): Promise<Uint8Array> {
  if (file !== undefined) return readFileSync(file);
  const res = await fetch(MANIFEST_URL);
  if (!res.ok) throw new Error(`${MANIFEST_URL} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

const bytes = await manifestBytes(process.argv[2]);
const hardware = hardwareSha256Of(JSON.parse(new TextDecoder().decode(bytes)));
console.log(`manifestSha256 ${createHash('sha256').update(bytes).digest('hex')}`);
console.log(`hardwareSha256 ${hardware ?? '(none: ReferenceValues missing or malformed)'}`);
if (hardware === null) process.exitCode = 1;
