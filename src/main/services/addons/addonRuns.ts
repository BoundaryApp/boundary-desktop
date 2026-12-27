/**
 * Get and Remove for every add-on as durable runs (ADR 0085): each progress-view step goes
 * through a journal under user data, so a run cut off by a quit or a crash picks up again on the
 * next launch. The progress view's snapshot comes from the progress bridge (`runs/runProgress.ts`):
 * the journal's steps, merged with each run kind's planned steps, and `addon.sh` lines reported
 * through `scope.report`.
 *
 * The script add-ons' kinds are here; Twenty's and Actual's are in addonRunKinds.ts. Run kinds
 * and step keys are journal format: changing them needs a new definition `version`.
 */
import { createRuns, type RunDefinition, type RunEvent, type Runs, type RunStore } from 'durable-runs';
import { type AddonId, type AddonInstallSnapshot, type AddonStep, type AddonStepId, cancelledSnapshot, canCancelAddonRun, installStepIds, removalStepIds } from '../../../shared/types/addons';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { ProgressStep, RunProgressView } from '../../../shared/types/runs';
import { persistDebugLog } from '../../persistDebugLog';
import { getAssistantStackLifecycle, onAssistantStackLifecycle } from '../assistant/stackLifecycle';
import { stackLocationScope } from '../assistant/stackLocationScope';
import { createRunProgress, type RunProgress, type RunProgressType } from '../runs/runProgress';
import { getRunJournal } from '../runs/runJournal';
import { createHostWork, createQuitSuspension, hostEngineOptions, logRunEvent, stackResource, watchStackScope } from '../runs/runHostKit';
import {
  ACTUAL_INSTALL,
  ACTUAL_REMOVE,
  TWENTY_INSTALL,
  TWENTY_REMOVE,
  actualInstallDefinition,
  actualInstallProgress,
  actualRemoveDefinition,
  actualRemoveProgress,
  twentyInstallDefinition,
  twentyInstallProgress,
  twentyRemoveDefinition,
  twentyRemoveProgress,
  type ActualGetInput,
  type ActualRemoveInput,
  type ActualRunner,
  type TwentyGetInput,
  type TwentyRemoveInput,
  type TwentyRunner,
} from './addonRunKinds';
import {
  DONE,
  FAILED,
  REPEAT,
  failureIn,
  guarded,
  isRecord,
  noHooks,
  outcomeOf,
  runFailureIn,
  underLock,
  type AddonReport,
  type AddonRunOutput,
  type DefinitionHooks,
} from './addonRunSteps';

export type { AddonReport } from './addonRunSteps';

export type AddonRemovalFacts = Record<string, string | number | boolean | string[]>;
export type AddonRemovalPlan = { steps: AddonStepId[]; facts: AddonRemovalFacts };

/** What one add-on gives the host. Bodies get the step's abort signal and its reporter. */
export interface AddonRunner {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** The fit check; throws StepFailed('check') or Cancelled. */
  fit(signal: AbortSignal): Promise<void>;
  /** Get's work after the fit. */
  start(signal: AbortSignal, report: AddonReport): Promise<void>;
  planRemoval(): Promise<AddonRemovalPlan>;
  /** One planned removal step; returns the step's detail when it has one. */
  removalStep(id: AddonStepId, facts: AddonRemovalFacts, report: AddonReport): Promise<string | void>;
  /** The service's refresh, not awaited. */
  refresh(): void;
}

