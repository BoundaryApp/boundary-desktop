#!/usr/bin/env bun
/**
 * Makes the two key pairs that may sign the update channel files (docs/updates-plan.md decision 1).
 * Run once with `bun run channel:keys`. The active private key goes to the login keychain with no
 * trusted apps, so macOS asks before every read. The spare is printed once, for a password
 * manager. The public keys go into `channelKeys.ts`, to be committed. They are never the
 * confidential catalog's: a leaked catalog key then can't offer add-on versions.
 */
import { join } from 'node:path';
import { makeKeychainKeys } from '../confidential/makeKeys';
import { main } from '../confidential/terminal';
import { CHANNEL_KEYCHAIN_SERVICE } from './keychainService';

await main(async () =>
  makeKeychainKeys({
    keysFile: join(import.meta.dirname, '../../src/main/services/channel/channelKeys.ts'),
    constant: 'CHANNEL_PUBLIC_KEYS',
    service: CHANNEL_KEYCHAIN_SERVICE,
  })
);
