/**
 * Whether the app is quitting, and what the quit dialog would warn about. quit.ts writes both.
 * It imports nothing, so host files can export it to experiments without loading the experiment
 * registry, which imports the experiments themselves.
 */
let quitting = false;
let readWarnings: () => string[] = () => [];

export const isQuitting = (): boolean => quitting;

export function setQuitting(): void {
  quitting = true;
}

/** Text the quit dialog would show now, one entry for each experiment with a warning. */
export const quitWarnings = (): string[] => readWarnings();

export function setQuitWarnings(read: () => string[]): void {
  readWarnings = read;
}
