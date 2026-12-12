/**
 * Stack contract: the `needs_user` `bitwarden-local-ca` fix (stack v0.3.19). Makes a CA with the
 * stack's own `setup/tls.py` from v0.3.18 (which `make vault-init` wrote before the web vault
 * moved), then runs `replaceLocalVaultCa` with `bitwarden-setup tls` standing in as the v0.3.19
 * `tls.py` run on this host against a temp folder, and with the real `openssl` read of the CA's
 * name constraints. Compose restarts and the keychain step are stubs, so no container or trust
 * setting changes. Needs the stack's git checkout with the v0.3.18 and v0.3.19 tags, `python3`
 * with `cryptography`, and `openssl`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { opensslCaNames, replaceLocalVaultCa } from '../../addons/bitwardenLocalCa';
import { defaultStackRoot } from './stackHarness';

const root = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();

function tryRun(file: string, args: string[], cwd?: string): string | null {
  try {
    return execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

const tagged = (tag: string) => !!root && tryRun('git', ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`], root) !== null;
const ready =
  tagged('v0.3.18') && tagged('v0.3.19') && tryRun('python3', ['-c', 'import cryptography']) !== null && tryRun('openssl', ['version']) !== null;

/** Writes the stack's broker setup folder at `tag` (tls.py and the broker package it imports) under `dest`. */
function extractSetup(tag: string, dest: string): string {
  fs.mkdirSync(dest, { recursive: true });
  const tar = execFileSync('git', ['archive', tag, 'compose/bitwarden-broker'], { cwd: root!, maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', dest], { input: tar });
  return path.join(dest, 'compose', 'bitwarden-broker');
}

/** Runs `tls.make_local_tls(dir, rotate=...)` from the setup folder, as `bitwarden-setup tls [--rotate]` does. */
function runTls(setupDir: string, dir: string, rotate: boolean): void {
  const program = `import sys; sys.path[:0] = ['setup', '.']\nimport tls\ntls.make_local_tls(sys.argv[1], rotate=sys.argv[2] == '1')\n`;
  execFileSync('python3', ['-I', '-c', program, dir, rotate ? '1' : '0'], { cwd: setupDir, stdio: ['ignore', 'pipe', 'pipe'] });
}

describe.skipIf(!ready)('bitwarden-local-ca against the stack’s tls.py', () => {
  let tmp = '';
  let oldSetup = '';
  let newSetup = '';
  let tlsDir = '';

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-local-ca-'));
    oldSetup = extractSetup('v0.3.18', path.join(tmp, 'v0.3.18'));
    newSetup = extractSetup('v0.3.19', path.join(tmp, 'v0.3.19'));
    tlsDir = path.join(tmp, 'local', 'tls');
    runTls(oldSetup, tlsDir, false);
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  function deps() {
    const compose = vi.fn(async (args: string[]) => {
      if (args.includes('bitwarden-setup')) runTls(newSetup, tlsDir, args.includes('--rotate'));
      return { stdout: '' };
    });
    return {
      tlsDir: async () => tlsDir,
      exists: async (file: string) => fs.existsSync(file),
      caNames: opensslCaNames,
      compose,
      platform: 'darwin' as const,
      trustOnMac: vi.fn(async () => undefined),
      log: vi.fn(),
    };
  }

  it('reads a v0.3.18 CA as covering only vaultwarden.vault.internal', async () => {
    await expect(opensslCaNames(path.join(tlsDir, 'ca.crt'))).resolves.toEqual(['vaultwarden.vault.internal']);
  });

  it('rotates it into a CA the v0.3.19 hook accepts, then trusts that file', async () => {
    const before = fs.readFileSync(path.join(tlsDir, 'ca.crt'), 'utf8');
    const d = deps();
    await expect(replaceLocalVaultCa(d)).resolves.toEqual({ ok: true, rotated: true });
    const after = fs.readFileSync(path.join(tlsDir, 'ca.crt'), 'utf8');
    expect(after).not.toBe(before);
    await expect(opensslCaNames(path.join(tlsDir, 'ca.crt'))).resolves.toEqual(['vaultwarden.localhost', 'vaultwarden.vault.internal']);
    expect(d.trustOnMac).toHaveBeenCalledWith(path.join(tlsDir, 'ca.crt'));
  });

  it('keeps that CA on a retry', async () => {
    const before = fs.readFileSync(path.join(tlsDir, 'ca.crt'), 'utf8');
    const d = deps();
    await expect(replaceLocalVaultCa(d)).resolves.toEqual({ ok: true, rotated: false });
    expect(fs.readFileSync(path.join(tlsDir, 'ca.crt'), 'utf8')).toBe(before);
  });
});