export interface AddonRuns {
  register(id: 'twenty', runner: TwentyRunner): void;
  register(id: 'actual', runner: ActualRunner): void;
  register(id: AddonId, runner: AddonRunner): void;
  /** Creates the engine and sweeps once. Idempotent; `install` and `remove` call it too. */
  open(): void;
  /** Starts Get for `id` and resolves when it ends or waits. */
  install(id: 'twenty', input: TwentyGetInput): Promise<void>;
  install(id: 'actual', input: ActualGetInput): Promise<void>;
  install(id: AddonId): Promise<void>;
  /** Starts Remove for `id` and resolves when it ends or waits. */
  remove(id: 'twenty', input: TwentyRemoveInput): Promise<void>;
  remove(id: 'actual', input: ActualRemoveInput): Promise<void>;
  remove(id: AddonId): Promise<void>;
  /**
   * Try again on `id`'s run that waits for an answer (a reconcile that couldn't tell): asks it
   * again under the add-on lock and resolves when it ends or waits again. False when none waits.
   */
  retryAnswer(id: AddonId): Promise<boolean>;
  /** The restart step laid over `id`'s newest run's view, since it runs outside the journal; null clears it. */
  setRestart(id: AddonId, state: RestartState | null): void;
  /**
   * Stops the live run for `id`, after `canCancelAddonRun`, and throws when it can't be cancelled.
   * A run waiting for the stack is given up instead and its snapshot ends cancelled.
   */
  cancel(id: AddonId): void;
  /** The progress view's snapshot for `id`: its newest Get or Remove this process ran. */
  snapshot(id: AddonId): AddonInstallSnapshot | null;
  onChange(id: AddonId, cb: (snapshot: AddonInstallSnapshot) => void): () => void;
  /** Takes the snapshot for `id` away, as after Undo or a Turn off that follows a finished run. */
  clear(id: AddonId): void;
  /** Every listed run's progress view, for the renderer (`runs:list`). Null until `open`. */
  progress(): RunProgress | null;
  /** Stop from the run list: through `cancel`, so the same refusals apply. */
  stopRun(runId: string): void;
  /** Try again from the run list. */
  retryRun(runId: string): Promise<void>;
  /** Give up from the run list; throws when the run didn't end. */
  giveUpRun(runId: string): Promise<void>;
  /** Gives up a run for `id` that is waiting, so it can't resume after the person acted. */
  giveUpWaiting(id: AddonId): Promise<void>;
  /** From quit: step outcomes after this are never journaled; runs resume on the next launch. */
  suspendForQuit(): void;
  /** Resolves when nothing is executing and no nudge is on its way. */
  settled(): Promise<void>;
  /** How many runs' events are still routed to an add-on, for tests. */
  routedRuns(): number;
}

const INSTALL = 'addon.install';
const REMOVE = 'addon.remove';
type AddonRunInput = { addon: AddonId };

/** Every add-on run kind: what the add-on screen calls it, and whether Cancel may stop it. */
const KINDS: Record<string, { action: 'install' | 'remove'; cancellable: boolean }> = {
  [INSTALL]: { action: 'install', cancellable: true },
  [REMOVE]: { action: 'remove', cancellable: true },
  [TWENTY_INSTALL]: { action: 'install', cancellable: true },
  [TWENTY_REMOVE]: { action: 'remove', cancellable: true },
  [ACTUAL_INSTALL]: { action: 'install', cancellable: true },
  // Actual's removal had no Cancel before it was a run, and keeps none.
  [ACTUAL_REMOVE]: { action: 'remove', cancellable: false },
};
const isAddonKind = (kind: string): boolean => kind in KINDS;

/** The kind Get or Remove runs as for `id`. */
function kindFor(id: AddonId, action: 'install' | 'remove'): string {
  if (id === 'twenty') return action === 'install' ? TWENTY_INSTALL : TWENTY_REMOVE;
  if (id === 'actual') return action === 'install' ? ACTUAL_INSTALL : ACTUAL_REMOVE;
  return action === 'install' ? INSTALL : REMOVE;
}

/** Keys the journal never keeps, at any depth: a remote Actual budget's sign-in. */
export const REDACTED_KEYS = ['password', 'sessionToken', 'encryptionPassword'];

const WAITING_FOR_STACK = 'Waiting for the agent stack to start';
/**
 * A live run on another stack location that hasn't moved for this long is ended at launch or on a
 * location switch, so switching back weeks later doesn't start a Get or Remove nobody expects.
 */
const OTHER_LOCATION_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const STOPPED_UNEXPECTEDLY = 'The add-on run stopped unexpectedly.';

/** A Cancel that a quit or crash cut off before the step it stopped had cleaned up. */
function cancelCutOffMessage(kind: AddonInstallSnapshot['kind']): string {
  return `${APP_NAME} closed before the cancel finished, so this add-on may be partly ${kind === 'install' ? 'set up' : 'removed'}.`;
}

/** Twenty's restart step, which runs outside the journal, laid over a run's view. */
export type RestartState = { status: 'running' | 'done' } | { status: 'error'; message: string };

type Lookup = (id: AddonId) => AddonRunner | undefined;

