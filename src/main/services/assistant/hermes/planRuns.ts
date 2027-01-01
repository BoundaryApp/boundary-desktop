/**
 * The step plan run host (ADR 0085, 0086): its own engine over the shared journal, scoped to the
 * stack location, since a run's chat belongs to that stack's Hermes. planRunKind.ts decides what
 * happens next; this module does it: it creates the run's chat, sends the steps, takes their
 * reports (planRunSteps.ts), and stores the user's answers. The `step-plans` store holds every text. The journal and
 * the log hold ids, outcomes and choices only.
 */
import { createRuns, isLive, type RunEvent, type RunRow, type Runs, type RunStore } from 'durable-runs';
import {
  answerHold,
  endRun,
  PLAN_CHAT_SUMMARY_MAX,
  PLAN_NOTE_MAX,
  type AnswerPlanHoldPayload,
  type PlanRunChangedEvent,
  type PlanRunState,
  type RunStepPlanPayload,
  type StepPlanResult,
  type SummariseChatPayload,
  type SummariseChatResult,
} from '../../../../shared/stepPlans';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { errorIdentity } from '../../../../shared/utils/errorText';
import { isRecord } from '../../../../shared/utils/isRecord';
import {
  createHostWork,
  createQuitSuspension,
  hostEngineOptions,
  logRunEvent,
  QUITTING_TEXT,
  stackResource,
  watchStackScope,
} from '../../runs/runHostKit';
import type { UnlistedRunHost } from '../../runs/runHosts';
import {
  holdResource,
  PLAN_RUN,
  planRunDefinition,
  STACK_RESOURCE,
  STEP_PLANS_ON_RESOURCE,
  type PlanRunInput,
} from './planRunKind';
import { createPlanRunInterrupts, withInterrupt } from './planRunInterrupts';
import { createPlanRunSteps, without, type PlanRunChats, type PlanRunSteps } from './planRunSteps';
import {
  attachRun,
  detachRun,
  onPlanChatsDeleted,
  onPlanRunChanged,
  planOfRun,
  plansWithRuns,
  readStepPlan,
  updateRun,
  type PlanWithRun,
} from './stepPlanStore';

const HOLD_PREFIX = holdResource('');
/** How soon a run is picked up again after the journal refused a write. */
const JOURNAL_RETRY_MS = 30_000;

const NO_PLAN = 'This plan is no longer stored.';
const NOT_RUNNING = 'This plan isn’t running.';

export interface PlanRunsOptions {
  store: RunStore;
  scope(): string;
  onStackChange(listener: () => void): () => void;
  stackReady(): boolean;
  /** Quitting now would stop the stack. */
  quitStopsStack(): boolean;
  /** The quit teardown has begun. It withdraws held turns before it suspends this host. */
  tearingDown(): boolean;
  flagOn(): boolean;
  onFlagChange(listener: () => void): unknown;
  chats: PlanRunChats;
  notify(notice: { title: string; body: string }): void;
  onChanged(event: PlanRunChangedEvent): void;
  newRunId(): string;
  log(message: string, data?: Record<string, unknown>): void;
}

export interface PlanRuns extends UnlistedRunHost {
  /** Creates the engine and settles stored runs against the journal. Idempotent. */
  open(): void;
  summarise(payload: SummariseChatPayload): Promise<SummariseChatResult>;
  /** Ends a summary being written for a plan, which frees a local model for the chat. */
  cancelSummary(payload: SummariseChatPayload): void;
  run(payload: RunStepPlanPayload): Promise<StepPlanResult>;
  answer(payload: AnswerPlanHoldPayload): StepPlanResult;
  stop(runId: string): StepPlanResult;
  report: PlanRunSteps['report'];
  /** Resolves when no work is left and nothing is executing here. */
  settled(): Promise<void>;
}

const active = (run: PlanRunState): boolean => run.status === 'running' || run.status === 'held';

/** `run` ended because it couldn't go on, with a sentence for its card. Nobody pressed **Stop plan**. */
function cutShort(run: PlanRunState): PlanRunState {
  const error = run.sessionId
    ? 'Something went wrong, so the plan stopped here.'
    : 'The plan couldn’t start, because its chat couldn’t be created.';
  return withInterrupt(run, { ...endRun(run, 'stopped'), error });
}

