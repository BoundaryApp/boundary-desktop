import { app } from 'electron';
import { createRequire } from 'node:module';
import os from 'node:os';
import { INSTANCE_NAME, SENTRY_DSN } from '../../shared/buildIdentity';
import { persistDebugLog } from '../persistDebugLog';
import { relaunchApp, restartRefusal } from '../restartToApply';
import { broadcast } from '../services/windows';
import { registerCrashReportsHandlers } from './ipc';
import { createCrashReportsSetting, type CrashReportsSetting, type CrashReportsStore } from './setting';
import { crashReportsActive, startCrashReports, type StartCrashReportsDeps } from './start';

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
    load: () => createRequire(import.meta.url)('@sentry/electron/main') as ReturnType<StartCrashReportsDeps['load']>,
    app,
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
    restartRefusal,
    relaunch: relaunchApp,
    changed: () => broadcast('crash-reports:changed'),
  });
}
