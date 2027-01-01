import type { ChannelAddonEntry } from './channelFile';
import type { ChannelService } from './channelService';

let service: Pick<ChannelService, 'addons'> | null = null;

/** Names the service whose file the app reads. Called once, when the update handlers are registered. */
export function setChannelService(next: Pick<ChannelService, 'addons'>): void {
  service = next;
}

/** The add-on versions on the chosen channel now. An entry can expire, so read it each time. */
export function channelAddons(): ChannelAddonEntry[] {
  return service?.addons() ?? [];
}