function inputOf(row: Pick<RunRow, 'input'> | undefined): PlanRunInput | null {
  const input = row?.input;
  return isRecord(input) && typeof input.runId === 'string' ? (input as unknown as PlanRunInput) : null;
}

export function createPlanRuns(options: PlanRunsOptions): PlanRuns {
  const { chats, log } = options;
  const work = createHostWork(log);
  const { track } = work;

  /** The stack location each run was started on. */
  const homes = new Map<string, string>();
  const scopeListeners = new Set<() => void>();
  /** Summaries being written, by chat and plan. */
  const summaries = new Map<string, AbortController>();
  let engine: Runs | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Stored runs were settled against the journal, which `run` waits for. */
  // eslint-disable-next-line no-restricted-syntax -- marks when that is done; nothing queues on it
  let reconciled: Promise<void> = Promise.resolve();

  const { suspended: suspendedForQuit, suspendForQuit } = createQuitSuspension(log, () => {
    if (retryTimer) clearTimeout(retryTimer);
    interrupts.suspend();
    for (const summary of summaries.values()) summary.abort();
    // The stack still runs, so a turn in flight now is one the quit cuts off.
    if (options.quitStopsStack()) steps.noteCutOffs();
  });
  const suspended = (): boolean => suspendedForQuit() || options.tearingDown();

  // ---- the stored run

  const live = (runId: string): PlanWithRun | null => {
    const found = planOfRun(runId);
    return found && active(found.plan.run) ? found : null;
  };

  const approvalWaits = (run: PlanRunState): boolean =>
    run.status === 'running' && run.sessionId !== null && chats.approvalWaiting(run.sessionId);

  /** Changes a stored run that is still going. A stopped run stays stopped, whatever its last step says. */
  function change(runId: string, apply: (run: PlanRunState) => PlanRunState): void {
    updateRun(runId, (run) => {
      if (!active(run)) return run;
      const next = apply(run);
      return !next.waitingFor && approvalWaits(next) ? { ...next, waitingFor: 'approval' } : next;
    });
  }

  function approvalsChanged(): void {
    if (suspended()) return;
    for (const { plan } of plansWithRuns()) {
      if (!active(plan.run)) continue;
      // `change` puts it back while one waits.
      change(plan.run.id, (run) => (run.waitingFor === 'approval' ? without(run, 'waitingFor') : run));
    }
  }

  const resultOf = (runId: string): StepPlanResult => {
    const found = planOfRun(runId);
    return found ? { success: true, view: { state: 'ok', plan: found.plan } } : { success: false, error: NO_PLAN };
  };

  // ---- what the definition asks for

  async function homeOf(runId: string): Promise<string | undefined> {
    const known = homes.get(runId);
    if (known !== undefined) return known;
    const row = (await rowsOf(runId))[0];
    if (row) homes.set(runId, row.scope);
    return row?.scope;
  }

  /** Known once `homeOf` has answered, which `atHome` waits for before anything is sent or read. */
  const isHome = (runId: string): boolean => {
    const home = homes.get(runId);
    return home === undefined || options.scope() === home;
  };

  /**
   * Waits until Boundary is on the stack location the run belongs to. The engine starts no run of
   * another location, but one already executing when the location changes would go on there.
   */
  async function atHome(runId: string, signal: AbortSignal): Promise<void> {
    await homeOf(runId);
    const here = (): boolean => isHome(runId);
    if (here()) return;
    change(runId, (run) => ({ ...run, waitingFor: 'stack' }));
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (!here() && !signal.aborted) return;
        scopeListeners.delete(check);
        signal.removeEventListener('abort', check);
        resolve();
      };
      scopeListeners.add(check);
      signal.addEventListener('abort', check);
      check();
    });
    signal.throwIfAborted();
    change(runId, (run) => without(run, 'waitingFor'));
  }

  const steps: PlanRunSteps = createPlanRunSteps({
    chats,
    live,
    change,
    atHome,
    isHome,
    suspended,
    stackStopping: () => suspendedForQuit() && options.quitStopsStack(),
    track,
    log,
  });

  const interrupts = createPlanRunInterrupts({
    chats,
    isHome: async (runId) => ((await homeOf(runId)) === undefined ? null : isHome(runId)),
    stackReady: options.stackReady,
    suspended,
    track,
    log,
  });

  function tell(runId: string, stepId: string): void {
    const plan = live(runId)?.plan;
    const index = plan?.nodes.findIndex((node) => node.id === stepId) ?? -1;
    if (!plan || index < 0) return;
    options.notify({ title: plan.title, body: `Step ${index + 1} of ${plan.nodes.length} is starting.` });
  }

  const definition = planRunDefinition({
    suspended,
    step: (runId, index) => live(runId)?.plan.nodes[index] ?? null,
    openSession: steps.openSession,
    notes: (runId, stepId, attempt) => {
      const note = planOfRun(runId)?.plan.run.steps[stepId]?.notes?.[attempt];
      return note ? [note] : [];
    },
    send: steps.send,
    fate: steps.fate,
    tell,
    save: change,
  });

  // ---- the engine

  /** The stored answer to the hold that is open now. */
  function heldAnswer(runId: string): PlanRunState['answer'] | null {
    const run = planOfRun(runId)?.plan.run;
    return run?.hold && run.answer?.holdId === run.hold.id ? run.answer : null;
  }

  const fixedResources: Record<string, () => unknown> = {
    [STACK_RESOURCE]: stackResource(options.stackReady),
    [STEP_PLANS_ON_RESOURCE]: () => (options.flagOn() ? true : null),
  };
  const resources = new Proxy({} as Record<string, () => unknown>, {
    get: (_target, name) => {
      if (typeof name !== 'string') return undefined;
      if (name.startsWith(HOLD_PREFIX)) return () => heldAnswer(name.slice(HOLD_PREFIX.length));
      return fixedResources[name];
    },
  });

  /** The journal's rows of a plan's run, on any stack location. */
  async function rowsOf(runId: string): Promise<RunRow[]> {
    return (await options.store.list({ kind: PLAN_RUN })).filter((row) => inputOf(row)?.runId === runId);
  }

  /** A run that parked: it says what it waits for, or goes on when that came while it was parking. */
  async function parked(runs: Runs, rowId: string): Promise<void> {
    const row = (await runs.get(rowId))?.run;
    const runId = inputOf(row)?.runId;
    if (row?.status !== 'waiting' || !row.waitingFor || !runId || suspended()) return;
    if (resources[row.waitingFor]?.() != null) await runs.nudge(row.waitingFor);
    else if (row.waitingFor === STACK_RESOURCE) change(runId, (run) => ({ ...run, waitingFor: 'stack' }));
  }

  /** A durable run that ended in any way but its own has nothing left to drive the stored one. */
  async function finished(runs: Runs, rowId: string): Promise<void> {
    const runId = inputOf((await runs.get(rowId))?.run)?.runId;
    if (!runId) return;
    updateRun(runId, (run) => (active(run) ? cutShort(run) : run));
    interrupts.settle();
  }

  function onEvent(event: RunEvent): void {
    logRunEvent(event, engine, work, log);
    const { runId } = event;
    if (!runId || !engine || suspended()) return;
    if (event.type === 'run.parked') track(parked(engine, runId), 'parked run');
    if (event.type === 'run.finished') track(finished(engine, runId), 'finished run');
    if (event.type === 'store.write_failed') retryLater(engine);
  }

  /** The journal refused a write, which left the run with nothing driving it. */
  function retryLater(runs: Runs): void {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!suspended()) track(runs.sweep(), 'sweep');
    }, JOURNAL_RETRY_MS);
  }

  /** Stops a durable run, and asks again when it was starting or parking, which a stop can miss. */
  async function endRow(runs: Runs, rowId: string): Promise<void> {
    for (;;) {
      let changed: () => void = () => undefined;
      const next = new Promise<void>((resolve) => (changed = resolve));
      const unsubscribe = runs.subscribe(changed);
      try {
        await runs.stop(rowId);
        const row = (await options.store.get(rowId))?.run;
        if (!row || !isLive(row.status) || suspended()) return;
        await next;
      } finally {
        unsubscribe();
      }
    }
  }

  async function endRows(runId: string): Promise<void> {
    if (!engine) return;
    for (const row of await rowsOf(runId)) if (isLive(row.status)) await endRow(engine, row.id);
  }

  async function startRow(runs: Runs, runId: string, agentSlug: string): Promise<void> {
    homes.set(runId, options.scope());
    await runs.start(PLAN_RUN, { runId, agentSlug } satisfies PlanRunInput, {
      dedupeKey: `plan:${runId}`,
      subjects: [runId],
    });
  }

  /**
   * Settles stored runs against the journal at launch. A crash can come between a write to one and
   * the write to the other, and neither may be left going without the other.
   */
  async function reconcile(runs: Runs): Promise<void> {
    await runs.ready;
    const rows = await options.store.list({ kind: PLAN_RUN });
    for (const row of rows) {
      const runId = inputOf(row)?.runId;
      if (runId) homes.set(runId, row.scope);
      if (isLive(row.status) && !(runId && live(runId))) track(endRow(runs, row.id), 'stop');
    }
    for (const { chatKey, plan } of plansWithRuns()) {
      const { run } = plan;
      const row = rows.find((candidate) => inputOf(candidate)?.runId === run.id);
      if (!active(run) || (row && isLive(row.status)) || suspended()) continue;
      const untouched = !row && !run.sessionId && Object.values(run.steps).every((step) => step.state === 'waiting');
      log('plan run without a journal entry', { runId: run.id, status: row?.status ?? null, startedAgain: untouched });
      if (untouched) await startRow(runs, run.id, chats.agentOf(chatKey)).catch(() => detachRun(run.id));
      else updateRun(run.id, cutShort);
    }
    interrupts.settle();
  }

  function open(): Runs {
    if (engine) return engine;
    const runs = createRuns({
      store: options.store,
      definitions: [definition],
      resources,
      scope: options.scope,
      onEvent,
      ...hostEngineOptions(),
    });
    engine = runs;
    onPlanRunChanged(options.onChanged);
    onPlanChatsDeleted(stopForChats);
    chats.onApprovalsChanged(approvalsChanged);
    options.onFlagChange(() => {
      if (!suspended() && options.flagOn()) track(runs.nudge(STEP_PLANS_ON_RESOURCE), 'nudge');
    });
    watchStackScope(runs, {
      scope: options.scope,
      onStackChange: options.onStackChange,
      suspended,
      track,
      stackReady: options.stackReady,
      afterSweep: () => {
        for (const check of [...scopeListeners]) check();
      },
    });
    options.onStackChange(() => interrupts.settle());
    reconciled = reconcile(runs).catch((error: unknown) => log('plan runs not reconciled', errorIdentity(error)));
    track(reconciled, 'reconcile');
    return runs;
  }

  // ---- what the card asks for

  /** The plan, or why it can't be run. */
  function runnable(sessionId: string, callId: string): string | null {
    if (suspended()) return QUITTING_TEXT;
    if (!options.flagOn()) return 'Step plans are switched off.';
    const view = readStepPlan(sessionId, callId);
    if (!view) return NO_PLAN;
    if (view.state === 'newer') return `A newer version of ${APP_NAME} saved this plan, so it can’t run here.`;
    if (view.plan.run) return 'This plan has already been run.';
    return chats.agentHeld(chats.agentOf(sessionId)) ? 'This chat’s agent is being deleted.' : null;
  }

  const summaryKey = (sessionId: string, callId: string): string => JSON.stringify([sessionId, callId]);

  async function summarise({ sessionId, callId }: SummariseChatPayload): Promise<SummariseChatResult> {
    const refusal = runnable(sessionId, callId);
    if (refusal) return { success: false, error: refusal };
    const key = summaryKey(sessionId, callId);
    summaries.get(key)?.abort();
    const controller = new AbortController();
    summaries.set(key, controller);
    try {
      const result = await chats.summarise(sessionId, controller.signal);
      if (controller.signal.aborted) return { success: false, error: 'The summary was cancelled.' };
      return 'error' in result ? { success: false, error: result.error } : { success: true, summary: result.text };
    } finally {
      if (summaries.get(key) === controller) summaries.delete(key);
    }
  }

  function cancelSummary({ sessionId, callId }: SummariseChatPayload): void {
    summaries.get(summaryKey(sessionId, callId))?.abort();
  }

  async function run({ sessionId, callId, chatSummary }: RunStepPlanPayload): Promise<StepPlanResult> {
    const runs = open();
    await reconciled;
    const summary = typeof chatSummary === 'string' ? chatSummary.trim() : '';
    const refusal =
      runnable(sessionId, callId) ??
      (summary.length > PLAN_CHAT_SUMMARY_MAX ? `The chat summary is over ${PLAN_CHAT_SUMMARY_MAX} characters.` : null);
    const view = readStepPlan(sessionId, callId);
    if (refusal || view?.state !== 'ok') return { success: false, error: refusal ?? NO_PLAN };
    cancelSummary({ sessionId, callId });

    const runId = options.newRunId();
    const steps = Object.fromEntries(view.plan.nodes.map((node) => [node.id, { state: 'waiting' as const }]));
    attachRun(sessionId, callId, { id: runId, status: 'running', sessionId: null, chatSummary: summary, steps });
    try {
      await startRow(runs, runId, chats.agentOf(sessionId));
    } catch (error) {
      log('plan run not started', { runId, ...errorIdentity(error) });
      detachRun(runId);
      return { success: false, error: 'The plan couldn’t be started. Try again.' };
    }
    // Stopped from the card, or its chat deleted, before the journal had a row to stop.
    if (!live(runId)) track(endRows(runId), 'stop');
    return resultOf(runId);
  }

  function answer({ runId, holdId, answer: given }: AnswerPlanHoldPayload): StepPlanResult {
    const stored = live(runId)?.plan.run;
    if (!stored) return { success: false, error: NOT_RUNNING };
    const note = typeof given?.note === 'string' ? given.note.trim() : '';
    if (note.length > PLAN_NOTE_MAX) return { success: false, error: `A note can be at most ${PLAN_NOTE_MAX} characters.` };
    if (given?.choice === 'reply' && !note) return { success: false, error: 'Write a reply first.' };
    const next = given && answerHold(stored, holdId, { choice: given.choice, note });
    if (!next) return { success: false, error: 'The plan is no longer waiting for that answer.' };
    // Not through the engine, which wouldn't act on it for a run of another stack location.
    if (given.choice === 'stop') return stop(runId);
    change(runId, () => next);
    if (engine && !suspended()) track(engine.nudge(holdResource(runId)), 'nudge');
    return resultOf(runId);
  }

  function stop(runId: string): StepPlanResult {
    const found = live(runId);
    if (found) {
      // The stored run first: whatever its last step still says is then ignored.
      updateRun(runId, (stored) => withInterrupt(stored, endRun(stored, 'stopped')));
      log('plan run stopped', { runId });
      track(endRows(runId), 'stop');
      steps.forget(runId);
      interrupts.settle();
    }
    return resultOf(runId);
  }

  /** Chats were deleted: a run of a plan in one of them, or one that runs in one, ends. */
  function stopForChats(sessionIds: string[]): void {
    for (const { chatKey, plan } of plansWithRuns()) {
      const { id, sessionId } = plan.run;
      if (sessionIds.includes(chatKey) || (sessionId && sessionIds.includes(sessionId))) stop(id);
    }
  }

  return {
    open: () => {
      open();
    },
    summarise,
    cancelSummary,
    run,
    answer,
    stop,
    report: steps.report,
    suspendForQuit,
    // The plan's card shows its run, so the run list doesn't.
    progress: () => null,
    // After quit a step may be held forever: only the host's own work is waited for.
    settled: () => (suspended() ? work.settled() : work.settled(engine)),
  };
}
