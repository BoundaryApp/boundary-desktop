import { join } from 'node:path';
import type { UpdateChannel } from '../../../shared/types/updates';
import { errorName } from '../../../shared/utils/errorText';
import type { ChannelAddonEntry } from './channelFile';
import { CHANNEL_PUBLIC_KEYS } from './channelKeys';
import { ChannelStore, type ChannelLog } from './channelStore';

/**
 * Which signed channel file the app reads, and when it fetches it: at launch, every 24 hours, and
 * when the user checks or changes a setting. With checks off it fetches nothing.
 */

const FETCH_EVERY_MS = 24 * 60 * 60 * 1000;

/** The highest serial accepted per channel. Test files have their own, so they can't block the published ones. */
export type ChannelSerials = Partial<Record<UpdateChannel | `test-${UpdateChannel}`, number>>;

export interface ChannelService {
  /** The entries of the chosen channel's file. Empty without one, or once it has expired. */
  addons(): ChannelAddonEntry[];
  /** Fetches the chosen channel's file, unless checks are off. Never rejects. */
  refresh(): Promise<void>;
  /** Calls `cb` after a refresh that found `addons()` changed. Returns the unsubscribe. */
  onChange(cb: () => void): () => void;
  start(): void;
}

interface ChannelServiceOptions {
  isPackaged: boolean;
  /** The build's `BOUNDARY_CHANNEL_BASE_URL`; empty in forks. */
  baseUrl: string;
  env: NodeJS.ProcessEnv;
  /** Holds the last file accepted on each channel. */
  dir: string;
  settings: () => { channel: UpdateChannel; checksEnabled: boolean };
  serials: { get(): ChannelSerials | undefined; set(serials: ChannelSerials): void };
  fetchImpl: typeof fetch;
  log: ChannelLog;
}

/**
 * Where the files are and which keys may sign them, or null to fetch none. A packaged build reads
 * only the build's URL and the pinned keys. An unpackaged run fetches only test files, named by
 * `BOUNDARY_CHANNEL_BASE_URL` and `BOUNDARY_CHANNEL_PUBLIC_KEY` (SPKI PEM) together.
 */
function feedFor({ isPackaged, baseUrl, env }: ChannelServiceOptions): { base: string; publicKeys: readonly string[] } | null {
  const base = (isPackaged ? baseUrl : (env.BOUNDARY_CHANNEL_BASE_URL ?? '')).trim().replace(/\/+$/, '');
  const testKey = env.BOUNDARY_CHANNEL_PUBLIC_KEY?.trim();
  const publicKeys = isPackaged ? CHANNEL_PUBLIC_KEYS : testKey ? [testKey] : [];
  return base && publicKeys.length > 0 ? { base, publicKeys } : null;
}

export function createChannelService(opts: ChannelServiceOptions): ChannelService {
  const feed = feedFor(opts);
  const stores = new Map<UpdateChannel, ChannelStore>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let announced = '[]';

  const storeFor = (channel: UpdateChannel): ChannelStore | null => {
    if (!feed) return null;
    const existing = stores.get(channel);
    if (existing) return existing;
    // An unpackaged run shares the installed app's data folder.
    const serialKey = opts.isPackaged ? channel : (`test-${channel}` as const);
    const store = new ChannelStore({
      dir: opts.isPackaged ? opts.dir : join(opts.dir, 'test'),
      url: `${feed.base}/${channel}-channel.json`,
      channel,
      publicKeys: feed.publicKeys,
      serials: {
        get: () => {
          const serial = opts.serials.get()?.[serialKey];
          return Number.isSafeInteger(serial) ? (serial ?? 0) : 0;
        },
        set: (serial) => opts.serials.set({ ...opts.serials.get(), [serialKey]: serial }),
      },
      fetchImpl: opts.fetchImpl,
      log: opts.log,
    });
    stores.set(channel, store);
    return store;
  };

  const addons = (): ChannelAddonEntry[] => storeFor(opts.settings().channel)?.current()?.addons ?? [];

  const announce = (): void => {
    const entries = JSON.stringify(addons());
    if (entries === announced) return;
    announced = entries;
    listeners.forEach((listener) => listener());
  };

  const refresh = async (): Promise<void> => {
    try {
      const { channel, checksEnabled } = opts.settings();
      if (checksEnabled) await storeFor(channel)?.refresh();
      announce();
    } catch (error) {
      opts.log('update channel refresh failed', { errorName: errorName(error) });
    }
  };

  return {
    addons,
    refresh,
    onChange(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    start() {
      if (timer) return;
      timer = setInterval(() => void refresh(), FETCH_EVERY_MS);
      void refresh();
    },
  };
}