function definition(
  kind: string,
  lookup: Lookup,
  hooks: DefinitionHooks,
  body: (ctx: Parameters<RunDefinition['run']>[0], runner: AddonRunner, report: (s: Parameters<DefinitionHooks['report']>[1]) => AddonReport) => Promise<AddonRunOutput>
): RunDefinition<AddonRunInput, AddonRunOutput> {
  return {
    kind,
    version: 1,
    run: async (ctx, { addon }) => {
      const runner = lookup(addon);
      if (!runner) {
        hooks.log('run without a runner', { runId: ctx.runId, kind, addon });
        return { result: 'no-runner' };
      }
      hooks.began(ctx.runId, addon);
      const report = (s: Parameters<DefinitionHooks['report']>[1]): AddonReport => (r) => hooks.report(ctx.runId, s, r);
      return underLock(runner, hooks, hooks.holds(addon, kind), () => hooks.entered(ctx.runId), () => body(ctx, runner, report));
    },
  };
}

/** Get: wait for the stack, then the fit check and the add-on's own work. */
export function addonInstallDefinition(lookup: Lookup, hooks: DefinitionHooks = noHooks): RunDefinition<AddonRunInput, AddonRunOutput> {
  return definition(INSTALL, lookup, hooks, async (ctx, runner, report) => {
    await ctx.need('stack');
    const fit = await ctx.step('check', REPEAT, (s) => outcomeOf(hooks, s.signal, () => runner.fit(s.signal)));
    if ('failed' in fit) return FAILED;
    const start = await ctx.step('start', REPEAT, (s) => outcomeOf(hooks, s.signal, () => runner.start(s.signal, report(s))));
    return 'failed' in start ? FAILED : DONE;
  });
}

/** Remove: wait for the stack, journal the plan, then one step per planned progress-view step. */
export function addonRemoveDefinition(lookup: Lookup, hooks: DefinitionHooks = noHooks): RunDefinition<AddonRunInput, AddonRunOutput> {
  return definition(REMOVE, lookup, hooks, async (ctx, runner, report) => {
    await ctx.need('stack');
    const planned = await ctx.step('plan', REPEAT, (s) => guarded(hooks, s.signal, async () => ({ plan: await runner.planRemoval() })));
    if ('failed' in planned) return FAILED;
    const { steps, facts } = planned.plan;
    for (const id of steps) {
      const done = await ctx.step(id, REPEAT, (s) => outcomeOf(hooks, s.signal, () => runner.removalStep(id, facts, report(s))));
      if ('failed' in done) return FAILED;
    }
    return DONE;
  });
}

const addonOfInput = (input: unknown): AddonId => (input as AddonRunInput).addon;

/** Get's view steps: the fit is `check`; `start`, `setup` and the rest are the add-on's own work. */
const installProgress: RunProgressType = {
  kind: INSTALL,
  plan: (input) => installStepIds(addonOfInput(input)).map((id) => ({ id, journal: id === 'check' ? 'check' : 'start' })),
  stepFailure: (_key, result) => failureIn(result),
  runFailure: runFailureIn,
};

/** Remove's view steps: the journaled plan's, each its own journal step; the defaults until it is read. */
const removeProgress: RunProgressType = {
  kind: REMOVE,
  plan: (input, results) => {
    const plan = results.get('plan');
    const steps =
      isRecord(plan) && isRecord(plan.plan) && Array.isArray(plan.plan.steps)
        ? (plan.plan.steps as AddonStepId[])
        : removalStepIds(addonOfInput(input), {});
    return steps.map((id) => ({ id, journal: id }));
  },
  detail: (_key, result) => (isRecord(result) && typeof result.detail === 'string' ? result.detail : undefined),
  stepFailure: (_key, result) => failureIn(result),
  runFailure: runFailureIn,
};

/** A view step as the add-on screen has it: `extra.kept` becomes `kept`. */
function addonStepOf(step: ProgressStep): AddonStep {
  const { extra, ...rest } = step;
  const kept = extra?.kept;
  return { ...(rest as AddonStep), ...(Array.isArray(kept) && kept.length ? { kept: kept as string[] } : {}) };
}

/**
 * The restart step, which no journal step holds: `waiting` once every step before it is done with
 * no error (so Cancel is refused from then on), with the restart's own state laid over it.
 */
