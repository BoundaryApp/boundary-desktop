/**
 * A step plan's run as a durable run (ADR 0085, 0086): kind `plan.run`. `steps` journals the plan's
 * step ids and `session` creates the run's chat. Then, for step `s2`: `start:s2` reads its rules,
 * `tell:s2` notifies, `send:s2:<try>` sends it and waits for its turn to end, `finish:s2:<try>`
 * reads what its end calls for, `answer:s2:<n>` waits for the user on the step's nth hold, and
 * `skip:s2` marks a step the user skipped at a hold. `end` closes the run.
 *
 * Kind, step keys and inputs are journal format: changing them needs a new definition `version`.
 * No journaled value holds plan text, a summary, a note or a question; those stay in the
 * `step-plans` store. A replay runs the code between steps again, so that code neither reads nor
 * saves: every branch comes from a journaled result, and every save is inside a step.
 *
 * Who writes what to the stored run: the definition writes step states, `unreported`, holds, the
 * run's status, and clears what an answer or a new try makes stale. The host writes `sessionId` in
 * `openSession`, a step's `summary`, `question` and `error` in `send` and `fate`, `answer` and its
 * note (`answerHold`), and `waitingFor`.
 */
import type { ReconcileAnswer, RunContext, RunDefinition, StepScope } from 'durable-runs';
import {
  endRun,
  isKnownRule,
  type HoldChoice,
  type HoldKind,
  type PlanHold,
  type PlanRunState,
  type PlanRunStep,
  type PlanStep,
  type StepOutcome,
} from '../../../../shared/stepPlans';
import { isRecord } from '../../../../shared/utils/isRecord';
import { guardedBy } from '../../runs/runHostKit';
import type { StepFate } from './planRunTurn';

export const PLAN_RUN = 'plan.run';

/** There while the stack is up. */
export const STACK_RESOURCE = 'stack';
/** There while the step plans flag is on: turning it off pauses a run before its next step. */
export const STEP_PLANS_ON_RESOURCE = 'step-plans-on';
/** The stored answer to the hold that is open now, as `PlanRunState.answer`; null while there is none. */
export const holdResource = (runId: string): string => `plan-hold:${runId}`;

/** How long to wait before asking again about a step that was in flight when Boundary quit. */
export const FATE_POLL_MS = 5_000;

export interface PlanRunInput {
  runId: string;
  agentSlug: string;
}

export type PlanRunOutput = { ended: 'done' | 'stopped' };

/** The turn was lost: only its chat can say what became of it. Never journaled. */
export type SendResult = StepResult | { outcome: 'unknown' };

/** `error`: the turn failed. `stopped`: the user stopped it in the run's chat. `interrupted`: it was cut off. */
export type StepResult = { outcome: StepOutcome | 'unreported' | 'error' | 'stopped' | 'interrupted' };

export interface PlanRunDeps {
  /**
   * True once quit began: quit may stop the stack, so what a step sees after that is teardown. Such
   * a step never returns, and is settled on the next launch.
   */
  suspended(): boolean;
  /** The step as the user has it now; null past the end of the plan, or once the plan is gone. */
  step(runId: string, index: number): PlanStep | null;
  /** Creates the run's chat and stores its id before it returns, or returns the one made earlier. */
  openSession(runId: string, signal: AbortSignal): Promise<string>;
  /** The notes stored for one try of a step. */
  notes(runId: string, stepId: string, attempt: number): string[];
  /**
   * Sends the step and resolves when its turn has ended. Calls `onSubmitted` as soon as Hermes
   * accepts the prompt. Writes the step's summary, question or error to the store before it returns.
   * `unknown` when Hermes or the connection went away, or went quiet, before the turn's end came.
   */
  send(
    input: { runId: string; stepId: string; attempt: number; notes: string[]; interrupted: boolean },
    signal: AbortSignal,
    onSubmitted: () => Promise<void>
  ): Promise<SendResult>;
  /**
   * What became of a step that was in flight at a quit or a crash, or whose turn was lost. On
   * `reported` and `ended` it writes to the store what `send` would have. Asked again when it throws.
   */
  fate(runId: string, stepId: string, attempt: number, signal: AbortSignal): Promise<StepFate>;
  /** Notifies the user that the step is starting. */
  tell(runId: string, stepId: string): void;
  /** Applies a change to the stored run. A run that resumes can apply the same change again. */
  save(runId: string, change: (run: PlanRunState) => PlanRunState): void;
}

