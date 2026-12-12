/** The crash reports switch as Settings shows it. */
export interface CrashReportsView {
  /** The build has a Sentry DSN, so reports can be sent at all. */
  available: boolean;
  /** Whether reports are on: the environment variable when set, else the stored switch. */
  on: boolean;
  /** True when `BOUNDARY_CRASH_REPORTS` is set, so the switch has no effect. */
  fromEnv: boolean;
  /** Sentry started this launch. */
  active: boolean;
  /** The switch differs from the value the app launched with. */
  restartNeeded: boolean;
}
