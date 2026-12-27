/**
 * What every add-on run kind shares: the failure values steps return, the hooks a definition gets
 * from the host, and the wrappers that run a step body under them (addonRuns.ts,
 * addonRunKinds.ts).
 */
import type { StepScope } from 'durable-runs';
import type { AddonId, AddonStepId } from '../../../shared/types/addons';
import type { ProgressReport } from '../../../shared/types/runs';
import { errorText } from '../../../shared/utils/errorText';
import { outcomeText, type AddonScriptOutcome } from './addonScript';
import { Cancelled, CancelFailed, StepFailed } from './addonRunState';

/** A failure a step returns instead of throwing, so it is journaled whole. */
export type AddonRunFailure = { step: AddonStepId | null; message: string; logTail: string[] };
export type AddonStepOutcome = { ok: true; detail?: string } | { failed: AddonRunFailure };

/** Moves the progress view inside the running journal step: `addon.sh` lines, as ADR 0085 §8 has them. */
export type AddonReport = (report: ProgressReport) => void;

/** The kinds a definition belongs to, for the hooks. */
export type AddonRunKind = string;

/** `failure`: why a run ended `failed` when no step result says so, as when the lock refused it. */
export type AddonRunOutput = { result: 'done' | 'failed' | 'no-runner'; failure?: AddonRunFailure };

export const DONE: AddonRunOutput = { result: 'done' };
/** A step returned the failure, so its result holds it. */
export const FAILED: AddonRunOutput = { result: 'failed' };
export const REPEAT = { onResume: 'repeat' } as const;

/** What a definition needs from the host it runs in. The crash matrix runs them with none. */
export interface DefinitionHooks {
  /** True when `install` or `remove` holds the add-on lock for this add-on and kind. */
  holds(addon: AddonId, kind: AddonRunKind): boolean;
  /** Called as each execution starts, so events can find the add-on. */
  began(runId: string, addon: AddonId): void;
  /** The run took the add-on lock, or was refused it: from here its progress view shows. */
  entered(runId: string): void;
  report(runId: string, scope: StepScope, report: ProgressReport): void;
  suspended(): boolean;
  log(message: string, data: Record<string, unknown>): void;
  /**
   * Runs resumed runs one at a time. The add-on lock refuses rather than queues, so two runs a
   * ready stack nudges together would otherwise refuse each other.
   */
  oneAtATime<T>(work: () => Promise<T>): Promise<T>;
}

export const noHooks: DefinitionHooks = {
  oneAtATime: (work) => work(),
  holds: () => false,
  began: () => undefined,
  entered: () => undefined,
  report: (_runId, scope, report) => scope.report(report),
  suspended: () => false,
  log: () => undefined,
};

const never = new Promise<never>(() => undefined);

function failureOf(error: unknown): AddonRunFailure {
  if (error instanceof StepFailed) return { step: error.step, message: error.message, logTail: error.logTail };
  return { step: null, message: errorText(error), logTail: [] };
}

/**
 * Runs a step body. A cancel (or any throw once the step's signal aborted) goes through, so the
 * engine records the run as stopped; any other throw becomes a failure value, and so does a
 * CancelFailed, a stop whose rollback failed. Once quit has suspended the host, the step never
 * settles, so nothing more is journaled and the run resumes on the next launch.
 */
export async function guarded<T>(
  hooks: DefinitionHooks,
  signal: AbortSignal,
  work: () => Promise<T>
): Promise<T | { failed: AddonRunFailure }> {
  if (hooks.suspended()) return never;
  let outcome: T | { failed: AddonRunFailure };
  try {
    outcome = await work();
  } catch (error) {
    if (hooks.suspended()) return never;
    if (!(error instanceof CancelFailed) && (error instanceof Cancelled || signal.aborted)) throw error;
    outcome = { failed: failureOf(error) };
  }
  if (hooks.suspended()) return never;
  return outcome;
}

export function outcomeOf(hooks: DefinitionHooks, signal: AbortSignal, work: () => Promise<string | void>): Promise<AddonStepOutcome> {
  return guarded(hooks, signal, async (): Promise<AddonStepOutcome> => {
    const detail = await work();
    return detail ? { ok: true, detail } : { ok: true };
  });
}

/**
 * Runs `work` under the add-on lock: directly when `install` or `remove` holds it for this run,
 * else (a resumed run) one at a time through the runner's `exclusive`. `begin` shows the progress
 * view once the lock is taken, so a refused run doesn't take it over until it fails. A refusal
 * before entering fails the run with its message, as a click refused by the lock does.
 */
export async function underLock(
  runner: { exclusive<T>(work: () => Promise<T>): Promise<T> },
  hooks: DefinitionHooks,
  held: boolean,
  begin: () => void,
  work: () => Promise<AddonRunOutput>
): Promise<AddonRunOutput> {
  if (held) {
    begin();
    return work();
  }
  return hooks.oneAtATime(async () => {
    let entered = false;
    try {
      return await runner.exclusive(() => {
        entered = true;
        begin();
        return work();
      });
    } catch (error) {
      if (entered) throw error;
      begin();
      return { result: 'failed', failure: failureOf(error) };
    }
  });
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** A step result's failure value, which every Get and Remove step returns instead of throwing. */
export function failureIn(value: unknown): AddonRunFailure | null {
  return isRecord(value) && isRecord(value.failed) ? (value.failed as AddonRunFailure) : null;
}

/** A run output's failure, set when the lock refused a resumed run. */
export function runFailureIn(output: unknown): AddonRunFailure | null {
  return isRecord(output) && isRecord(output.failure) ? (output.failure as AddonRunFailure) : null;
}

/**
 * Throws a script outcome as a failed step: the error's own step (through `stepOf`) when
 * `hasStep` says the progress view has it, else `fallback`. Throws Cancelled when `signal` aborted.
 */
export function throwOutcome(
  outcome: AddonScriptOutcome,
  fallback: AddonStepId,
  stepOf: Readonly<Record<string, AddonStepId | undefined>>,
  hasStep: (step: AddonStepId) => boolean,
  signal?: AbortSignal
): void {
  if (signal?.aborted) throw new Cancelled();
  if (outcome.kind === 'done') return;
  const named = outcome.kind === 'error' && outcome.step ? stepOf[outcome.step] : undefined;
  const step = named && hasStep(named) ? named : fallback;
  throw new StepFailed(step, outcomeText(outcome), outcome.logTail);
}
