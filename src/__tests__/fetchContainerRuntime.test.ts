import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/fetch-container-runtime.sh');
const realPins = resolve('scripts/container-runtime.sha256');

/**
 * Sources the fetch script (which then defines its functions without fetching) and runs `body`.
 * `curl` on PATH is a stand-in that writes `CURL_BODY` to its `-o` file.
 */
function run(body: string, env: Record<string, string> = {}) {
  const result = spawnSync('bash', ['-c', `source "${script}"\n${body}`], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function writePins(lines: Record<string, string>) {
  const file = join(dir, 'pins.sha256');
  writeFileSync(file, `# test pins\n${Object.entries(lines).map(([url, hash]) => `${hash}  ${url}\n`).join('')}`);
  return file;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fetch-runtime-'));
  writeFileSync(
    join(dir, 'curl'),
    '#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do if [[ "$1" == -o ]]; then out="$2"; shift; fi; shift; done\nprintf %s "${CURL_BODY}" > "${out}"\n'
  );
  chmodSync(join(dir, 'curl'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('container-runtime.sha256', () => {
  it('pins every download at the default versions, and nothing else', () => {
    const assets = run('runtime_assets');
    expect(assets.code).toBe(0);
    const urls = assets.stdout.trim().split('\n').map((line) => line.split(' ')[1]);
    const pinned = readFileSync(realPins, 'utf8')
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.split(/\s+/));
    for (const [hash] of pinned) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(pinned.map(([, url]) => url).sort()).toEqual([...urls].sort());
    expect(run('preflight_hashes').code).toBe(0);
  });
});

describe('download', () => {
  const url = 'https://example.com/v1/tool';

  it('keeps a file whose hash matches its pin', () => {
    const pins = writePins({ [url]: sha256('good') });
    const result = run(`download "${url}" "${dir}/tool" TOOL_SHA256`, { CONTAINER_RUNTIME_PINS: pins, CURL_BODY: 'good' });
    expect(result.code).toBe(0);
    expect(readFileSync(join(dir, 'tool'), 'utf8')).toBe('good');
  });

  it('stops on a mismatch, naming the URL and both hashes, and removes the file', () => {
    const pins = writePins({ [url]: sha256('good') });
    const result = run(`download "${url}" "${dir}/tool" TOOL_SHA256\necho after`, {
      CONTAINER_RUNTIME_PINS: pins,
      CURL_BODY: 'tampered',
    });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('after');
    expect(result.stderr).toContain(`SHA-256 mismatch for ${url}`);
    expect(result.stderr).toContain(sha256('good'));
    expect(result.stderr).toContain(sha256('tampered'));
    expect(existsSync(join(dir, 'tool'))).toBe(false);
  });

  it('checks an unpinned URL against its override variable', () => {
    const pins = writePins({});
    const env = { CONTAINER_RUNTIME_PINS: pins, CURL_BODY: 'good' };
    expect(run(`download "${url}" "${dir}/tool" TOOL_SHA256`, { ...env, TOOL_SHA256: sha256('good') }).code).toBe(0);
    expect(run(`download "${url}" "${dir}/tool" TOOL_SHA256`, { ...env, TOOL_SHA256: sha256('other') }).code).toBe(1);
  });

  it('stops when the override variable disagrees with the pin', () => {
    const pins = writePins({ [url]: sha256('good') });
    const result = run(`download "${url}" "${dir}/tool" TOOL_SHA256\necho after`, {
      CONTAINER_RUNTIME_PINS: pins,
      CURL_BODY: 'good',
      TOOL_SHA256: sha256('other'),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('after');
    expect(result.stderr).toContain('TOOL_SHA256');
  });
});

describe('preflight_hashes', () => {
  it('refuses an overridden version with no pinned hash', () => {
    const result = run('preflight_hashes', { PODMAN_ARM_VERSION: '9.9.9' });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('v9.9.9/podman-remote-release-darwin_arm64.zip');
    expect(result.stderr).toContain('PODMAN_ARM_SHA256');
  });

  it('accepts an overridden version with its hash variable', () => {
    expect(run('preflight_hashes', { PODMAN_ARM_VERSION: '9.9.9', PODMAN_ARM_SHA256: sha256('x') }).code).toBe(0);
  });

  it('lets an unpinned version through only with the opt-out, and never under CI', () => {
    const env = { PODMAN_ARM_VERSION: '9.9.9', CONTAINER_RUNTIME_ALLOW_UNPINNED: '1' };
    expect(run('preflight_hashes', env).code).toBe(0);
    const ci = run('preflight_hashes', { ...env, CI: 'true' });
    expect(ci.code).toBe(1);
    expect(ci.stderr).toContain('refused when CI is set');
  });
});
