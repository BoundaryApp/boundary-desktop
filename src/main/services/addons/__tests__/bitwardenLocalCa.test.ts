import { describe, expect, it, vi } from 'vitest';

vi.mock('../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../stackScripts', () => ({ composeOnStack: vi.fn(), stackPaths: vi.fn() }));

import { parseCaNames, replaceLocalVaultCa, type LocalCaDeps } from '../bitwardenLocalCa';

const TLS = '/stacks/test/data/addons/bitwarden/local/tls';
const CA = `${TLS}/ca.crt`;
const OLD_NAMES = ['vaultwarden.vault.internal'];
const NEW_NAMES = ['vaultwarden.localhost', 'vaultwarden.vault.internal'];

function deps(over: Partial<LocalCaDeps> = {}): LocalCaDeps & {
  compose: ReturnType<typeof vi.fn>;
  trustOnMac: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
} {
  return {
    tlsDir: async () => TLS,
    exists: async () => true,
    caNames: async () => OLD_NAMES,
    compose: vi.fn(async () => ({ stdout: '' })),
    platform: 'darwin',
    trustOnMac: vi.fn(async () => undefined),
    log: vi.fn(),
    ...over,
  } as never;
}

describe('replaceLocalVaultCa', () => {
  it('rotates a CA without vaultwarden.localhost, restarts the sidecar and broker, then trusts the new CA', async () => {
    const d = deps();
    await expect(replaceLocalVaultCa(d)).resolves.toEqual({ ok: true, rotated: true });
    expect(d.compose.mock.calls).toEqual([
      [['run', '--rm', '--no-deps', '-T', 'bitwarden-setup', 'tls', '--rotate'], { profiles: ['bitwarden-tools'], timeoutMs: 180_000 }],
      [['restart', 'vaultwarden-tls'], { profiles: ['vault'], timeoutMs: 120_000 }],
      [['restart', 'bitwarden-broker'], { profiles: ['bitwarden'], timeoutMs: 120_000 }],
    ]);
    expect(d.trustOnMac).toHaveBeenCalledWith(CA);
  });

  it('keeps a CA that already covers both names, so a retry trusts the CA it made', async () => {
    const d = deps({ caNames: async () => NEW_NAMES });
    await expect(replaceLocalVaultCa(d)).resolves.toEqual({ ok: true, rotated: false });
    expect(d.compose.mock.calls[0][0]).toEqual(['run', '--rm', '--no-deps', '-T', 'bitwarden-setup', 'tls']);
    expect(d.compose).toHaveBeenCalledTimes(3);
  });

  it('rotates when the names can’t be read, or when the CA permits other names too', async () => {
    for (const names of [null, ['localhost', ...NEW_NAMES]]) {
      const d = deps({ caNames: async () => names });
      await replaceLocalVaultCa(d);
      expect(d.compose.mock.calls[0][0]).toContain('--rotate');
    }
  });

  it('does nothing without a ca.crt', async () => {
    const d = deps({ exists: async () => false });
    await expect(replaceLocalVaultCa(d)).resolves.toMatchObject({ ok: false, reason: 'no-ca' });
    expect(d.compose).not.toHaveBeenCalled();
  });

  it('stops before the restarts when setup fails, with compose’s last stderr line', async () => {
    const failure = Object.assign(new Error('Command failed'), { stderr: 'pulling\nThe CA in /local/tls is missing ca.key\n' });
    const d = deps({ compose: vi.fn(async () => Promise.reject(failure)) });
    await expect(replaceLocalVaultCa(d)).resolves.toEqual({
      ok: false,
      reason: 'failed',
      message: 'The certificate couldn’t be replaced: The CA in /local/tls is missing ca.key',
    });
    expect(d.compose).toHaveBeenCalledTimes(1);
    expect(d.trustOnMac).not.toHaveBeenCalled();
  });

  it('reports a failed restart without trusting', async () => {
    const compose = vi.fn(async (args: string[]) => {
      if (args[0] === 'restart') throw new Error('no such service');
      return { stdout: '' };
    });
    const d = deps({ compose });
    await expect(replaceLocalVaultCa(d)).resolves.toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('didn’t restart') });
    expect(d.trustOnMac).not.toHaveBeenCalled();
  });

  it('keeps the entry when the keychain step is cancelled', async () => {
    const d = deps({ trustOnMac: vi.fn(async () => Promise.reject(new Error('The authorization was canceled by the user.'))) });
    const result = await replaceLocalVaultCa(d);
    expect(result).toMatchObject({ ok: false, reason: 'trust-failed' });
    expect('message' in result ? result.message : '').toContain(CA);
  });

  it('names the file to import on a platform without the keychain step', async () => {
    const d = deps({ platform: 'linux' });
    const result = await replaceLocalVaultCa(d);
    expect(result).toMatchObject({ ok: false, reason: 'trust-manual' });
    expect('message' in result ? result.message : '').toContain(CA);
    expect(d.trustOnMac).not.toHaveBeenCalled();
  });

  it('logs metadata only', async () => {
    const d = deps();
    await replaceLocalVaultCa(d);
    for (const [, details] of d.log.mock.calls) {
      expect(Object.keys(details as object).every((k) => ['rotate', 'namesRead', 'ms', 'reason', 'platform'].includes(k))).toBe(true);
    }
  });
});

describe('parseCaNames', () => {
  // The Name Constraints block as openssl (and macOS's LibreSSL) prints it for setup/tls.py's CA.
  const text = [
    '        X509v3 extensions:',
    '            X509v3 Basic Constraints: critical',
    '                CA:TRUE, pathlen:0',
    '            X509v3 Name Constraints: critical',
    '                Permitted:',
    '                  DNS:vaultwarden.vault.internal',
    '                  DNS:vaultwarden.localhost',
    '            X509v3 Subject Key Identifier: ',
    '                AB:CD',
    '    Signature Algorithm: ecdsa-with-SHA256',
  ].join('\n');

  it('reads the permitted DNS names, sorted', () => {
    expect(parseCaNames(text)).toEqual(NEW_NAMES);
  });

  it('stops at the Excluded list', () => {
    expect(parseCaNames(text.replace('                  DNS:vaultwarden.localhost', '                Excluded:\n                  DNS:evil.example'))).toEqual([
      'vaultwarden.vault.internal',
    ]);
  });

  it('is empty without a Name Constraints extension', () => {
    expect(parseCaNames('X509v3 Basic Constraints: critical\n  DNS:other.example\n')).toEqual([]);
  });
});
