import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { persistDebugLog } from '../../persistDebugLog';
import { bitwardenHostDataDir } from './bitwardenFolders';
import { composeOnStack, stackPaths } from './stackScripts';
import { errorText } from '../../../shared/utils/errorText';

/**
 * The stack's v0.3.19 upgrade hook reports `needs_user` `bitwarden-local-ca` when local mode is
 * on and `<BITWARDEN_HOST_DATA_DIR>/local/tls/ca.crt` is a CA made before the web vault moved to
 * `https://vaultwarden.localhost:<port>`: its name constraint covers only
 * `vaultwarden.vault.internal`. The hook's fix is `bitwarden-setup tls --rotate`, a restart of
 * `vaultwarden-tls` and `bitwarden-broker`, then trusting the new `ca.crt` in the browser.
 *
 * Boundary runs the first two with the stack's script environment, so compose reaches its own
 * project, and on macOS adds the new CA to the login keychain as a trusted root, the command the
 * stack's `vault.sh` `trust_hint` prints. macOS asks for the user's password before it changes
 * trust settings. Elsewhere the user imports the file themselves.
 *
 * `--rotate` runs only while the CA doesn't cover both names, so a retry after a failed restart or
 * a cancelled password prompt keeps the CA it made. Without `--rotate`, `tls` keeps a CA that
 * covers both names and issues a server pair from it when the pair's names differ.
 */

/** The CA's permitted names that the v0.3.19 hook checks for (setup/tls.py LOCAL_NAME, BROWSER_NAME). */
const CA_NAMES = ['vaultwarden.localhost', 'vaultwarden.vault.internal'];

const SETUP_TIMEOUT_MS = 180_000;
const RESTART_TIMEOUT_MS = 120_000;
/** The keychain step waits on the user's password prompt. */
const TRUST_TIMEOUT_MS = 300_000;

export type LocalCaResult =
  | { ok: true; rotated: boolean }
  | {
      ok: false;
      /**
       * `no-ca`: there is no `ca.crt` to replace. `failed`: setup or a restart failed.
       * `trust-failed`: the new CA is in place, but the keychain step failed or was cancelled.
       * `trust-manual`: the new CA is in place; on this platform the user trusts it themselves.
       */
      reason: 'no-ca' | 'failed' | 'trust-failed' | 'trust-manual';
      message: string;
    };

export interface LocalCaDeps {
  /** `<BITWARDEN_HOST_DATA_DIR>/local/tls` on this computer. */
  tlsDir(): Promise<string>;
  exists(file: string): Promise<boolean>;
  /** The CA's permitted DNS names, sorted; null when they can't be read. */
  caNames(caFile: string): Promise<string[] | null>;
  /** Compose with the stack's script environment; rejects on a non-zero exit. */
  compose(args: string[], options: { profiles: string[]; timeoutMs: number }): Promise<unknown>;
  platform: NodeJS.Platform;
  /** Adds `caFile` to the login keychain as a trusted root; rejects when macOS refuses or the user cancels. */
  trustOnMac(caFile: string): Promise<void>;
  /** Metadata only. */
  log(message: string, details: Record<string, unknown>): void;
}

function commandErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) return stderr.trim().split('\n').at(-1) ?? stderr.trim();
  }
  return errorText(error);
}

function coversBoth(names: string[] | null): boolean {
  return !!names && names.length === CA_NAMES.length && CA_NAMES.every((n, i) => names[i] === n);
}

