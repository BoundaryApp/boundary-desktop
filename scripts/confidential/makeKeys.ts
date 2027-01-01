/** Makes the two key pairs that may sign one kind of published file. Each kind has its own. */
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { requireTerminal } from './terminal';

interface KeyTarget {
  /** The source file that pins the public keys, in a constant that is an empty list until then. */
  keysFile: string;
  constant: string;
  /** The active key's item in the login keychain. */
  service: string;
}

export interface KeyDeps {
  /** Whether the keychain has the item. */
  stored(): boolean;
  store(privateLine: string): void;
  print(line: string): void;
}

function pair(): { privateLine: string; publicPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    privateLine: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/**
 * Puts the active private key in the keychain, prints the spare once and writes both public keys
 * into `keysFile`. Refuses when either already exists.
 */
export function makeKeys({ keysFile, constant, service }: KeyTarget, deps: KeyDeps): void {
  const name = basename(keysFile);
  const empty = `export const ${constant}: readonly string[] = [];`;
  const source = readFileSync(keysFile, 'utf8');
  if (!source.includes(empty)) throw new Error(`${name} already pins keys. Nothing was changed.`);
  if (deps.stored()) throw new Error(`The keychain already has ${service}. Nothing was changed.`);

  const [active, spare] = [pair(), pair()];
  deps.store(active.privateLine);
  if (!deps.stored()) throw new Error('The keychain didn’t take the active key. Nothing was changed.');
  const pems = [active, spare].map(({ publicPem }) => `  \`${publicPem.trim()}\`,\n`).join('');
  writeFileSync(keysFile, source.replace(empty, `export const ${constant}: readonly string[] = [\n${pems}];`));

  deps.print(`The active key is in the login keychain as ${service}.`);
  deps.print('Spare key. Save it in your password manager now; it isn’t kept anywhere else:');
  deps.print(`\n${spare.privateLine}\n`);
  deps.print(`Then clear the terminal and commit ${relative(process.cwd(), keysFile)}.`);
}

/** `makeKeys` with the macOS login keychain, run by a person at a terminal. */
export function makeKeychainKeys(target: KeyTarget): void {
  requireTerminal();
  if (process.platform !== 'darwin') throw new Error('This keeps the active key in the macOS keychain. Run it on a Mac.');
  makeKeys(target, {
    // Reads the item's attributes only, so macOS doesn't ask.
    stored: () => spawnSync('/usr/bin/security', ['find-generic-password', '-s', target.service], { stdio: 'ignore' }).status === 0,
    // On stdin, so the key never shows in the process list. `-T ""` trusts no app to read it.
    store: (privateLine) => {
      spawnSync('/usr/bin/security', ['-i'], {
        input: `add-generic-password -a boundary -s ${target.service} -T "" -w ${privateLine}\n`,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    },
    print: (line) => console.log(line),
  });
}
