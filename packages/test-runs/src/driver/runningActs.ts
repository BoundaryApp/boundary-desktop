/**
 * One key's acts still running for a run. Acts for the same key share it until the last one
 * finishes, so an earlier act can't undo what a later one recorded.
 */
export interface RunningKey {
  /** How many acts for the key are still running. */
  running: number;
  /** Whether the key was recorded by a finished act before the first of these started. */
  had: boolean;
  /** Whether any of these acts succeeded. */
  landed: boolean;
  /** Set when the run's cleanup ran meanwhile and left the key for the acts to undo. */
  handedOver: boolean;
}

/**
 * Acts still running for each run, by key. A part records what an act changes before awaiting it,
 * so a cleanup that runs meanwhile must not undo it while the act is still running. `handOver`
 * marks every key still running for the run: the last act to finish for it undoes the result.
 */
export function runningActs() {
  const running = new Map<string, Map<string, RunningKey>>();
  return {
    /** Marks an act for `key` running; `had` says whether a finished act had recorded the key. */
    start(runId: string, key: string, had: boolean): RunningKey {
      let forRun = running.get(runId);
      if (!forRun) running.set(runId, (forRun = new Map()));
      let entry = forRun.get(key);
      if (!entry) forRun.set(key, (entry = { running: 0, had, landed: false, handedOver: false }));
      entry.running += 1;
      return entry;
    },
    /** Marks one act finished. True when it was the last act running for the key. */
    finish(runId: string, key: string, entry: RunningKey, landed: boolean): boolean {
      entry.running -= 1;
      if (landed) entry.landed = true;
      if (entry.running > 0) return false;
      const forRun = running.get(runId);
      if (forRun?.get(key) === entry) {
        forRun.delete(key);
        if (forRun.size === 0) running.delete(runId);
      }
      return true;
    },
    /** For an act that undid the key while acts for it are running: only a later success counts. */
    forget(runId: string, key: string): void {
      const entry = running.get(runId)?.get(key);
      if (entry) entry.had = entry.landed = false;
    },
    /** For cleanup: the keys still running, each now left to its acts to undo. */
    handOver(runId: string): Set<string> {
      const forRun = running.get(runId);
      running.delete(runId);
      for (const entry of forRun?.values() ?? []) entry.handedOver = true;
      return new Set(forRun?.keys() ?? []);
    },
  };
}

/** The clock a part waits with; tests pass fake timers. */
export interface DriverClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
}
