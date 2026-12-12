import { app } from 'electron';
import { createRequire } from 'node:module';
import os from 'node:os';
import { INSTANCE_NAME, SENTRY_DSN } from '../../shared/buildIdentity';
import { isCallLive } from '../callQuit';
import { persistDebugLog } from '../persistDebugLog';
import { broadcast } from '../services/windows';
import { registerCrashReportsHandlers } from './ipc';
import { createCrashReportsSetting, type CrashReportsSetting, type CrashReportsStore } from './setting';
import { crashReportsActive, startCrashReports } from './start';

let setting: CrashReportsSetting | null = null;

/** Reads the switch and starts Sentry when it was on. Call once, early in boot, on the primary instance. */
export function initCrashReports(store: CrashReportsStore): void {
  setting = createCrashReportsSetting({ env: process.env, store });
  startCrashReports({
    dsn: SENTRY_DSN,
    setting,
    release: app.getVersion(),
    environment: INSTANCE_NAME,
    home: os.homedir(),
    // Synchronous, before ready; only reached when reports are on, so it loads nothing otherwise.
    load: () => createRequire(import.meta.url)('@sentry/electron/main') as { init(options: object): void },
    log: (message, detail) => persistDebugLog('crash-reports', message, { error: detail }),
  });
}

/** Settings' handlers for the switch. Skipped on an instance that never read it. */
export function registerCrashReports(): void {
  if (!setting) return;
  registerCrashReportsHandlers({
    setting,
    available: SENTRY_DSN !== '',
    active: crashReportsActive,
    // Same rules as the feature-flags tab: a relaunch armed before a quit the call dialog cancels
    // would fire on the next quit, and under `bun run dev` it would lose the dev server.
    restartRefusal: () =>
      !app.isPackaged
        ? 'Development build: quit and run bun run dev again.'
        : isCallLive()
          ? 'End the call first, then restart.'
          : null,
    relaunch: () => {
      app.relaunch();
      app.quit();
    },
    changed: () => broadcast('crash-reports:changed'),
  });
}
