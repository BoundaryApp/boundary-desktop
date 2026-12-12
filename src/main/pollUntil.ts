export interface PollUntilOptions {
  /** True once the wait is over. A check that throws counts as a miss. */
  check: () => Promise<boolean>;
  timeoutMs: number;
  intervalMs: number;
  /** Runs after each miss that leaves time for another check, with the time since polling began. */
  onMiss?: (elapsedMs: number) => void;
}

/**
 * Checks right away, then every `intervalMs` until `check` passes or `timeoutMs` runs out.
 * The last sleep is cut short at the deadline, where it checks once more. Returns whether a
 * check passed; the caller decides what a timeout means.
 */
export async function pollUntil({ check, timeoutMs, intervalMs, onMiss }: PollUntilOptions): Promise<boolean> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  for (;;) {
    if (await check().catch(() => false)) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    onMiss?.(Date.now() - started);
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, left)));
  }
}
