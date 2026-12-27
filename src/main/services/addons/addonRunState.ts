import type { AddonStepId } from '../../../shared/types/addons';

// Errors an add-on run's steps throw, and the log lines a failure carries. The add-on runs host
// (addonRuns.ts) turns them into the failure the progress view shows.

export class StepFailed extends Error {
  constructor(
    readonly step: AddonStepId,
    message: string,
    readonly logTail: string[]
  ) {
    super(message);
  }
}

/**
 * A cancel whose rollback failed. Thrown after a stop, it still ends the step as a failure, so the
 * person sees what is left to undo.
 */
export class CancelFailed extends StepFailed {}

const LOG_TAIL_LINES = 20;

/** A compose rejection's output as lines, falling back to the error message. */
export function errorLines(error: unknown): string[] {
  const e = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const text = [e?.stderr, e?.stdout].filter((v) => typeof v === 'string' && v).join('\n');
  const lines = (text || String(e?.message ?? error)).split(/\r?\n/).filter((l) => l.trim());
  return lines.slice(-LOG_TAIL_LINES);
}

/** Only the stderr lines of a compose rejection, or `fallback` when it has none. */
export function stderrLines(error: unknown, fallback: string): string[] {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const lines = typeof stderr === 'string' ? stderr.split(/\r?\n/).filter((l) => l.trim()) : [];
  return lines.length ? lines.slice(-LOG_TAIL_LINES) : [fallback];
}

/** Thrown inside a run once the user has cancelled it. */
export class Cancelled extends Error {
  constructor() {
    super('Cancelled.');
  }
}
