/**
 * Twenty's and Actual's Get and Remove as durable runs (ADR 0085 §9), and every add-on's update
 * (`addon.update`): run kinds beside the script add-ons' `addon.install` and `addon.remove`,
 * sharing the host in addonRuns.ts. Each installer registers a runner whose methods are the journal steps' bodies; the definitions here
 * decide the journal steps, their resume rules and the progress view each one holds.
 *
 * Kinds, step keys and inputs are journal format: changing them needs a new definition `version`.
 */
import type { ReconcileAnswer, RunContext, RunDefinition, StepScope } from 'durable-runs';
import { type ActualAccess, type AddonStepId, type TwentyAccess, installStepIds, removalStepIds, UPDATE_STEP_IDS } from '../../../shared/types/addons';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { PlannedStep, RunProgressType, StepNote } from '../runs/runProgress';
import type { ImagesToRemove } from './addonRemoval';
import { UpdateFailed, type AddonUpdateInput, type AddonUpdateRunner } from './addonUpdate';
import {
  DONE,
  FAILED,
  REPEAT,
  failureIn,
  guarded,
  isRecord,
  kindDefinition,
  noHooks,
  outcomeOf,
  plannedSteps,
  runFailureIn,
  runRemoval,
  untilGetEnds,
  type AddonReport,
  type AddonRunFailure,
  type AddonRunInput,
  type AddonRunOutput,
  type DefinitionHooks,
  type RunnerLookup,
} from './addonRunSteps';
import { THIS_HOST } from '../../thisHost';

const TWENTY_INSTALL = 'addon.twenty.install';
const TWENTY_REMOVE = 'addon.twenty.remove';
const ACTUAL_INSTALL = 'addon.actual.install';
const ACTUAL_REMOVE = 'addon.actual.remove';
const UPDATE = 'addon.update';

/** Notes a step leaves on its view steps: a detail, the download's bytes, kept images. Journaled in its result. */
export type StepNotes = Partial<Record<AddonStepId, StepNote>>;
/** A Twenty or Actual step's journaled result. */
export type AddonStepResult = { ok: true; notes?: StepNotes } | { failed: AddonRunFailure };

export type TwentyGetInput = { access?: TwentyAccess; makeRoom?: boolean; failAt?: AddonStepId };
/**
 * `installed`: Twenty was installed when the removal was asked, so it turns it off and ends with a
 * restart. `skip`: steps an earlier removal of this launch finished, which Remove again passes over.
 */
export type TwentyRemoveInput = { installed: boolean; deleteImages: boolean; skip?: AddonStepId[]; failAt?: AddonStepId };
/** The removal's view steps (ending with `restart` when installed) and the images, read before anything stops. */
export type TwentyRemovalPlan = { steps: AddonStepId[]; images: ImagesToRemove };

/** What Twenty's installer gives the host. Bodies throw StepFailed to fail, Cancelled to stop. */
export interface TwentyRunner {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** The fit check, with Make room when asked. */
  check(input: TwentyGetInput, signal: AbortSignal, report: AddonReport): Promise<void>;
  /**
   * Data folders, secrets, `configure local: true`, `enable --reinit`, the access write and
   * `setInstalled(true)`. On a stop it turns Twenty off again before throwing Cancelled, or throws
   * CancelFailed when it can't. Returns the download's byte totals as notes.
   */
  enable(input: TwentyGetInput, signal: AbortSignal, report: AddonReport): Promise<StepNotes | void>;
  /** The Get ended, any way but a quit. */
  getEnded(): void;
  planRemoval(input: TwentyRemoveInput): Promise<TwentyRemovalPlan>;
  /** One removal step, never `restart`. Returns at once for a step in `input.skip`. */
  removalStep(id: AddonStepId, input: TwentyRemoveInput, plan: TwentyRemovalPlan, signal: AbortSignal, report: AddonReport): Promise<StepNotes | void>;
  refresh(): void;
}

