#!/usr/bin/env bun
/**
 * Makes the two key pairs that may sign the published confidential catalog (ADR 0047 decision 4).
 * Run once with `bun run catalog:keys`. The active private key goes to the login keychain with no
 * trusted apps, so macOS asks before every read. The spare is printed once, for a password
 * manager. The public keys go into `catalogKeys.ts`, to be committed. Refuses to run when either
 * already exists.
 */
import { join } from 'node:path';
import { makeKeychainKeys } from './makeKeys';
import { CATALOG_KEYCHAIN_SERVICE, main } from './terminal';

await main(async () =>
  makeKeychainKeys({
    keysFile: join(import.meta.dirname, '../../src/main/services/inference/confidential/catalogKeys.ts'),
    constant: 'CATALOG_PUBLIC_KEYS',
    service: CATALOG_KEYCHAIN_SERVICE,
  })
);