function withRestart(steps: AddonStep[], failed: boolean, restart: RestartState | null): AddonStep[] {
  const at = steps.findIndex((step) => step.id === 'restart');
  if (at < 0 || failed || !steps.slice(0, at).every((step) => step.status === 'done')) return steps;
  const status: AddonStep['status'] = restart ? (restart.status === 'error' ? 'error' : restart.status) : 'waiting';
  return steps.map((step, i) => (i === at ? { id: step.id, status } : step));
}

/** An add-on run's progress view in the add-on screen's snapshot shape. */
function addonSnapshotOf(id: AddonId, view: RunProgressView, restart: RestartState | null): AddonInstallSnapshot | null {
  if (view.endedBy === 'give-up') return null;
  let steps = view.steps.map(addonStepOf);
  // A run the engine failed or lost has no message the person can act on.
  const unexpected = view.lost || ((view.status === 'failed' || view.status === 'interrupted') && !view.endedBy);
  let error: AddonInstallSnapshot['error'] = view.error
    ? { step: view.error.step as AddonStepId, message: unexpected ? STOPPED_UNEXPECTEDLY : view.error.message, logTail: view.error.logTail }
    : undefined;
  // A run waiting for an answer shows the bridge's failure card; one waiting for the stack says so.
  if (view.status === 'waiting' && !view.endedBy && view.waitingFor !== 'answer') {
    const first = steps.findIndex((step) => step.status !== 'done');
    if (first >= 0) steps = steps.map((step, i) => (i === first ? { ...step, status: 'running', detail: WAITING_FOR_STACK } : step));
  }
  // A stop that lands after the last step returned ends the run stopped, but the work is all done.
  const finished = !error && steps.length > 0 && steps.every((step) => step.id === 'restart' || step.status === 'done');
  const stopped = (view.status === 'stopped' || view.endedBy === 'stop') && !finished;
  const cutShort = view.status === 'failed' || view.status === 'interrupted';
  steps = withRestart(steps, Boolean(error) || stopped || cutShort, restart);
  if (!error && restart?.status === 'error') error = { step: 'restart', message: restart.message, logTail: [] };
  if (error && view.retryable === false && error.step !== 'restart') error = { ...error, retry: false };
  const restartStep = steps.find((step) => step.id === 'restart');
  const snapshot: AddonInstallSnapshot = {
    id,
    kind: KINDS[view.kind]?.action ?? 'install',
    steps,
    ...(error ? { error } : {}),
    done: view.ended && (view.status === 'completed' || (view.status === 'stopped' && finished)) && !error && (!restartStep || restartStep.status === 'done'),
  };
  // A stop whose rollback failed ends with the failure, as it did before runs.
  if (stopped && error) return { ...snapshot, cancelling: false };
  if (stopped && view.stopCutOff) {
    const at = Math.max(0, snapshot.steps.findIndex((step) => step.status === 'cancelled' || step.status === 'running' || step.status === 'pending'));
    const step = snapshot.steps[at]!;
    return {
      ...snapshot,
      steps: snapshot.steps.map((s, i) => (i === at ? { id: s.id, status: 'error' } : s)),
      error: { step: step.id, message: cancelCutOffMessage(snapshot.kind), logTail: [], retry: false },
      cancelling: false,
    };
  }
  if (stopped) return cancelledSnapshot({ ...snapshot, done: false });
  if (view.stopping) snapshot.cancelling = true;
  return snapshot;
}

