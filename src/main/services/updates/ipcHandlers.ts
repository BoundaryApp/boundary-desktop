import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, autoUpdater as squirrel, dialog, net } from 'electron';
import Store from 'electron-store';
import { autoUpdater } from 'electron-updater';
import type { UpdateSnapshot } from '../../../shared/types/updates';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../shared/assistantStackConstants';
import { handle } from '../../ipc';
import { persistDebugLog, serializeError } from '../../persistDebugLog';
import { broadcast } from '../windows';
import { setChannelService } from '../channel/currentChannel';
import { createChannelService, type ChannelSerials, type ChannelService } from '../channel/channelService';
import { runningWork } from '../runningWork';
import { isCallLive } from '../../callQuit';
import { removeLegacyUpdateFiles } from './legacyUpdateFiles';
import { readShipItStatus } from './shipItStatus';
import { storedFeedKey } from './feedKey';
import { UpdateService, type AppUpdater, type UpdateStoreShape } from './UpdateService';
import { WindowsUpdater } from './windowsUpdater';
import { APP_ID, APP_NAME } from '../../../shared/buildIdentity';

declare const __BOUNDARY_UPDATE_FEED_URL__: string | undefined;
declare const __BOUNDARY_UPDATE_KEY_REQUIRED__: boolean | undefined;
declare const __BOUNDARY_CHANNEL_BASE_URL__: string | undefined;

interface UpdatesFileShape extends UpdateStoreShape {
  moveToApplicationsOffered?: boolean;
  channelSerials?: ChannelSerials;
}

let service: UpdateService | null = null;
let channelService: ChannelService | null = null;
let settings: Store<UpdatesFileShape> | null = null;

/** The platforms with an update path: Squirrel.Mac through electron-updater, and Squirrel.Windows. */
function updatePlatform(): 'darwin' | 'win32' | null {
  return process.platform === 'darwin' || process.platform === 'win32' ? process.platform : null;
}

function buildFeedBase(): string {
  if (!app.isPackaged || !updatePlatform()) return '';
  return typeof __BOUNDARY_UPDATE_FEED_URL__ === 'string' ? __BOUNDARY_UPDATE_FEED_URL__ : '';
}

/**
 * electron-updater reads its cache folder's name from a file electron-builder would ship, even
 * with a feed set here. Writing it keeps packaging unchanged and gives each instance its own.
 */
function configureUpdater(feedBase: string): void {
  autoUpdater.logger = null;
  autoUpdater.autoDownload = false;
  autoUpdater.disableDifferentialDownload = true;
  if (!feedBase) return;
  const configPath = join(app.getPath('userData'), 'app-update.yml');
  writeFileSync(configPath, `updaterCacheDirName: ${JSON.stringify(`${app.getName()}-updater`)}\n`);
  autoUpdater.updateConfigPath = configPath;
  autoUpdater.setFeedURL({ provider: 'generic', url: feedBase });
}

/** The update state now; null until the handlers are registered. */
export function currentUpdateSnapshot(): UpdateSnapshot | null {
  return service?.snapshot() ?? null;
}

/** Closes the updater's own "What's new" card, which release notes replace (ADR 0059). */
export function closeUpdatedCard(): void {
  service?.closeUpdated();
}

/** Hand over to Squirrel. If it refuses, quit normally: the stack has already stopped. */
export function quitAndInstallUpdate(): void {
  try {
    squirrel.quitAndInstall();
  } catch (error) {
    persistDebugLog('updates', 'quitAndInstall failed', serializeError(error));
    app.exit(0);
  }
}

