#!/usr/bin/env bun
/**
 * Reads both published channel files as the app does, and prints each one's serial, add-on versions
 * and days to expiry. `bun run channel:check`. Exits 1 when a file has under 21 days left, or when
 * the app would refuse any part of it. A channel with nothing published is only reported.
 */
import { CHANNEL_PUBLIC_KEYS } from '../../src/main/services/channel/channelKeys';
import { download } from '../confidential/publishedCatalog';
import { main } from '../confidential/terminal';
import { channelReport, channelUrl } from './channelPublishing';

await main(async () => {
  if (CHANNEL_PUBLIC_KEYS.length === 0) {
    console.log('No channel keys are pinned, so this build doesn’t read the channel files.');
    return;
  }
  for (const channel of ['stable', 'beta'] as const) {
    const { ok, lines } = channelReport(channel, await download(channelUrl(channel)), CHANNEL_PUBLIC_KEYS, Date.now());
    for (const line of lines) console.log(line);
    if (!ok) process.exitCode = 1;
  }
});