/** Replaces the local web vault's CA when it doesn't cover `vaultwarden.localhost`, restarts what serves or trusts it, then trusts it. */
export async function replaceLocalVaultCa(deps: LocalCaDeps): Promise<LocalCaResult> {
  const dir = await deps.tlsDir();
  const caFile = path.join(dir, 'ca.crt');
  if (!(await deps.exists(caFile))) {
    deps.log('local ca skipped', { reason: 'no-ca' });
    return { ok: false, reason: 'no-ca', message: 'This computer has no local web vault certificate, so there’s nothing to replace.' };
  }
  const names = await deps.caNames(caFile);
  const rotate = !coversBoth(names);
  const startedAt = Date.now();
  try {
    await deps.compose(['run', '--rm', '--no-deps', '-T', 'bitwarden-setup', 'tls', ...(rotate ? ['--rotate'] : [])], {
      profiles: ['bitwarden-tools'],
      timeoutMs: SETUP_TIMEOUT_MS,
    });
  } catch (error) {
    deps.log('local ca setup failed', { rotate, namesRead: names !== null, ms: Date.now() - startedAt });
    return { ok: false, reason: 'failed', message: `The certificate couldn’t be replaced: ${commandErrorText(error)}` };
  }
  deps.log('local ca setup done', { rotate, namesRead: names !== null, ms: Date.now() - startedAt });
  // `restart` leaves a service that isn't running alone.
  try {
    await deps.compose(['restart', 'vaultwarden-tls'], { profiles: ['vault'], timeoutMs: RESTART_TIMEOUT_MS });
    await deps.compose(['restart', 'bitwarden-broker'], { profiles: ['bitwarden'], timeoutMs: RESTART_TIMEOUT_MS });
  } catch (error) {
    deps.log('local ca restart failed', { rotate });
    return {
      ok: false,
      reason: 'failed',
      message: `The certificate was replaced, but the vault didn’t restart to use it: ${commandErrorText(error)}`,
    };
  }
  if (deps.platform !== 'darwin') {
    deps.log('local ca trust manual', { rotate, platform: deps.platform });
    return {
      ok: false,
      reason: 'trust-manual',
      message: `The certificate was replaced. Import ${caFile} as a certificate authority in your browser’s certificate settings, then dismiss this.`,
    };
  }
  try {
    await deps.trustOnMac(caFile);
  } catch (error) {
    deps.log('local ca trust failed', { rotate });
    return {
      ok: false,
      reason: 'trust-failed',
      message: `The certificate was replaced, but macOS didn’t trust it: ${commandErrorText(error)}. Try again, or trust ${caFile} in Keychain Access.`,
    };
  }
  deps.log('local ca done', { rotate });
  return { ok: true, rotated: rotate };
}

const execFileAsync = promisify(execFile);

/** The permitted DNS names in `openssl x509 -text`'s Name Constraints, as the v0.3.19 hook's `ca_names` reads them. */
export function parseCaNames(text: string): string[] {
  const names: string[] = [];
  let inside = false;
  for (const line of text.split('\n')) {
    if (line.includes('Name Constraints')) {
      inside = true;
      continue;
    }
    if (inside && /X509v3|Excluded|Signature Algorithm/.test(line)) inside = false;
    if (inside && line.includes('DNS:')) names.push(line.replace(/.*DNS:/, '').trim());
  }
  return names.sort();
}

export async function opensslCaNames(caFile: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync('openssl', ['x509', '-in', caFile, '-noout', '-text'], { encoding: 'utf8', timeout: 10_000 });
    return parseCaNames(stdout);
  } catch {
    return null;
  }
}

async function trustInLoginKeychain(caFile: string): Promise<void> {
  const keychain = path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db');
  await execFileAsync('/usr/bin/security', ['add-trusted-cert', '-r', 'trustRoot', '-k', keychain, caFile], {
    encoding: 'utf8',
    timeout: TRUST_TIMEOUT_MS,
  });
}

/** `replaceLocalVaultCa` on the active stack, which must be on this computer. */
export function replaceLocalVaultCaOnStack(): Promise<LocalCaResult> {
  return replaceLocalVaultCa({
    tlsDir: async () => path.join(await bitwardenHostDataDir(stackPaths().root), 'local', 'tls'),
    exists: async (file) => (await fs.promises.stat(file).catch((): null => null))?.isFile() ?? false,
    caNames: opensslCaNames,
    compose: (args, options) => composeOnStack(args, options),
    platform: process.platform,
    trustOnMac: trustInLoginKeychain,
    log: (message, details) => persistDebugLog('addons', `bitwarden ${message}`, details),
  });
}
