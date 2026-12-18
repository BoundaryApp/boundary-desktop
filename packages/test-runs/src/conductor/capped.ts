type Timer = ReturnType<typeof setTimeout>;

export interface CapClock {
  setTimeout(fn: () => void, ms: number): Timer;
  clearTimeout(handle: Timer): void;
}

/** Resolves when `work` settles or after `capMs`, whichever is first. Never rejects. */
export function capped(work: Promise<unknown> | undefined, capMs: number, clock: CapClock): Promise<void> {
  if (!work) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = clock.setTimeout(resolve, capMs);
    void work
      .catch((): void => undefined)
      .finally(() => {
        clock.clearTimeout(timer);
        resolve();
      });
  });
}
