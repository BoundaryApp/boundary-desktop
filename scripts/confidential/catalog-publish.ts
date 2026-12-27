#!/usr/bin/env bun
/**
 * Signs `resources/confidential/dev-catalog.json` and publishes it to every app (ADR 0047
 * decision 4). It shows what changes and asks first; macOS then asks before the key is read.
 *
 *   bun run catalog:publish [--withdraw <id>]... [--spare] [--first]
 *
 * `--withdraw` allows leaving out a provider that is published now. `--spare` asks for the spare
 * key instead of reading the active one. `--first` allows a missing or unreadable published file.
 * `--out <folder> --key-file <file>` writes to a folder with a test key and uploads nothing.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { CATALOG_PUBLIC_KEYS } from '../../src/main/services/inference/confidential/catalogKeys';
import { downloadPublished } from './publishedCatalog';
import { publishCatalog, publishOptions } from './publishCatalog';
import { KEYCHAIN_SERVICE, ask, main, requireTerminal } from './terminal';

function activeKey(): string {
  try {
    return execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('The signing key wasn’t read from the keychain. Nothing was published.');
  }
}

await main(async () => {
  const options = publishOptions(process.argv.slice(2));
  if (options.out === null) requireTerminal();
  await publishCatalog(join(import.meta.dirname, '../..'), options, CATALOG_PUBLIC_KEYS, {
    download: downloadPublished,
    upload: async (file) => {
      execFileSync('gh', ['release', 'upload', 'update-feed', file, '--repo', 'BoundaryApp/boundary-desktop', '--clobber'], { stdio: 'inherit' });
    },
    confirm: async (question) => ask(`${question} Type yes:`) === 'yes',
    readKey: async (spare) => (spare ? ask('Spare signing key (hidden):', true) : activeKey()),
    print: (line) => console.log(line),
    now: Date.now,
    wait: () => new Promise((resolve) => setTimeout(resolve, 10_000)),
  });
});
