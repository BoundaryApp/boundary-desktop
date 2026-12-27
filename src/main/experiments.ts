import { persistDebugLog, serializeError } from './persistDebugLog';

/**
 * Private experiments (one folder each under ../experiments, absent from the public repository)
 * join main-process startup here.
 */
export interface MainExperiment {
  /** Registers IPC handlers and hooks. Runs once, before app ready, after the app's own handlers. */
  register?(): void;
  /** Runs after app ready and before the main window opens. A rejection stops startup. */
  startBeforeWindow?(): Promise<void>;
  /** Runs once on quit, before Circles and the assistant stack stop. A rejection is logged and quit goes on. */
  stop?(): Promise<void>;
  /**
   * Text for the quit dialog when the experiment has work that outlives the app or would be lost,
   * or null when quitting is harmless. Called synchronously on each quit attempt.
   */
  quitWarning?(): string | null;
}

const modules = import.meta.glob<{ default: MainExperiment }>('../experiments/*/main.ts', {
  eager: true,
});

export interface NamedExperiment {
  /** The experiment's folder name. */
  id: string;
  experiment: MainExperiment;
}

const named: NamedExperiment[] = Object.entries(modules).map(([path, module]) => ({
  id: path.split('/').at(-2) ?? path,
  experiment: module.default,
}));
const experiments: MainExperiment[] = named.map((entry) => entry.experiment);

export function registerExperiments(): void {
  for (const experiment of experiments) {
    experiment.register?.();
  }
}

export async function startExperimentsBeforeWindow(): Promise<void> {
  for (const experiment of experiments) {
    await experiment.startBeforeWindow?.();
  }
}

/** Runs every experiment's `stop`, all at once, and logs each one that rejects. Never rejects. */
export async function stopExperiments(): Promise<void> {
  await stopEach(named);
}

/** `stopExperiments` over a given list, so tests can pass their own experiments. */
export async function stopEach(list: readonly NamedExperiment[]): Promise<void> {
  const results = await Promise.allSettled(list.map(async ({ experiment }) => experiment.stop?.()));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      persistDebugLog('startup', 'experiment stop failed', {
        experiment: list[index].id,
        ...serializeError(result.reason),
      });
    }
  });
}

/**
 * The quit warnings of every experiment that has one. An experiment whose `quitWarning` throws is
 * logged and skipped, so it can't stop the quit or hide the other warnings.
 */
export function experimentQuitWarnings(): string[] {
  const warnings: string[] = [];
  for (const experiment of experiments) {
    try {
      const warning = experiment.quitWarning?.();
      if (warning) warnings.push(warning);
    } catch (error) {
      persistDebugLog('startup', 'experiment quitWarning failed', serializeError(error));
    }
  }
  return warnings;
}
