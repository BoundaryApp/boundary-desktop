/**
 * The folder project create host (ADR 0085): its own engine over the shared journal, scope
 * `projects:<location key>`, so a create resumes only while its stack location is active. At open
 * it takes the records of creates whose `mount` hadn't finished out of the store, in a remount
 * turn queued before the stack start holds the queue, so the launch's `up` never mounts a folder
 * no create has mounted yet. An adapter turns the progress bridge's views into the sheet's
 * `ProjectCreateProgressEvent`, keyed by the renderer's progress key.
 */
import path from 'node:path';
import { createRuns, isLive, type RunEvent, type RunRow, type Runs, type RunStore } from 'durable-runs';
import type {
  ProjectCreateOutcome,
  ProjectCreateProgressEvent,
  ProjectCreateRunning,
  ProjectCreateStep,
  ProjectCreateStepId,
  ProjectCreateStepStatus,
} from '../../../../shared/types/projectCreate';
import type { ProgressStep, RunProgressView } from '../../../../shared/types/runs';
import { errorText } from '../../../../shared/utils/errorText';
import { isRecord } from '../../../../shared/utils/isRecord';
import { createRunProgress, type RunProgress } from '../../runs/runProgress';
import { createHostWork, createQuitSuspension, cachedRunInput, hostEngineOptions, logRunEvent, QUITTING_TEXT, stackResource, watchStackScope } from '../../runs/runHostKit';
import type { RunHost } from '../../runs/runHosts';
import type { enqueueFolderRemount, FolderRemountOutcome } from './projectMountState';
import {
  PROJECT_CREATE,
  projectCreateDedupe,
  projectCreateDefinition,
  projectCreateProgress,
  type ProjectCreateRunDeps,
  type ProjectCreateRunInput,
} from './projectCreateRunKind';

export interface ProjectCreateRuns extends RunHost {
  /** Queues the launch drop, creates the engine and gives up other locations' creates. Idempotent. */
  open(): void;
  /** Starts (or joins, by dedupe) the run and resolves when it ends. */
  create(input: ProjectCreateRunInput): Promise<ProjectCreateOutcome>;
  /**
   * The live create, or the latest one that ended in this process with no `create` caller to
   * receive its outcome (one that resumed after a relaunch) and wasn't dismissed.
   */
  running(): ProjectCreateRunning | null;
  /** By progress key; only a run that is waiting. False when it can't. */
  giveUp(progressKey: string): Promise<boolean>;
  /** By progress key: takes an ended run off the list. */
  dismiss(progressKey: string): void;
  /**
   * From quit: no nudge, sweep, give-up or new create after this, and a step under way never
   * settles, so what the quit's stack stop breaks isn't journaled; runs resume on the next launch.
   */
  suspendForQuit(): void;
  settled(): Promise<void>;
}

export const GAVE_UP = 'Gave up on creating the project.';
const STOPPED_UNEXPECTEDLY = 'The project create stopped unexpectedly.';
const gaveUp = (): ProjectCreateOutcome => ({ success: false, error: GAVE_UP, gaveUp: true });

/** View steps the sheet shows as waiting rather than running: a coding task, the remount queue. */
const WAITING_STEPS = new Set(['task', 'queue']);

function stepStatusOf(step: ProgressStep): ProjectCreateStepStatus {
  switch (step.status) {
    case 'running':
      return WAITING_STEPS.has(step.id) ? 'waiting' : 'running';
    case 'done':
      return 'done';
    case 'error':
      return 'error';
    case 'pending':
    case 'cancelled':
      return 'pending';
  }
}

const failedOf = (output: unknown): string | null =>
  isRecord(output) && isRecord(output.failed) && typeof output.failed.message === 'string' ? output.failed.message : null;

/** An ended run's outcome from its row. */
function outcomeOfRow(row: Pick<RunRow, 'status' | 'output' | 'error'>, input: ProjectCreateRunInput): ProjectCreateOutcome {
  if (row.status === 'completed') {
    const failed = failedOf(row.output);
    if (failed !== null) return { success: false, error: failed };
    const output: unknown = row.output;
    const codingError = isRecord(output) && typeof output.codingError === 'string' ? output.codingError : undefined;
    const projectId = isRecord(output) && typeof output.projectId === 'string' ? output.projectId : input.projectId;
    return codingError ? { success: true, projectId, codingError } : { success: true, projectId };
  }
  // Nothing here stops a create: `abandon` (Give up) ends it interrupted, a crashed run of another location stopped.
  if (row.status === 'interrupted' || row.status === 'stopped') return gaveUp();
  return { success: false, error: row.error?.message ?? STOPPED_UNEXPECTEDLY };
}

