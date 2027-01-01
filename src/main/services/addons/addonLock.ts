const BUSY_MESSAGE = 'An add-on install is already running.';

let busy = false;
const endListeners = new Set<() => void>();

/** Calls `cb` each time add-on work ends, whether or not it worked. Returns the unsubscribe. */
export function onExclusiveWorkEnded(cb: () => void): () => void {
  endListeners.add(cb);
  return () => void endListeners.delete(cb);
}

/**
 * Runs `work` unless other add-on work is running: an install, undo, restart, Start, Turn off,
 * removal, workspace or budget change, or pending apply. Rejects at once otherwise.
 */
export async function runExclusive<T>(work: () => Promise<T>): Promise<T> {
  if (busy) throw new Error(BUSY_MESSAGE);
  busy = true;
  try {
    return await work();
  } finally {
    busy = false;
    for (const cb of endListeners) cb();
  }
}

/** @internal Vitest only: frees the lock that a test's unsettled run left held. */
export function resetAddonLockForTests(): void {
  busy = false;
  endListeners.clear();
}
