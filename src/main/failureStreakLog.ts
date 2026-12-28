import { persistDebugLog } from './persistDebugLog';

export interface FailureStreakLog {
  /** Write the line, unless `key` already failed since it last succeeded. */
  failed(key: string, message: string, data?: Record<string, unknown>): void;
  /** End the streak, so the next failure of `key` is written again. */
  succeeded(key: string): void;
  /** End every streak. */
  clear(): void;
}

/**
 * Failures on a path that runs again by itself (a poll, a reconnect, a list refresh), one debug
 * log line per outage. A line per attempt would push everything else out of the log, which keeps
 * only its last 1 MB.
 */
export function createFailureStreakLog(area: string): FailureStreakLog {
  const failing = new Set<string>();
  return {
    failed(key, message, data) {
      if (failing.has(key)) return;
      failing.add(key);
      persistDebugLog(area, message, data);
    },
    succeeded: (key) => void failing.delete(key),
    clear: () => failing.clear(),
  };
}