export function createProjectCreateRuns(options: {
  store: RunStore;
  deps: Omit<ProjectCreateRunDeps, 'report' | 'suspended'>;
  /** `projects:${stackLocationScope()}` in the app. */
  scope(): string;
  stackReady(): boolean;
  onStackChange(listener: () => void): () => void;
  /** Takes the record out and restores `previousActiveId` if the record was active. */
  dropRecord(projectId: string, previousActiveId: string | null): void;
  enqueueRemount: typeof enqueueFolderRemount;
  emit(event: ProjectCreateProgressEvent): void;
  log(message: string, data?: Record<string, unknown>): void;
  now?: () => number;
}): ProjectCreateRuns {
  const { log, store } = options;
  const work = createHostWork(log);
  const { track } = work;
  /** Each run's input, kept past the engine's listing so an ended run still has its progress key. */
  const inputs = new Map<string, ProjectCreateRunInput>();
  /** Outcomes `create` read from the ended row, so the sheet and the caller agree. */
  const outcomes = new Map<string, ProjectCreateOutcome>();
  /** The last event sent, by engine run id. */
  const sent = new Map<string, string>();
  /** Runs whose `queue` step waited in this process: the ones whose events list it. */
  const queueShown = new Set<string>();
  /** Runs executing in this process, from `run.started` until they park or finish. */
  const executing = new Set<string>();
  /** Ends `create`'s wait when the journal stops taking a run's writes. */
  const lostSignals = new Map<string, { promise: Promise<void>; resolve(): void }>();
  /**
   * Runs whose outcome a `create` caller received. The sheet that called has it, so `running`
   * doesn't list the run, and once its ended event is sent the host forgets it.
   */
  const delivered = new Set<string>();
  /** Delivered runs whose ended event was sent: never sent again. */
  const forgotten = new Set<string>();
  let engine: Runs | null = null;
  let bridge: RunProgress | null = null;
  const { suspended, suspendForQuit } = createQuitSuspension(log);

  const deps: ProjectCreateRunDeps = {
    ...options.deps,
    suspended,
    report: (runId, scope, report) => {
      if (report.step === 'queue') queueShown.add(runId);
      if (bridge) bridge.report(runId, scope, report);
      else scope.report(report);
    },
  };

  const inputOf = (runId: string): ProjectCreateRunInput | null => cachedRunInput(inputs, engine, runId);

  const progressKeyOf = (runId: string): string => inputOf(runId)?.requestId ?? runId;

  function runIdOf(progressKey: string): string | null {
    const view = bridge?.list().find((v) => v.kind === PROJECT_CREATE && progressKeyOf(v.runId) === progressKey);
    return view?.runId ?? null;
  }

  function lostSignal(runId: string): { promise: Promise<void>; resolve(): void } {
    let signal = lostSignals.get(runId);
    if (!signal) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      signal = { promise, resolve };
      lostSignals.set(runId, signal);
    }
    return signal;
  }

  function outcomeOfView(view: RunProgressView, input: ProjectCreateRunInput): ProjectCreateOutcome {
    if (view.lost) return { success: false, error: view.error?.message ?? STOPPED_UNEXPECTEDLY };
    const known = outcomes.get(view.runId);
    if (known) return known;
    const row = engine?.snapshot().find((r) => r.id === view.runId);
    if (row && !isLive(row.status)) return outcomeOfRow(row, input);
    if (view.endedBy === 'give-up') return gaveUp();
    if (view.error) return { success: false, error: view.error.message };
    return view.status === 'completed' ? { success: true, projectId: input.projectId } : { success: false, error: STOPPED_UNEXPECTEDLY };
  }

  function eventOf(view: RunProgressView): ProjectCreateProgressEvent | null {
    const input = inputOf(view.runId);
    if (!input) return null;
    const waitingForStack = !view.ended && view.status === 'waiting' && view.waitingFor === 'stack';
    let steps: ProjectCreateStep[] = view.steps.map((step) => ({ id: step.id as ProjectCreateStepId, status: stepStatusOf(step) }));
    if (waitingForStack) {
      // The sheet puts "Waiting for the agent stack to start" on the step that waits: `queue`, unless it is done.
      const queue = steps.findIndex((step) => step.id === 'queue' && step.status !== 'done');
      const at = queue >= 0 ? queue : steps.findIndex((step) => step.status !== 'done');
      if (at >= 0) steps[at] = { id: steps[at]!.id, status: 'waiting' };
    }
    // The plan always holds `queue`, and the bridge runs a started `mount` on its first view step.
    // `queue` shows only once the run reported it or waited for the stack on it in this process.
    const queueAt = steps.findIndex((step) => step.id === 'queue');
    if (waitingForStack && steps[queueAt]?.status === 'waiting') queueShown.add(view.runId);
    if (queueAt >= 0 && !queueShown.has(view.runId)) {
      const next = steps[queueAt + 1];
      if (steps[queueAt]!.status === 'waiting' && next?.status === 'pending') steps[queueAt + 1] = { id: next.id, status: 'running' };
      steps = steps.filter((step) => step.id !== 'queue');
    }
    const ended = view.ended ? outcomeOfView(view, input) : null;
    // The `check` step completes even when the coding agent can't open the folder; the sheet shows it failed.
    if (ended && 'codingError' in ended && ended.codingError) {
      steps = steps.map((step) => (step.id === 'check' ? { id: step.id, status: 'error' as const } : step));
    }
    return {
      runId: progressKeyOf(view.runId),
      steps,
      ...(waitingForStack ? { waiting: 'stack' as const } : {}),
      ...(ended ? { ended } : {}),
    };
  }

  /** Sends each create's event when it changed. */
  function emitEvents(): void {
    for (const view of bridge?.list() ?? []) {
      if (view.kind !== PROJECT_CREATE || forgotten.has(view.runId)) continue;
      // Without a progress key (the shared folder sheet) nothing listens, so nothing is sent.
      if (!inputOf(view.runId)?.requestId) continue;
      const event = eventOf(view);
      if (!event) continue;
      const text = JSON.stringify(event);
      if (sent.get(view.runId) !== text) {
        sent.set(view.runId, text);
        options.emit(event);
      }
      if (event.ended && delivered.has(view.runId)) forget(view.runId);
    }
  }

  function onEvent(event: RunEvent): void {
    logRunEvent(event, engine, work, log);
    bridge?.onEvent(event);
    const { runId } = event;
    if (!runId) return;
    if (event.type === 'run.started') executing.add(runId);
    if (event.type === 'run.parked' || event.type === 'run.finished') executing.delete(runId);
    // The engine wrote nothing and the row stays live; the next launch resumes it. This view ends now.
    if (event.type === 'store.write_failed') {
      executing.delete(runId);
      bridge?.markLost(runId, STOPPED_UNEXPECTEDLY);
      lostSignal(runId).resolve();
    }
  }

  async function mountFinished(runId: string): Promise<boolean> {
    const found = await store.get(runId);
    return Boolean(found?.steps.some((step) => step.key === 'mount' && step.status === 'completed'));
  }

  /** The record of a create whose `mount` hadn't finished: the run's `mount` stores it again on a resume. */
  async function dropIfUnmounted(runId: string, input: unknown): Promise<boolean> {
    if (!isRecord(input) || (await mountFinished(runId))) return false;
    const { projectId, previousActiveId } = input as unknown as ProjectCreateRunInput;
    options.dropRecord(projectId, previousActiveId ?? null);
    return true;
  }

  /** The launch drop's remount turn (choice 2a): the stack start's `up` then starts without those folders. */
  async function holdBackUnmounted(runs: Runs): Promise<FolderRemountOutcome> {
    try {
      await runs.ready;
      let failed = 0;
      for (const row of await store.list({ live: true })) {
        if (row.kind !== PROJECT_CREATE) continue;
        // One failure doesn't leave later creates' records for the stack start to mount.
        try {
          if (await dropIfUnmounted(row.id, row.input)) log('create record held back', { runId: row.id, status: row.status });
        } catch (error) {
          failed += 1;
          log('run host error', { what: 'hold back', runId: row.id, error: errorText(error) });
        }
      }
      return failed ? { success: false, error: `${failed} create records couldn't be held back.` } : { success: true };
    } catch (error) {
      log('run host error', { what: 'hold back', error: errorText(error) });
      return { success: false, error: errorText(error) };
    }
  }

  /** Gives up live creates of other stack locations, and drops their records when `mount` hadn't finished. */
  async function giveUpOtherLocations(runs: Runs, progress: RunProgress): Promise<void> {
    await runs.ready;
    const scope = options.scope();
    // With no readable stack location every create would look like another location's.
    if (scope.endsWith(':none')) return;
    for (const row of await store.list({ live: true })) {
      if (suspended()) return;
      if (row.kind !== PROJECT_CREATE || row.scope === scope || executing.has(row.id)) continue;
      // `abandon` takes only waiting runs here (a live listing holds no failed ones); one cut
      // off mid-step is stopped instead.
      if (row.status === 'waiting') {
        if (!(await progress.giveUp(row.id))) continue;
      } else {
        await runs.stop(row.id);
      }
      await dropIfUnmounted(row.id, row.input);
      log('run given up', { runId: row.id, kind: row.kind, status: row.status, by: 'other location' });
    }
  }

  function open(): Runs {
    if (engine) return engine;
    // Synchronously, before anything awaits: this turn must be in the queue before the stack
    // start's `holdFolderRemounts`. The job reads `engine` only once it runs.
    track(
      options.enqueueRemount(() => Promise.resolve().then(() => holdBackUnmounted(engine!))),
      'hold back'
    );
    const runs = createRuns({
      store,
      definitions: [projectCreateDefinition(deps)],
      resources: { stack: stackResource(options.stackReady) },
      scope: options.scope,
      onEvent,
      ...hostEngineOptions(options.now),
    });
    engine = runs;
    const progress = createRunProgress({ runs, types: [projectCreateProgress] });
    bridge = progress;
    progress.subscribe(emitEvents);
    const giveUpOthers = () => track(giveUpOtherLocations(runs, progress), 'give up other locations');
    giveUpOthers();
    watchStackScope(runs, {
      scope: options.scope,
      onStackChange: options.onStackChange,
      suspended,
      track,
      stackReady: options.stackReady,
      beforeSweep: giveUpOthers,
    });
    return runs;
  }

  /** Drops what the host keeps for one run. */
  function clearRunState(runId: string): void {
    inputs.delete(runId);
    outcomes.delete(runId);
    sent.delete(runId);
    queueShown.delete(runId);
    lostSignals.delete(runId);
  }

  /** Forgets a delivered run once its ended event is sent. */
  function forget(runId: string): void {
    forgotten.add(runId);
    // A lost run's row is still live and resumes on the next launch, so the journal keeps it undismissed.
    const view = bridge?.view(runId);
    if (view?.ended && !view.lost) bridge?.dismiss(runId);
    clearRunState(runId);
  }

  async function create(input: ProjectCreateRunInput): Promise<ProjectCreateOutcome> {
    // The quit's stack stop would end it; the next launch starts with the stack anyway.
    if (suspended()) return { success: false, error: QUITTING_TEXT };
    const runs = open();
    const row = await runs.start(PROJECT_CREATE, input, {
      dedupeKey: projectCreateDedupe(input.hostPath),
      subjects: [input.projectId],
    });
    // A joined run keeps the first caller's input: its project id and progress key.
    const runInput = isRecord(row.input) ? (row.input as unknown as ProjectCreateRunInput) : input;
    inputs.set(row.id, runInput);
    const joined = runInput.projectId !== input.projectId;
    log(joined ? 'create joined' : 'create start', { runId: row.id, coding: input.coding });
    const lost = lostSignal(row.id).promise.then((): null => null);
    const ended = await Promise.race([runs.wait(row.id, { ended: true }), lost]);
    const outcome = ended ? outcomeOfRow(ended, runInput) : { success: false as const, error: STOPPED_UNEXPECTEDLY };
    delivered.add(row.id);
    // A joined caller can wake after the first one's ended event was sent.
    if (!forgotten.has(row.id)) outcomes.set(row.id, outcome);
    // Without a progress key nothing is sent, so there is no ended event to wait for.
    if (runInput.requestId) emitEvents();
    else forget(row.id);
    return outcome;
  }

  async function giveUpRunId(runId: string): Promise<boolean> {
    const runs = engine;
    const progress = bridge;
    if (!runs || !progress || suspended()) return false;
    const found = await runs.get(runId);
    if (found?.run.kind !== PROJECT_CREATE || found.run.status !== 'waiting') return false;
    // False when a resume claimed the run at the same moment: its `mount` is under way.
    if (!(await progress.giveUp(runId))) return false;
    await dropIfUnmounted(runId, found.run.input);
    log('run given up', { runId, kind: PROJECT_CREATE });
    emitEvents();
    return true;
  }

  function running(): ProjectCreateRunning | null {
    // A create with no progress key (the shared folder sheet) has no events to follow, so the sheet doesn't reopen on it.
    const views = (bridge?.list() ?? []).filter(
      (view) => view.kind === PROJECT_CREATE && !delivered.has(view.runId) && inputOf(view.runId)?.requestId
    );
    // Newest first: with no live create, the latest ended one.
    const view = views.find((v) => !v.ended) ?? views[0];
    if (!view) return null;
    const input = inputOf(view.runId);
    const event = eventOf(view);
    if (!input || !event) return null;
    return { runId: event.runId, name: input.name ?? path.basename(input.hostPath), hostPath: input.hostPath, coding: input.coding, event };
  }

  return {
    open: () => {
      open();
    },
    create,
    running,
    giveUp: async (progressKey) => {
      const runId = runIdOf(progressKey);
      return runId ? giveUpRunId(runId) : false;
    },
    dismiss: (progressKey) => {
      const runId = runIdOf(progressKey);
      if (!runId || !bridge?.view(runId)?.ended) return;
      bridge.dismiss(runId);
      clearRunState(runId);
    },
    suspendForQuit,
    settled: () => work.settled(engine, bridge),
    progress: () => bridge,
    stopRun: () => {
      throw new Error("A project create can't be stopped.");
    },
    retryRun: (): Promise<void> => Promise.reject(new Error('Create the project again.')),
    giveUpRun: async (runId) => {
      if (!(await giveUpRunId(runId))) throw new Error('That run can’t be given up now.');
    },
  };
}