type StartResult = { skip: boolean; hold: HoldKind | null; tell: boolean };
type FinishResult = { hold: HoldKind | null };

const REPEAT = { onResume: 'repeat' } as const;
/** A cut-off notification counts as sent: missing one is better than sending two. */
const AT_MOST_ONCE = {
  onResume: { reconcile: async (): Promise<ReconcileAnswer<true>> => ({ happened: true, result: true }) },
};

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

function withStep(run: PlanRunState, stepId: string, change: (entry: PlanRunStep) => PlanRunStep): PlanRunState {
  return { ...run, steps: { ...run.steps, [stepId]: change(run.steps[stepId] ?? { state: 'waiting' }) } };
}

/** The run going on from a hold whose answer is journaled. */
function released(run: PlanRunState): PlanRunState {
  const { hold: _hold, answer: _answer, ...rest } = run;
  return { ...rest, status: 'running' };
}

function notWaiting(run: PlanRunState): PlanRunState {
  const { waitingFor: _waitingFor, ...rest } = run;
  return rest;
}

function holdText(kind: HoldKind, entry: PlanRunStep | undefined): string | undefined {
  if (kind === 'blocked') return entry?.question ?? entry?.summary;
  if (kind === 'failed') return entry?.error ?? entry?.summary;
  if (kind === 'after_step' || kind === 'criteria') return entry?.summary;
  return undefined;
}

/** The run held, unless this hold already has its answer. */
function held(run: PlanRunState, hold: PlanHold): PlanRunState {
  if (run.answer?.holdId === hold.id) return run;
  const text = holdText(hold.kind, run.steps[hold.stepId]);
  return { ...notWaiting(released(run)), status: 'held', hold: text ? { ...hold, text } : hold };
}

const hasRule = (step: PlanStep | null, point: string, kind: string): boolean =>
  Boolean(step?.rules.some((rule) => rule.point === point && rule.kind === kind));

function startOf(step: PlanStep | null): StartResult {
  // A plan that is gone has nothing left to send.
  if (!step || step.skip) return { skip: true, hold: null, tell: false };
  if (!step.rules.every(isKnownRule)) return { skip: false, hold: 'unknown_rule', tell: false };
  if (hasRule(step, 'before_start', 'check_with_me')) return { skip: false, hold: 'before_step', tell: false };
  return { skip: false, hold: null, tell: hasRule(step, 'before_start', 'tell_me') };
}

function finishHold(outcome: StepResult['outcome'], step: PlanStep | null): HoldKind | null {
  switch (outcome) {
    case 'blocked':
    case 'interrupted':
      return outcome;
    case 'failed':
    case 'error':
    case 'stopped':
      return 'failed';
    case 'done':
    case 'unreported':
      if (hasRule(step, 'after_finish', 'success_criteria')) return 'criteria';
      return hasRule(step, 'after_finish', 'show_result') ? 'after_step' : null;
  }
}

function finished(entry: PlanRunStep, outcome: StepResult['outcome']): PlanRunStep {
  if (outcome === 'unreported') return { ...entry, state: 'done', unreported: true };
  if (outcome === 'done') return { ...entry, state: 'done' };
  // A blocked step isn't over: the reply goes on with it.
  return outcome === 'blocked' ? entry : { ...entry, state: 'failed' };
}