export function registerUpdateHandlers(
  installAndRestart: () => void,
  onReadyChanged: () => void
): void {
  const store = new Store<UpdatesFileShape>({ name: 'updates' });
  let ready = false;
  settings = store;
  const feedBase = buildFeedBase();
  const platform = updatePlatform() ?? 'darwin';
  const feedKey =
    typeof __BOUNDARY_UPDATE_KEY_REQUIRED__ === 'boolean' && __BOUNDARY_UPDATE_KEY_REQUIRED__
      ? storedFeedKey(store)
      : undefined;
  let updater: AppUpdater;
  if (platform === 'win32') {
    updater = new WindowsUpdater({
      currentVersion: app.getVersion(),
      feedBase,
      readKey: async () => (await feedKey?.read()) ?? null,
      squirrel,
      fetch: (url, init) => net.fetch(url, init),
    });
  } else {
    configureUpdater(feedBase);
    updater = autoUpdater;
  }
  const updates = new UpdateService({
    currentVersion: app.getVersion(),
    stackVersion: SOVEREIGN_AGENT_STACK_VERSION,
    platform,
    arch: process.arch,
    feedBase,
    // Windows builds install through Setup.exe into Squirrel's own folder, so there is no
    // Applications move to offer.
    inApplications: () => platform === 'win32' || app.isInApplicationsFolder(),
    feedKey,
    updater,
    squirrel,
    store,
    runningWork,
    callLive: isCallLive,
    installAndRestart,
    onChange: (snapshot) => {
      broadcast('updates:state', snapshot);
      if ((snapshot.phase === 'ready') !== ready) {
        ready = snapshot.phase === 'ready';
        onReadyChanged();
      }
    },
    log: (message, details) => persistDebugLog('updates', message, details),
  });
  service = updates;
  // Separate from the app's own updates: an app that can't update itself still reads this file.
  const channelFile = createChannelService({
    isPackaged: app.isPackaged,
    baseUrl: typeof __BOUNDARY_CHANNEL_BASE_URL__ === 'string' ? __BOUNDARY_CHANNEL_BASE_URL__ : '',
    env: process.env,
    dir: join(app.getPath('userData'), 'update-channel'),
    settings: () => updates.snapshot(),
    serials: { get: () => store.get('channelSerials'), set: (serials) => store.set('channelSerials', serials) },
    fetchImpl: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
    log: (message, details) => persistDebugLog('updates', message, details),
  });
  channelService = channelFile;
  setChannelService(channelFile);
  channelFile.onChange(() => broadcast('addons:offers-changed'));

  handle('updates:get-state', () => updates.snapshot());
  handle('updates:check', () => {
    void channelFile.refresh();
    return updates.check({ manual: true });
  });
  handle('updates:download', () => updates.download());
  handle('updates:restart', (_event, options) => updates.restart(options));
  handle('updates:restart-when-finished', (_event, items) => updates.restartWhenFinished(items));
  handle('updates:cancel-waiting', () => updates.cancelWaiting());
  handle('updates:close-card', () => updates.closeCard());
  handle('updates:close-updated', () => updates.closeUpdated());
  handle('updates:skip-version', () => updates.skipVersion());
  handle('updates:set-channel', (_event, channel) => {
    // Stores the choice before it returns, so the refresh reads the new channel.
    const checked = updates.setChannel(channel);
    void channelFile.refresh();
    return checked;
  });
  handle('updates:set-checks-enabled', (_event, enabled) => {
    const snapshot = updates.setChecksEnabled(enabled);
    void channelFile.refresh();
    return snapshot;
  });
  handle('updates:set-feed-key', (_event, key) => updates.setFeedKey(key));
  handle('updates:move-to-applications', () => {
    app.moveToApplicationsFolder();
  });
}

/** Squirrel can't update an app run from the DMG or Downloads, so offer the move once. */
async function offerMoveToApplications(): Promise<void> {
  if (settings?.get('moveToApplicationsOffered')) return;
  settings?.set('moveToApplicationsOffered', true);
  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: `Move ${APP_NAME} to Applications?`,
    detail: `${APP_NAME} can update itself only from the Applications folder.`,
    buttons: ['Move to Applications', 'Not now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) app.moveToApplicationsFolder();
}

async function clearLegacyUpdateFiles(): Promise<void> {
  try {
    const removed = await removeLegacyUpdateFiles(tmpdir(), Date.now());
    if (removed > 0) persistDebugLog('updates', 'removed old update files', { removed });
  } catch (error) {
    persistDebugLog('updates', 'old update file cleanup failed', serializeError(error));
  }
}

function printLaunchdJob(label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('launchctl', ['print', `gui/${process.getuid?.() ?? ''}/${label}`], { timeout: 5_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout)
    );
  });
}

/** Records what Squirrel's installer did last, so a failing or looping install shows in the log. */
async function logShipItStatus(): Promise<void> {
  if (!app.isPackaged || process.platform !== 'darwin') return;
  try {
    const status = await readShipItStatus({
      bundleId: APP_ID,
      caches: join(homedir(), 'Library', 'Caches'),
      home: homedir(),
      printJob: printLaunchdJob,
    });
    if (status) persistDebugLog('updates', 'installer status', { ...status });
  } catch (error) {
    persistDebugLog('updates', 'installer status unreadable', serializeError(error));
  }
}

export async function startUpdates(): Promise<void> {
  if (!service) return;
  void clearLegacyUpdateFiles();
  void logShipItStatus();
  channelService?.start();
  if (service.snapshot().blocked === 'not-in-applications') {
    await offerMoveToApplications().catch((error: unknown) => {
      persistDebugLog('updates', 'move to Applications failed', serializeError(error));
    });
  }
  // On the launch right after install, Squirrel.Windows holds a lock and its update requests fail.
  service.start({ checkNow: !process.argv.includes('--squirrel-firstrun') });
}

/** The Boundary menu's update item. The renderer runs the running-work check for a restart. */
export function updateMenuItem(): { label: string; click: () => void } {
  if (service?.snapshot().phase === 'ready') {
    return { label: 'Restart to Update…', click: () => broadcast('updates:restart-requested') };
  }
  return {
    label: 'Check for Updates…',
    click: () => {
      void channelService?.refresh();
      void service?.check({ manual: true });
      broadcast('updates:open');
    },
  };
}
