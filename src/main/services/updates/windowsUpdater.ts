import type { OutgoingHttpHeaders } from 'node:http';
import { EventEmitter } from 'node:events';
import type { CancellationToken } from 'electron-updater';
import type { AppUpdater } from './UpdateService';
import { compareVersions, type ChannelInfo } from './updateFeed';

/**
 * The part of Electron's `autoUpdater` this uses on Windows, where it drives Squirrel.Windows.
 * `checkForUpdates()` reads `<feed>/RELEASES` and, when it lists a newer package, downloads it at
 * once and emits `update-downloaded`. It emits no progress and names no version before then.
 */
export interface SquirrelWindows {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  on(event: 'update-downloaded' | 'update-not-available', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface WindowsUpdaterDeps {
  currentVersion: string;
  /** The same base the macOS updater reads, e.g. `https://updates.example.com/feed`. */
  feedBase: string;
  /** The personal key, which goes in Squirrel's feed path because Squirrel can't send headers. */
  readKey: () => Promise<string | null>;
  squirrel: SquirrelWindows;
  fetch: (url: string, init: { headers: Record<string, string> }) => Promise<Response>;
}

/** The JSON feed `scripts/write-update-feed.mjs` writes. Only the fields read here. */
interface JsonFeed {
  releases?: {
    updateTo?: { version?: unknown; notes?: unknown; size?: unknown; stackVersion?: unknown };
  }[];
}

function feedError(message: string, code: string, statusCode?: number): Error {
  return Object.assign(new Error(message), { code, statusCode });
}

/**
 * Stands in for electron-updater on Windows, where electron-updater would need an NSIS install.
 * The version check reads `<channel>.json` from the feed, so Boundary can offer an update and show
 * its summary before anything downloads. **Download** hands over to Squirrel.Windows. Squirrel's
 * verdict reaches UpdateService through its own listeners on the same Electron `autoUpdater`.
 */
export class WindowsUpdater extends EventEmitter implements AppUpdater {
  /** Set by UpdateService before each check, e.g. `beta-win32-x64`. */
  channel: string | null = null;
  /** Unused: a newer version is the only offer. */
  allowDowngrade = false;
  requestHeaders: OutgoingHttpHeaders | null = null;
  /** Squirrel's Update.exe is running; a second check would start another one. */
  private squirrelBusy = false;

  constructor(private readonly deps: WindowsUpdaterDeps) {
    super();
    const idle = () => {
      this.squirrelBusy = false;
    };
    deps.squirrel.on('update-downloaded', idle);
    deps.squirrel.on('update-not-available', idle);
    deps.squirrel.on('error', (error) => {
      idle();
      this.emit('error', error);
    });
  }

  private base(): string {
    return this.deps.feedBase.replace(/\/+$/, '');
  }

  async checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: ChannelInfo } | null> {
    if (!this.channel) throw feedError('No channel set', 'ERR_NO_CHANNEL');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.requestHeaders ?? {})) {
      if (typeof value === 'string') headers[name] = value;
    }
    const response = await this.deps.fetch(`${this.base()}/${this.channel}.json`, { headers });
    if (!response.ok) {
      throw feedError(`Feed answered ${response.status}`, `ERR_FEED_HTTP_${response.status}`, response.status);
    }
    const feed = (await response.json()) as JsonFeed;
    const updateTo = feed.releases?.[0]?.updateTo;
    if (typeof updateTo?.version !== 'string') throw feedError('Feed names no version', 'ERR_FEED_INVALID');
    const { version, notes, size, stackVersion } = updateTo;
    return {
      isUpdateAvailable: (compareVersions(version, this.deps.currentVersion) ?? 0) > 0,
      updateInfo: {
        version,
        releaseNotes: notes,
        files: [{ size: typeof size === 'number' ? size : undefined }],
        stackVersion,
      },
    };
  }

  /**
   * Starts Squirrel and returns. Squirrel can't be cancelled, so a cancelled or retried download
   * leaves it running, and its result still counts.
   */
  async downloadUpdate(_cancellationToken: CancellationToken): Promise<unknown> {
    if (this.squirrelBusy) return [];
    const key = await this.deps.readKey();
    const url = `${this.base()}/win32-x64${key ? `/${encodeURIComponent(key)}` : ''}`;
    this.squirrelBusy = true;
    try {
      this.deps.squirrel.setFeedURL({ url });
      this.deps.squirrel.checkForUpdates();
    } catch (error) {
      this.squirrelBusy = false;
      throw error;
    }
    return [];
  }
}