/** A remote budget's connect, without its sign-in: `secretRef` names the secrets the runner holds in memory. */
export type ActualRemoteInput = { server: string; slug: string; syncId: string; access: ActualAccess; replace: boolean; secretRef: string };
export type ActualGetInput = { access: ActualAccess; remote?: ActualRemoteInput; makeRoom?: boolean };
/** `disconnect`: what the click saw, for the view until the plan is read. */
export type ActualRemoveInput = { deleteImages: boolean; disconnect?: boolean };
export type ActualRemovalPlan = { steps: AddonStepId[]; remote: boolean; images: ImagesToRemove };
/** Whether a `connect` cut off by a quit connected the budget. */
export type ConnectCheck = { happened: true; detail: string } | { happened: false } | { happened: 'unknown' };

/** What Actual's installer gives the host. Bodies throw StepFailed to fail, Cancelled to stop. */
export interface ActualRunner {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** The fit check, with Make room when asked. */
  check(input: ActualGetInput, signal: AbortSignal, report: AddonReport): Promise<void>;
  enable(input: ActualGetInput, signal: AbortSignal, report: AddonReport): Promise<StepNotes | void>;
  connect(input: ActualGetInput, signal: AbortSignal, report: AddonReport): Promise<StepNotes | void>;
  /** The connect reconcile, from the add-on's store. A throw counts as `unknown`. */
  connected(input: ActualGetInput): Promise<ConnectCheck>;
  /** The server is on, or the Get ended before that, any way but a quit. */
  getEnded(): void;
  planRemoval(input: ActualRemoveInput): Promise<ActualRemovalPlan>;
  removalStep(id: AddonStepId, input: ActualRemoveInput, plan: ActualRemovalPlan, signal: AbortSignal, report: AddonReport): Promise<StepNotes | void>;
  refresh(): void;
}

function noted(hooks: DefinitionHooks, signal: AbortSignal, work: () => Promise<StepNotes | void>): Promise<AddonStepResult> {
  return guarded(hooks, signal, async (): Promise<AddonStepResult> => {
    const notes = await work();
    return notes && Object.keys(notes).length ? { ok: true, notes } : { ok: true };
  });
}

/** `runRemoval` for a runner whose steps return notes and take the run's input. */
function notedRemoval<I, P extends { steps: AddonStepId[] }>(
  ctx: RunContext,
  runner: {
    planRemoval(input: I): Promise<P>;
    removalStep(id: AddonStepId, input: I, plan: P, signal: AbortSignal, report: AddonReport): Promise<StepNotes | void>;
  },
  input: I,
  hooks: DefinitionHooks,
  report: (scope: StepScope) => AddonReport,
  runs?: (id: AddonStepId) => boolean
): Promise<AddonRunOutput> {
  return runRemoval(
    ctx,
    hooks,
    () => runner.planRemoval(input),
    (id, plan, s) => noted(hooks, s.signal, () => runner.removalStep(id, input, plan, s.signal, report(s))),
    runs
  );
}

/** The steps Twenty's and Actual's Gets share: the fit check, then `enable`, with any room made held until they end. */
function checkAndEnable<I>(
  ctx: RunContext,
  runner: {
    check(input: I, signal: AbortSignal, report: AddonReport): Promise<void>;
    enable(input: I, signal: AbortSignal, report: AddonReport): Promise<StepNotes | void>;
    getEnded(): void;
  },
  input: I,
  hooks: DefinitionHooks,
  report: (scope: StepScope) => AddonReport
): Promise<AddonRunOutput> {
  return untilGetEnds(hooks, runner, async () => {
    const check = await ctx.step('check', REPEAT, (s) => noted(hooks, s.signal, () => runner.check(input, s.signal, report(s))));
    if ('failed' in check) return FAILED;
    const enable = await ctx.step('enable', REPEAT, (s) => noted(hooks, s.signal, () => runner.enable(input, s.signal, report(s))));
    return 'failed' in enable ? FAILED : DONE;
  });
}

/** Twenty's Get: wait for the stack, the fit check, then `enable`. The restart is the person's click, outside the run. */
export function twentyInstallDefinition(
  lookup: RunnerLookup<TwentyRunner>,
  hooks: DefinitionHooks = noHooks
): RunDefinition<AddonRunInput<TwentyGetInput>, AddonRunOutput> {
  return kindDefinition<TwentyRunner, TwentyGetInput>(TWENTY_INSTALL, lookup, hooks, async (ctx, runner, input, report) => {
    await ctx.need('stack');
    return checkAndEnable(ctx, runner, input, hooks, report);
  });
}

