/**
 * Whether the app is quitting, and what the quit dialog would warn about. quit.ts writes both.
 * It imports nothing, so host files can export it to experiments without loading the experiment
 * registry, which imports the experiments themselves.
 */
let quitting = false;
let tearingDown = false;
let readWarnings: () => string[] = () => [];

export const isQuitting = (): boolean => quitting;

export function setQuitting(): void {
  quitting = true;
}

/**
 * Whether the quit teardown has begun, on every path that runs it. An uncaught exception tears down
 * without `isQuitting`, which would let a quit asked for meanwhile exit before the stack stops.
 */
export const isTearingDown = (): boolean => tearingDown;

export function setTearingDown(): void {
  tearingDown = true;
}

/** Text the quit dialog would show now, one entry for each experiment with a warning. */
export const quitWarnings = (): string[] => readWarnings();

export function setQuitWarnings(read: () => string[]): void {
  readWarnings = read;
}
