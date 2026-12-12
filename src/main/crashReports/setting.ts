/** The part of Boundary's config store that holds the crash reports switch. */
export interface CrashReportsStore {
  get(key: 'crashReports'): unknown;
  set(key: 'crashReports', value: boolean): void;
}

export interface CrashReportsSetting {
  /** Whether reports were on when the app launched. Sentry starts only from this value. */
  readonly atLaunch: boolean;
  /** Whether reports are on now: the environment variable when set, else the stored switch. */
  current(): boolean;
  /** True when `BOUNDARY_CRASH_REPORTS` is set. */
  readonly fromEnv: boolean;
  set(on: boolean): void;
  restartNeeded(): boolean;
}

const CRASH_REPORTS_ENV = 'BOUNDARY_CRASH_REPORTS';

/**
 * The crash reports switch over `store`, off unless stored as true. `BOUNDARY_CRASH_REPORTS` set to
 * `1` turns it on and any other non-empty value turns it off, overriding the stored switch.
 */
export function createCrashReportsSetting(deps: {
  env: Record<string, string | undefined>;
  store: CrashReportsStore;
}): CrashReportsSetting {
  const envRaw = deps.env[CRASH_REPORTS_ENV]?.trim();
  const envValue = envRaw ? envRaw === '1' : null;
  let stored = deps.store.get('crashReports') === true;
  const current = (): boolean => envValue ?? stored;
  const atLaunch = current();

  return {
    atLaunch,
    current,
    fromEnv: envValue !== null,
    set(on) {
      stored = on;
      deps.store.set('crashReports', on);
    },
    restartNeeded: () => current() !== atLaunch,
  };
}