/** Twenty's Remove: the plan, then one journal step per planned view step but the restart. */
export function twentyRemoveDefinition(
  lookup: RunnerLookup<TwentyRunner>,
  hooks: DefinitionHooks = noHooks
): RunDefinition<AddonRunInput<TwentyRemoveInput>, AddonRunOutput> {
  // The restart is the person's click, outside the run.
  return kindDefinition<TwentyRunner, TwentyRemoveInput>(TWENTY_REMOVE, lookup, hooks, (ctx, runner, input, report) =>
    notedRemoval(ctx, runner, input, hooks, report, (id) => id !== 'restart')
  );
}

/** Asks the runner whether a cut-off `connect` happened; a throw can't tell. */
async function reconcileConnect(runner: ActualRunner, input: ActualGetInput): Promise<ReconcileAnswer<AddonStepResult>> {
  let check: ConnectCheck;
  try {
    check = await runner.connected(input);
  } catch {
    return { happened: 'unknown' };
  }
  if (check.happened === true) return { happened: true, result: { ok: true, notes: { connect: { detail: check.detail } } } };
  return check;
}

/** Actual's Get: the fit check, `enable`, then `connect`, which registers a budget once and is reconciled on resume. */
export function actualInstallDefinition(
  lookup: RunnerLookup<ActualRunner>,
  hooks: DefinitionHooks = noHooks
): RunDefinition<AddonRunInput<ActualGetInput>, AddonRunOutput> {
  return kindDefinition<ActualRunner, ActualGetInput>(ACTUAL_INSTALL, lookup, hooks, async (ctx, runner, input, report) => {
    await ctx.need('stack');
    const enabled = await checkAndEnable(ctx, runner, input, hooks, report);
    if (enabled !== DONE) return enabled;
    const connect = await ctx.step('connect', { onResume: { reconcile: () => reconcileConnect(runner, input) } }, (s) =>
      noted(hooks, s.signal, () => runner.connect(input, s.signal, report(s)))
    );
    return 'failed' in connect ? FAILED : DONE;
  });
}

/** Actual's Remove: the plan, then one journal step per planned view step. */
export function actualRemoveDefinition(
  lookup: RunnerLookup<ActualRunner>,
  hooks: DefinitionHooks = noHooks
): RunDefinition<AddonRunInput<ActualRemoveInput>, AddonRunOutput> {
  return kindDefinition<ActualRunner, ActualRemoveInput>(ACTUAL_REMOVE, lookup, hooks, (ctx, runner, input, report) =>
    notedRemoval(ctx, runner, input, hooks, report)
  );
}

const notesIn = (_key: string, result: unknown): Record<string, StepNote> | undefined =>
  isRecord(result) && isRecord(result.notes) ? (result.notes as Record<string, StepNote>) : undefined;

const shared = {
  notes: notesIn,
  stepFailure: (_key: string, result: unknown) => failureIn(result),
  runFailure: runFailureIn,
};

/** Twenty's Get: `check`, then `enable`'s four view steps; `restart` is never journaled. */
export const twentyInstallProgress: RunProgressType = {
  kind: TWENTY_INSTALL,
  plan: () =>
    installStepIds('twenty').map(
      (id): PlannedStep => ({ id, journal: id === 'check' ? 'check' : id === 'restart' ? 'restart' : 'enable' })
    ),
  ...shared,
};

export const twentyRemoveProgress: RunProgressType = {
  kind: TWENTY_REMOVE,
  plan: (input, results) => {
    const { installed, deleteImages } = input as TwentyRemoveInput;
    return plannedSteps(results, removalStepIds('twenty', { installed, deleteImages }));
  },
  ...shared,
};

/** The failure card for a `connect` that a relaunch cut off and the store can't settle (choice 1a). */
function connectUnknownMessage(input: ActualGetInput): string {
  const budget = input.remote ? `budget-${input.remote.slug}` : `${THIS_HOST}’s budget`;
  return `${APP_NAME} closed while connecting ${budget} and can’t tell whether it finished.`;
}

