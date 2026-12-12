import { handle, handleResult } from '../ipc';
import type { CrashReportsSetting } from './setting';

export interface CrashReportsOps {
  setting: CrashReportsSetting;
  /** The build has a Sentry DSN. */
  available: boolean;
  /** Sentry started this launch. */
  active: () => boolean;
  /** Why the app can't restart itself now, or null when it can. */
  restartRefusal: () => string | null;
  /** Quits and opens the app again. */
  relaunch: () => void;
  /** Tells the windows the stored switch changed. */
  changed: () => void;
}

export function registerCrashReportsHandlers(ops: CrashReportsOps): void {
  handle('crash-reports:get', () => ({
    available: ops.available,
    on: ops.setting.current(),
    fromEnv: ops.setting.fromEnv,
    active: ops.active(),
    restartNeeded: ops.setting.restartNeeded(),
  }));

  handleResult('crash-reports:set', (_event, on: unknown) => {
    if (typeof on !== 'boolean') return { success: false, error: 'The switch takes on or off.' };
    ops.setting.set(on);
    ops.changed();
    return { success: true };
  });

  handleResult('crash-reports:restart', () => {
    const refusal = ops.restartRefusal();
    if (refusal !== null) return { success: false, error: refusal };
    ops.relaunch();
    return { success: true };
  });
}
