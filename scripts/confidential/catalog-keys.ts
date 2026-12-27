#!/usr/bin/env bun
/**
 * Makes the two key pairs that may sign the published confidential catalog (ADR 0047 decision 4).
 * Run once with `bun run catalog:keys`. The active private key goes to the login keychain with no
 * trusted apps, so macOS asks before every read. The spare is printed once, for a password
 * manager. The public keys go into `catalogKeys.ts`, to be committed. Refuses to run when either
 * already exists.
 */
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CATALOG_PUBLIC_KEYS } from '../../src/main/services/inference/confidential/catalogKeys';
import { KEYCHAIN_SERVICE, main, requireTerminal } from './terminal';

const KEYS_FILE = join(import.meta.dirname, '../../src/main/services/inference/confidential/catalogKeys.ts');
const EMPTY = 'export const CATALOG_PUBLIC_KEYS: readonly string[] = [];';

/** Whether the keychain has the item. Reads its attributes only, so macOS doesn't ask. */
function stored(): boolean {
  return spawnSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE], { stdio: 'ignore' }).status === 0;
}

function pair(): { privateLine: string; publicPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    privateLine: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

await main(async () => {
  requireTerminal();
  if (process.platform !== 'darwin') throw new Error('This keeps the active key in the macOS keychain. Run it on a Mac.');
  const source = readFileSync(KEYS_FILE, 'utf8');
  if (CATALOG_PUBLIC_KEYS.length > 0 || !source.includes(EMPTY)) throw new Error('catalogKeys.ts already pins keys. Nothing was changed.');
  if (stored()) throw new Error(`The keychain already has ${KEYCHAIN_SERVICE}. Nothing was changed.`);

  const [active, spare] = [pair(), pair()];
  // On stdin, so the key never shows in the process list. `-T ""` trusts no app to read it.
  spawnSync('/usr/bin/security', ['-i'], {
    input: `add-generic-password -a boundary -s ${KEYCHAIN_SERVICE} -T "" -w ${active.privateLine}\n`,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (!stored()) throw new Error('The keychain didn’t take the active key. Nothing was changed.');
  const pems = [active, spare].map(({ publicPem }) => `  \`${publicPem.trim()}\`,\n`).join('');
  writeFileSync(KEYS_FILE, source.replace(EMPTY, `export const CATALOG_PUBLIC_KEYS: readonly string[] = [\n${pems}];`));

  console.log(`The active key is in the login keychain as ${KEYCHAIN_SERVICE}.`);
  console.log('Spare key. Save it in your password manager now; it isn’t kept anywhere else:');
  console.log(`\n${spare.privateLine}\n`);
  console.log('Then clear the terminal and commit src/main/services/inference/confidential/catalogKeys.ts.');
});
