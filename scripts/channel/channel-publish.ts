#!/usr/bin/env bun
/**
 * Signs one channel's add-on versions and publishes them to every app on that channel
 * (docs/updates-plan.md decisions 1 and 12). It shows what changes and asks first; macOS then asks
 * before the key is read.
 *
 *   bun run channel:publish <stable|beta> --drafts <folder> [--first] [--spare]
 *   bun run channel:publish <stable|beta> --renew [--spare]
 *
 * The folder holds `stable.json` and `beta.json`: `{ "channel", "addons" }`, with entries as
 * `addon:certify` prints them. `--renew` signs the published entries again with new dates.
 * `--first` allows a channel with nothing published. `--spare` asks for the spare key instead of
 * reading the active one. `--out <folder> --key-file <file>` writes to a folder with a test key and
 * uploads nothing; the draft doesn't have to be committed then.
 */
import { CHANNEL_PUBLIC_KEYS } from '../../src/main/services/channel/channelKeys';
import { SOVEREIGN_AGENT_STACK_REF } from '../../src/shared/assistantStackConstants';
import { download } from '../confidential/publishedCatalog';
import { releaseDeps } from '../confidential/releaseAsset';
import { main, requireTerminal } from '../confidential/terminal';
import { channelUrl, resolveIndex } from './channelPublishing';
import { CHANNEL_KEYCHAIN_SERVICE } from './keychainService';
import { publishChannel, publishOptions } from './publishChannel';
import { stackImage } from './stackImage';

await main(async () => {
  const options = publishOptions(process.argv.slice(2));
  if (options.out === null) requireTerminal();
  await publishChannel(process.cwd(), options, CHANNEL_PUBLIC_KEYS, {
    ...releaseDeps(CHANNEL_KEYCHAIN_SERVICE),
    download: (channel) => download(channelUrl(channel)),
    resolveIndex,
    stackRepository: async (id) => (await stackImage(id, SOVEREIGN_AGENT_STACK_REF)).repository,
  });
});