export const actualInstallProgress: RunProgressType = {
  kind: ACTUAL_INSTALL,
  // A remote connect's sign-in comes from the Connect sheet; Try again on the add-on screen has none.
  retryable: (input) => !(input as ActualGetInput).remote,
  plan: (input) =>
    installStepIds('actual', { remote: Boolean((input as ActualGetInput).remote) }).map(
      (id): PlannedStep => ({ id, journal: id === 'check' || id === 'connect' ? id : 'enable' })
    ),
  waitingFailure: (input, waitingFor, key) =>
    waitingFor === 'answer' && key === 'connect'
      ? { step: 'connect', message: connectUnknownMessage(input as ActualGetInput), logTail: [] }
      : null,
  ...shared,
};

export const actualRemoveProgress: RunProgressType = {
  kind: ACTUAL_REMOVE,
  plan: (input, results) => {
    const { deleteImages, disconnect } = input as ActualRemoveInput;
    return plannedSteps(results, removalStepIds('actual', { deleteImages, disconnect: disconnect ?? false }));
  },
  ...shared,
};

/** An `update` step's journaled result. `restore`: the add-on has to go back to its earlier version. */
type UpdateStepResult = { ok: true } | { failed: AddonRunFailure; restore?: { unhealthy: boolean } };

/** Why an update run failed: the update's own failure, then the restore's. */
function bothFailures(update: AddonRunFailure, restore: AddonRunFailure): AddonRunFailure {
  return { step: 'restore', message: `${update.message} ${restore.message}`, logTail: [...update.logTail, ...restore.logTail] };
}

/**
 * An add-on's update: check, download, update, and restore when the update failed after it began
 * to change the add-on. A run resumed at `update` or later starts that step again.
 */
export function addonUpdateDefinition(
  lookup: RunnerLookup<AddonUpdateRunner>,
  hooks: DefinitionHooks = noHooks
): RunDefinition<AddonUpdateInput, AddonRunOutput> {
  return kindDefinition<AddonUpdateRunner, AddonUpdateInput>(UPDATE, lookup, hooks, async (ctx, runner, input, report) => {
    await ctx.need('stack');
    const check = await ctx.step('check', REPEAT, (s) => guarded(hooks, s.signal, () => runner.check(input, s.signal)));
    if ('failed' in check) return FAILED;
    const { previous } = check;
    const download = await ctx.step('download', REPEAT, (s) => outcomeOf(hooks, s.signal, () => runner.download(input, s.signal, report(s))));
    if ('failed' in download) return FAILED;
    const update = await ctx.step('update', REPEAT, (s) =>
      guarded(hooks, s.signal, async (): Promise<UpdateStepResult> => {
        try {
          await runner.apply(input, previous, s.signal, report(s));
          return { ok: true };
        } catch (error) {
          if (!(error instanceof UpdateFailed)) throw error;
          const { step, message, logTail, unhealthy } = error;
          return { failed: { step, message, logTail }, restore: { unhealthy } };
        }
      })
    );
    if (!('failed' in update)) return DONE;
    if (!('restore' in update) || !update.restore) return FAILED;
    const { failed, restore } = update;
    await ctx.step('restore', REPEAT, async (s) => {
      const outcome = await outcomeOf(hooks, s.signal, () => runner.restore(input, previous, restore.unhealthy, report(s)));
      return 'failed' in outcome ? { failed: bothFailures(failed, outcome.failed) } : outcome;
    });
    return FAILED;
  });
}

const restores = (result: unknown): boolean => isRecord(result) && isRecord(result.restore);

/** An update's view steps, each its own journal step; `restore` only once the update needs it. */
export const addonUpdateProgress: RunProgressType = {
  kind: UPDATE,
  plan: (_input, results) => {
    const steps: AddonStepId[] = [...UPDATE_STEP_IDS];
    if (restores(results.get('update'))) steps.push('restore');
    return steps.map((id) => ({ id, journal: id }));
  },
  facts: (input) => {
    const { version, from } = input as AddonUpdateInput;
    return { version, from };
  },
  stepFailure: (_key, result) => {
    const failure = failureIn(result);
    return failure && restores(result) ? { ...failure, continues: true } : failure;
  },
  runFailure: runFailureIn,
};
