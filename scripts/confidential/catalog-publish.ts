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
import { join } from 'node:path';
import { CATALOG_PUBLIC_KEYS } from '../../src/main/services/inference/confidential/catalogKeys';
import { downloadPublished } from './publishedCatalog';
import { publishCatalog, publishOptions } from './publishCatalog';
import { releaseDeps } from './releaseAsset';
import { CATALOG_KEYCHAIN_SERVICE, main, requireTerminal } from './terminal';

await main(async () => {
  const options = publishOptions(process.argv.slice(2));
  if (options.out === null) requireTerminal();
  await publishCatalog(join(import.meta.dirname, '../..'), options, CATALOG_PUBLIC_KEYS, {
    ...releaseDeps(CATALOG_KEYCHAIN_SERVICE),
    download: downloadPublished,
  });
});