export function createAddonRuns(options: {
  store: RunStore;
  scope(): string;
  stackReady(): boolean;
  onStackChange(listener: () => void): () => void;
  log(message: string, data: Record<string, unknown>): void;
  now?: () => number;
}): AddonRuns {
  const { log } = options;
  const now = options.now ?? Date.now;
  /** Each add-on's runner: a TwentyRunner for Twenty, an ActualRunner for Actual, else an AddonRunner. */
  const runners = new Map<AddonId, AddonRunner | TwentyRunner | ActualRunner>();
  /** The add-ons whose lock `install` or `remove` holds, with the kind it started. */
  const holding = new Map<AddonId, string>();
  /** The restart laid over a run's view, by add-on, with the run it belongs to. */
  const restartOf = new Map<AddonId, { runId: string; state: RestartState }>();
  /** Which add-on each run executed here belongs to, for its events, until it finishes or is given up. */
  const addonOf = new Map<string, AddonId>();
  const work = createHostWork(log);
  /** The run each add-on has waiting for the stack, from its park until it starts or ends, with its scope. */
  const waitingRun = new Map<AddonId, { runId: string; scope: string }>();
  /** Ends `install`'s and `remove`'s wait when the journal stops taking a run's writes. */
  const writeFailed = new Map<string, () => void>();
  /** Where resumed runs queue, one at a time. */
  let queue: Promise<unknown> = Promise.resolve();
  const { suspended, suspendForQuit } = createQuitSuspension(log);
  let engine: Runs | null = null;
  let bridge: RunProgress | null = null;
  /** Runs that took the add-on lock in this process (or were refused it): the ones the add-on screen shows. */
  const entered = new Set<string>();
  const snapshotListeners = new Map<AddonId, Set<(snapshot: AddonInstallSnapshot) => void>>();
  const lastSnapshot = new Map<AddonId, string>();

  const { track } = work;

  const hooks: DefinitionHooks = {
    holds: (addon, kind) => holding.get(addon) === kind,
    began: (runId, addon) => addonOf.set(runId, addon),
    entered: (runId) => {
      entered.add(runId);
      emitSnapshots();
    },
    report: (runId, scope, report) => {
      if (bridge) bridge.report(runId, scope, report);
      else scope.report(report);
    },
    suspended,
    log,
    oneAtATime: <T,>(work: () => Promise<T>): Promise<T> => {
      const turn = queue.then(work, work);
      queue = turn.catch((): void => undefined);
      return turn;
    },
  };
  const lookup: Lookup = (id) => (id === 'twenty' || id === 'actual' ? undefined : (runners.get(id) as AddonRunner | undefined));
  const twentyRunner = () => runners.get('twenty') as TwentyRunner | undefined;
  const actualRunner = () => runners.get('actual') as ActualRunner | undefined;

  /** The add-on's newest Get or Remove that this process entered, as the bridge shows it. */
  function viewFor(id: AddonId): RunProgressView | null {
    return (
      bridge?.list().find((view) => isAddonKind(view.kind) && view.subjects.includes(id) && entered.has(view.runId)) ??
      null
    );
  }

  function snapshot(id: AddonId): AddonInstallSnapshot | null {
    const view = viewFor(id);
    if (!view) return null;
    const restart = restartOf.get(id);
    return addonSnapshotOf(id, view, restart?.runId === view.runId ? restart.state : null);
  }

  /** Tells each add-on's listeners when its snapshot changed. */
  function emitSnapshots(): void {
    for (const [id, listeners] of snapshotListeners) {
      const next = snapshot(id);
      const text = JSON.stringify(next);
      if (lastSnapshot.get(id) === text) continue;
      lastSnapshot.set(id, text);
      if (next) for (const cb of listeners) cb(next);
    }
  }

  function onEvent(event: RunEvent): void {
    logRunEvent(event, engine, work, log);
    bridge?.onEvent(event);
    // A stop from an earlier launch, which the engine ended without running the definition: the
    // run held the add-on lock then, so the add-on screen shows how it ended.
    if (event.type === 'run.finished' && event.status === 'stopped' && event.runId && !addonOf.has(event.runId)) {
      entered.add(event.runId);
      emitSnapshots();
    }
    const addon = event.runId ? addonOf.get(event.runId) : undefined;
    const runner = addon ? runners.get(addon) : undefined;
    if (!runner || !addon) return;
    if (event.type === 'run.started' || event.type === 'run.finished') waitingRun.delete(addon);
    // The engine wrote nothing and the row stays live; resumes on the next launch try it again.
    if (event.type === 'store.write_failed' && event.runId) {
      bridge?.markLost(event.runId, STOPPED_UNEXPECTEDLY);
      writeFailed.get(event.runId)?.();
      addonOf.delete(event.runId);
      runner.refresh();
    }
    // `need` parks with no step, and the only resource is the stack. A park with a step is Actual's
    // `connect` waiting for an answer, which Cancel doesn't give up: Undo or a new Get does.
    if (event.type === 'run.parked' && event.step === undefined && event.runId) {
      waitingRun.set(addon, { runId: event.runId, scope: options.scope() });
    }
    if (event.type === 'run.finished') {
      if (event.runId) addonOf.delete(event.runId);
      runner.refresh();
    }
  }

  /**
   * Gives up a run that is waiting or failed. False when `abandon` changed nothing, as when a
   * resume claimed the run at the same moment.
   */
  async function abandonRun(progress: RunProgress, runId: string, as: 'stop' | 'give-up' = 'give-up'): Promise<boolean> {
    if (!(await progress.giveUp(runId, as))) return false;
    addonOf.delete(runId);
    return true;
  }

  /**
   * After a switch of stack location. The old location's waiting runs leave the engine's list, so
   * the bridge drops their views.
   */
  function onScopeChange(scope: string): void {
    for (const [addon, waiting] of waitingRun) {
      if (waiting.scope === scope) continue;
      waitingRun.delete(addon);
      addonOf.delete(waiting.runId);
    }
  }

  /** Ends live add-on runs on other stack locations that haven't moved for a week (OTHER_LOCATION_EXPIRY_MS). */
  async function expireOtherLocations(runs: Runs, progress: RunProgress): Promise<void> {
    await runs.ready;
    const scope = options.scope();
    const cutoff = now() - OTHER_LOCATION_EXPIRY_MS;
    for (const row of await options.store.list({ live: true })) {
      if (!isAddonKind(row.kind)) continue;
      if (row.scope === scope || row.updatedAt > cutoff || addonOf.has(row.id)) continue;
      // `abandon` takes only waiting and failed runs; a run cut off mid-step is stopped instead.
      if (row.status === 'waiting' || row.status === 'failed') {
        if (!(await abandonRun(progress, row.id))) continue;
      } else {
        await runs.stop(row.id);
      }
      log('run expired', { runId: row.id, kind: row.kind, status: row.status });
    }
  }

  function open(): Runs {
    if (engine) return engine;
    const runs = createRuns({
      store: options.store,
      definitions: [
        addonInstallDefinition(lookup, hooks),
        addonRemoveDefinition(lookup, hooks),
        twentyInstallDefinition(twentyRunner, hooks),
        twentyRemoveDefinition(twentyRunner, hooks),
        actualInstallDefinition(actualRunner, hooks),
        actualRemoveDefinition(actualRunner, hooks),
      ],
      resources: { stack: stackResource(options.stackReady) },
      scope: options.scope,
      onEvent,
      redactKeys: REDACTED_KEYS,
      ...hostEngineOptions(options.now),
    });
    engine = runs;
    const progress = createRunProgress({
      runs,
      types: [installProgress, removeProgress, twentyInstallProgress, twentyRemoveProgress, actualInstallProgress, actualRemoveProgress],
    });
    bridge = progress;
    progress.subscribe(emitSnapshots);
    const expire = () => track(expireOtherLocations(runs, progress), 'expire');
    expire();
    watchStackScope(runs, {
      scope: options.scope,
      onStackChange: options.onStackChange,
      suspended,
      track,
      stackReady: options.stackReady,
      onSwitchAlways: onScopeChange,
      beforeSweep: expire,
    });
    return runs;
  }

  function must(id: AddonId): AddonRunner | TwentyRunner | ActualRunner {
    const runner = runners.get(id);
    if (!runner) throw new Error(`No runner for add-on ${id}.`);
    return runner;
  }

  /** Gives up the add-on's waiting runs; the bridge then shows no snapshot for them. */
  async function giveUpWaiting(id: AddonId): Promise<void> {
    const runs = open();
    await runs.ready;
    const rows = await runs.list({ live: true, subject: id });
    for (const row of rows) {
      if (row.status !== 'waiting' || !isAddonKind(row.kind)) continue;
      if (!(await abandonRun(bridge!, row.id))) continue;
      if (waitingRun.get(id)?.runId === row.id) waitingRun.delete(id);
      log('run given up', { runId: row.id, kind: row.kind, addon: id });
    }
  }

  async function settled(): Promise<void> {
    await work.settled(engine, bridge);
  }

  /** Waits for `runId` to end or wait, or for the journal to stop taking its writes, then for the host to settle. */
  async function waitFor(runs: Runs, runId: string): Promise<void> {
    const failed = new Promise<void>((resolve) => writeFailed.set(runId, resolve));
    try {
      await Promise.race([runs.wait(runId), failed]);
    } finally {
      writeFailed.delete(runId);
    }
    await settled();
  }

  async function startAndWait(id: AddonId, action: 'install' | 'remove', input: object = {}): Promise<void> {
    const runs = open();
    const runner = must(id);
    const kind = kindFor(id, action);
    await runner.exclusive(async () => {
      holding.set(id, kind);
      try {
        await giveUpWaiting(id);
        // Per scope, so a run left on another stack location doesn't hold this one up.
        const run = await runs.start(kind, { ...input, addon: id }, { dedupeKey: `${options.scope()}|${id}`, subjects: [id] });
        await waitFor(runs, run.id);
      } finally {
        holding.delete(id);
      }
    });
  }

  async function retryAnswer(id: AddonId): Promise<boolean> {
    const runs = open();
    await runs.ready;
    const row = (await runs.list({ live: true, subject: id })).find(
      (r) => isAddonKind(r.kind) && r.status === 'waiting' && r.waitingFor === 'answer'
    );
    if (!row || !bridge) return false;
    const progress = bridge;
    await must(id).exclusive(async () => {
      holding.set(id, row.kind);
      try {
        log('run retried', { runId: row.id, kind: row.kind, addon: id });
        await progress.retry(row.id);
        await waitFor(runs, row.id);
      } finally {
        holding.delete(id);
      }
    });
    return true;
  }

  const api: AddonRuns = {
    register: (id: AddonId, runner: AddonRunner | TwentyRunner | ActualRunner) => {
      runners.set(id, runner);
    },
    open: () => {
      open();
    },
    install: (id: AddonId, input?: object) => startAndWait(id, 'install', input),
    remove: (id: AddonId, input?: object) => startAndWait(id, 'remove', input),
    retryAnswer,
    setRestart: (id, state) => {
      // A restart stays with the run it started on, even if a newer run is listed by the time it ends.
      const runId = restartOf.get(id)?.runId ?? viewFor(id)?.runId;
      if (!state || !runId) restartOf.delete(id);
      else restartOf.set(id, { runId: state.status === 'running' ? (viewFor(id)?.runId ?? runId) : runId, state });
      emitSnapshots();
    },
    // A run waiting for the stack has no step to stop: Cancel gives it up (ADR 0085 §6, Give up)
    // and shows it cancelled.
    cancel: (id) => {
      must(id);
      const waitingId = waitingRun.get(id)?.runId;
      if (waitingId && bridge) {
        waitingRun.delete(id);
        track(
          abandonRun(bridge, waitingId, 'stop').then((gaveUp) => {
            if (gaveUp) log('run given up', { runId: waitingId, addon: id, by: 'cancel' });
          }),
          'cancel waiting'
        );
        return;
      }
      const view = viewFor(id);
      if (!view || !bridge || view.ended || !KINDS[view.kind]?.cancellable || !canCancelAddonRun(snapshot(id))) {
        throw new Error('Nothing here can be cancelled now.');
      }
      track(bridge.stop(view.runId), 'stop');
    },
    snapshot,
    onChange: (id, cb) => {
      let listeners = snapshotListeners.get(id);
      if (!listeners) {
        listeners = new Set();
        snapshotListeners.set(id, listeners);
        lastSnapshot.set(id, JSON.stringify(snapshot(id)));
      }
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    clear: (id) => {
      for (const view of bridge?.list() ?? []) {
        if (isAddonKind(view.kind) && view.subjects.includes(id) && entered.has(view.runId)) bridge!.dismiss(view.runId);
      }
    },
    progress: () => bridge,
    stopRun(runId) {
      const view = bridge?.view(runId);
      const addon = view && isAddonKind(view.kind) ? (view.subjects[0] as AddonId | undefined) : undefined;
      if (!addon || !runners.has(addon)) throw new Error('Nothing here can be cancelled now.');
      api.cancel(addon);
    },
    async retryRun(runId) {
      if (!bridge?.view(runId)) throw new Error('That run isn’t listed.');
      await bridge.retry(runId);
    },
    async giveUpRun(runId) {
      if (!bridge?.view(runId) || !(await abandonRun(bridge, runId))) throw new Error('That run can’t be given up now.');
      log('run given up', { runId, by: 'run list' });
    },
    giveUpWaiting,
    suspendForQuit,
    settled,
    routedRuns: () => addonOf.size,
  };
  return api;
}

let shared: AddonRuns | null = null;

/** The app's host: the journal under user data and the stack's lifecycle. */
export function getAddonRuns(): AddonRuns {
  shared ??= createAddonRuns({
    store: getRunJournal(),
    scope: stackLocationScope,
    stackReady: () => getAssistantStackLifecycle().phase === 'ready',
    onStackChange: onAssistantStackLifecycle,
    log: (message, data) => persistDebugLog('addons', message, data),
  });
  return shared;
}