export function planRunDefinition(deps: PlanRunDeps): RunDefinition<PlanRunInput, PlanRunOutput> {
  const guarded = guardedBy(deps.suspended);

  /**
   * Waits inside a step, so a replay doesn't wait again for steps that are done, and a hold can be
   * answered with **Stop plan** while the stack is down or the flag is off.
   */
  async function untilReady(ctx: RunContext): Promise<void> {
    await guarded(() => ctx.need(STEP_PLANS_ON_RESOURCE));
    await guarded(() => ctx.need(STACK_RESOURCE));
  }

  async function runStep(ctx: RunContext, runId: string, index: number, stepId: string): Promise<'next' | 'stop'> {
    let holds = 0;

    const ask = (kind: HoldKind, attempt: number, nextAttempt: number): Promise<HoldChoice> => {
      holds += 1;
      const hold: PlanHold = { id: `${stepId}:${attempt}:${kind}`, stepId, kind, nextAttempt };
      return ctx.step<HoldChoice>(`answer:${stepId}:${holds}`, REPEAT, () =>
        guarded(async () => {
          deps.save(runId, (run) => held(run, hold));
          const answer = await ctx.need<NonNullable<PlanRunState['answer']>>(holdResource(runId));
          return answer.choice;
        })
      );
    };

    const skip = (): Promise<true> =>
      ctx.step<true>(`skip:${stepId}`, REPEAT, () =>
        guarded(() => {
          deps.save(runId, (run) => withStep(released(run), stepId, (entry) => ({ ...entry, state: 'skipped' })));
          return true as const;
        })
      );

    const send = (attempt: number, interrupted: boolean): Promise<StepResult> =>
      ctx.step<StepResult>(
        `send:${stepId}:${attempt}`,
        { onResume: { reconcile: (_checkpoints, again) => reconcileSend(again, runId, stepId, attempt) } },
        (scope) =>
          guarded(async () => {
            deps.save(runId, released);
            for (let sends = 1; ; sends += 1) {
              const sent = await sendOnce(scope, attempt, interrupted);
              if (sent.outcome !== 'unknown') return sent;
              // Parks the run while the stack is down; it is then settled as after a quit.
              const settled = await settleSend(ctx, runId, stepId, attempt);
              if (settled) return settled;
              // The prompt never arrived. Lost twice, the user decides.
              if (sends === 2) return { outcome: 'error' };
            }
          })
      );

    /** One send of a try, once the flag is on and the stack is up. */
    const sendOnce = async (scope: StepScope, attempt: number, interrupted: boolean): Promise<SendResult> => {
      await untilReady(ctx);
      // What an earlier try left would read as this one's.
      deps.save(runId, (run) =>
        withStep(notWaiting(run), stepId, ({ notes }) => ({ state: 'running', attempt, ...(notes ? { notes } : {}) }))
      );
      // Hermes took this try's prompt once and its transcript lacks it. Most likely it was queued
      // behind another turn and dropped; the wording is for the case where some of it was done.
      const accepted = scope.checkpoints.some((fact) => isRecord(fact) && fact.sent === true);
      const input = {
        runId,
        stepId,
        attempt,
        notes: deps.notes(runId, stepId, attempt),
        interrupted: interrupted || accepted,
      };
      let journalFailed = false;
      const onSubmitted = async (): Promise<void> => {
        try {
          await scope.checkpoint({ sent: true });
        } catch (error) {
          journalFailed = true;
          throw error;
        }
      };
      try {
        const result = await deps.send(input, scope.signal, onSubmitted);
        // Projected, so nothing else a result carries reaches the journal.
        return { outcome: result.outcome } as SendResult;
      } catch (error) {
        // With no journal to write to, the turn may still be going: the next launch settles it.
        if (journalFailed) throw error;
        // A throw would fail the whole run. Held as a failed step, the user can try again.
        if (!scope.signal.aborted) return { outcome: 'error' };
      }
      // Not the send's own error: a step's error is journaled, and that one can quote the user's text.
      throw new Error('The step was stopped.');
    };

    const start = await ctx.step<StartResult>(`start:${stepId}`, REPEAT, () =>
      guarded(async () => {
        deps.save(runId, released);
        await untilReady(ctx);
        const result = startOf(deps.step(runId, index));
        deps.save(runId, (run) =>
          withStep(notWaiting(run), stepId, (entry) =>
            result.skip ? { ...entry, state: 'skipped' } : { ...entry, startRead: true }
          )
        );
        return result;
      })
    );
    if (start.skip) return 'next';
    if (start.hold) {
      const choice = await ask(start.hold, 1, 1);
      if (choice === 'stop') return 'stop';
      if (choice === 'skip') {
        await skip();
        return 'next';
      }
    }
    if (start.tell) {
      await ctx.step<true>(`tell:${stepId}`, AT_MOST_ONCE, () =>
        guarded(() => {
          try {
            deps.tell(runId, stepId);
          } catch {
            // A plan doesn't fail for want of a notification.
          }
          return true as const;
        })
      );
    }

    let interrupted = false;
    /** The step had its one automatic try after a cut-off, since the user last asked for another. */
    let resent = false;
    for (let attempt = 1; ; attempt += 1) {
      const { outcome } = await send(attempt, interrupted);
      interrupted = outcome === 'interrupted';
      if (interrupted && !resent) {
        resent = true;
        continue;
      }
      const { hold } = await ctx.step<FinishResult>(`finish:${stepId}:${attempt}`, REPEAT, () =>
        guarded(() => {
          deps.save(runId, (run) => withStep(notWaiting(run), stepId, (entry) => finished(entry, outcome)));
          return { hold: finishHold(outcome, deps.step(runId, index)) };
        })
      );
      if (!hold) return 'next';
      const choice = await ask(hold, attempt, attempt + 1);
      if (choice === 'stop') return 'stop';
      if (choice === 'go') return 'next';
      if (choice === 'skip') {
        await skip();
        return 'next';
      }
      if (hold === 'interrupted') resent = false;
    }
  }

  async function reconcileSend(
    ctx: RunContext,
    runId: string,
    stepId: string,
    attempt: number
  ): Promise<ReconcileAnswer<StepResult>> {
    const result = await settleSend(ctx, runId, stepId, attempt);
    return result ? { happened: true, result } : { happened: false };
  }

  /** Works out what became of a send whose end wasn't seen, waiting while its turn is still going. Null: it never arrived. */
  async function settleSend(
    ctx: RunContext,
    runId: string,
    stepId: string,
    attempt: number
  ): Promise<StepResult | null> {
    for (;;) {
      // Ends the wait when the plan is stopped, too: `need` throws then.
      await guarded(() => ctx.need(STACK_RESOURCE));
      deps.save(runId, notWaiting);
      let fate: StepFate;
      try {
        fate = await guarded(() => deps.fate(runId, stepId, attempt, ctx.signal));
      } catch {
        // The gateway may be away, and a reconcile that throws fails the run.
        fate = { kind: 'going' };
      }
      switch (fate.kind) {
        case 'reported':
          return { outcome: fate.report.outcome };
        case 'ended':
          return { outcome: 'unreported' };
        case 'cut-off':
          return { outcome: 'interrupted' };
        case 'not-sent':
          return null;
        case 'going':
          await guarded(() => pause(FATE_POLL_MS, ctx.signal));
      }
    }
  }

  return {
    kind: PLAN_RUN,
    version: 1,
    run: async (ctx, { runId }): Promise<PlanRunOutput> => {
      const stepIds = await ctx.step<string[]>('steps', REPEAT, () =>
        guarded(() => {
          const ids: string[] = [];
          for (let step = deps.step(runId, 0); step; step = deps.step(runId, ids.length)) ids.push(step.id);
          return ids;
        })
      );
      await ctx.step<{ sessionId: string }>('session', { ...REPEAT, retry: { attempts: 3, backoffMs: 1_000 } }, (scope) =>
        guarded(async () => {
          await untilReady(ctx);
          deps.save(runId, notWaiting);
          try {
            return { sessionId: await deps.openSession(runId, scope.signal) };
          } catch {
            // Journaled, and Hermes's own message can quote the chat's title, which is the plan's.
            throw new Error('The run’s chat could not be created.');
          }
        })
      );

      let ended: PlanRunOutput['ended'] = 'done';
      for (const [index, stepId] of stepIds.entries()) {
        if ((await runStep(ctx, runId, index, stepId)) === 'stop') {
          ended = 'stopped';
          break;
        }
      }
      return ctx.step<PlanRunOutput>('end', REPEAT, () =>
        guarded(() => {
          deps.save(runId, (run) => endRun(run, ended));
          return { ended };
        })
      );
    },
  };
}
