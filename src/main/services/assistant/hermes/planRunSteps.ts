/**
 * A plan run's side of its chat: creating it, sending each step, working out what became of one that
 * was in flight at a quit, and taking `finish_step`'s reports. Every text goes to the `step-plans`
 * store and none to the log.
 */
import {
  STEP_SUMMARY_MAX,
  type PlanRunState,
  type PlanRunStep,
  type StepReport,
} from '../../../../shared/stepPlans';
import { errorIdentity } from '../../../../shared/utils/errorText';
import type { StepTurnEnd } from './hermesChatSessions';
import type { SessionTranscript } from './hermesGatewaySession';
import { createPlanRunFates } from './planRunFate';
import type { PlanRunDeps, SendResult } from './planRunKind';
import { stepPrompt } from './planRunTurn';
import { planOfRun, plansWithRuns, type PlanWithRun } from './stepPlanStore';

/** What the host asks of the stack and its chats. */
export interface PlanRunChats {
  /** The agent a chat is with. */
  agentOf(sessionId: string): string;
  /** That agent is being deleted. */
  agentHeld(slug: string): boolean;
  summarise(sessionId: string, signal: AbortSignal): Promise<{ text: string } | { error: string }>;
  /** Creates the run's chat and returns its stored id. */
  create(input: { planChatId: string; title: string; signal: AbortSignal }): Promise<string>;
  runTurn(input: {
    sessionId: string;
    text: string;
    signal: AbortSignal;
    onSubmitted(): Promise<void>;
    onHeld(held: boolean): void;
  }): Promise<StepTurnEnd>;
  transcript(sessionId: string): Promise<SessionTranscript | null>;
  /** Stops the turn of a live session, by its runtime id. Rejects when Hermes couldn't be told. */
  interrupt(runtimeId: string): Promise<void>;
  /** Asks for approvals that were waiting before this process connected. */
  replayApprovals(runtimeId: string): Promise<void>;
  approvalWaiting(sessionId: string): boolean;
  onApprovalsChanged(listener: () => void): () => void;
}

/** The step a run has in flight. */
interface Flight {
  stepId: string;
  attempt: number;
  /** Hermes accepted the prompt. */
  submitted: boolean;
}

function withStep(run: PlanRunState, stepId: string, change: (entry: PlanRunStep) => PlanRunStep): PlanRunState {
  const entry = run.steps[stepId];
  return entry ? { ...run, steps: { ...run.steps, [stepId]: change(entry) } } : run;
}

/** `run` with one mark taken off. */
export function without<K extends 'cutOff' | 'waitingFor'>(run: PlanRunState, key: K): Omit<PlanRunState, K> {
  const { [key]: _gone, ...rest } = run;
  return rest;
}

/** The step's entry with what a report said, over what an earlier report of the same try said. */
function reportedStep(entry: PlanRunStep, report: StepReport): PlanRunStep {
  const { question: _question, ...rest } = entry;
  const { summary, outcome, question } = report;
  return { ...rest, summary, reported: outcome, ...(question ? { question } : {}) };
}

export interface PlanRunStepsOptions {
  chats: PlanRunChats;
  /** The run's plan while the run is going; null once it has ended. */
  live(runId: string): PlanWithRun | null;
  /** Changes the stored run, unless it has ended. */
  change(runId: string, apply: (run: PlanRunState) => PlanRunState): void;
  /** Resolves once Boundary is on the run's stack location; rejects when `signal` aborts. */
  atHome(runId: string, signal: AbortSignal): Promise<void>;
  /** Boundary is on the run's stack location. */
  isHome(runId: string): boolean;
  /** Quit's teardown has begun, so how a turn ends says nothing about its step. */
  suspended(): boolean;
  /** This quit is stopping the stack. */
  stackStopping(): boolean;
  track(work: Promise<unknown>, what: string): void;
  log(message: string, data?: Record<string, unknown>): void;
}

export interface PlanRunSteps extends Pick<PlanRunDeps, 'openSession' | 'send' | 'fate'> {
  /** `finish_step`'s report. The message says what the agent should have named. */
  report(report: StepReport): { ok: true } | { ok: false; message: string };
  /** Notes each turn that a quit is about to cut off. */
  noteCutOffs(): void;
  /** The run was stopped: nothing of it is in flight. */
  forget(runId: string): void;
}

export function createPlanRunSteps(options: PlanRunStepsOptions): PlanRunSteps {
  const { chats, live, change, atHome, isHome, suspended, track, log } = options;
  const fates = createPlanRunFates();
  const flights = new Map<string, Flight>();

  function noteCutOff(runId: string, { stepId, attempt, submitted }: Flight): void {
    // Quitting stops the stack Boundary is on, and no other.
    if (!submitted || !isHome(runId)) return;
    change(runId, (run) => (run.steps[stepId]?.reported ? run : { ...run, cutOff: { stepId, attempt } }));
  }

  async function openSession(runId: string, signal: AbortSignal): Promise<string> {
    await atHome(runId, signal);
    const found = live(runId);
    if (!found) throw new Error('The run has ended.');
    if (found.plan.run.sessionId) return found.plan.run.sessionId;
    let abandon: () => void = () => undefined;
    try {
      const sessionId = await Promise.race([
        chats.create({ planChatId: found.chatKey, title: found.plan.title, signal }),
        new Promise<never>((_resolve, reject) => {
          abandon = () => reject(new Error('The plan was stopped.'));
          signal.addEventListener('abort', abandon, { once: true });
        }),
      ]);
      change(runId, (run) => ({ ...run, sessionId }));
      return sessionId;
    } catch (error) {
      // Its name and code only: Hermes's message can quote the title.
      if (!signal.aborted) log('run chat not created', { runId, ...errorIdentity(error) });
      throw error;
    } finally {
      signal.removeEventListener('abort', abandon);
    }
  }

  /** The outcome reported for this try. One of an earlier try stays stored until the next is sent. */
  function reportedFor(runId: string, stepId: string, attempt: number): PlanRunStep['reported'] {
    const entry = planOfRun(runId)?.plan.run.steps[stepId];
    return entry?.attempt === attempt ? entry.reported : undefined;
  }

  /** What the turn's end means for the step, with its text stored. A report decides, however the turn ended. */
  function settleTurn(runId: string, stepId: string, attempt: number, end: StepTurnEnd): SendResult {
    // Its chat may still have the turn going, and the next step waits for that.
    if (end.end === 'unknown') return { outcome: 'unknown' };
    const reported = reportedFor(runId, stepId, attempt);
    if (reported) return { outcome: reported };
    if (end.end === 'stopped') return { outcome: 'stopped' };
    if (end.end === 'failed') {
      change(runId, (run) => withStep(run, stepId, (entry) => ({ ...entry, error: end.error })));
      return { outcome: 'error' };
    }
    noteReply(runId, stepId, end.text);
    return { outcome: 'unreported' };
  }

  function noteReply(runId: string, stepId: string, text: string): void {
    const summary = text.trim().slice(0, STEP_SUMMARY_MAX);
    change(runId, (run) => withStep(run, stepId, (entry) => ({ ...entry, summary })));
  }

  const send: PlanRunSteps['send'] = async (input, signal, onSubmitted) => {
    const { runId, stepId, attempt, notes, interrupted } = input;
    await atHome(runId, signal);
    const found = live(runId);
    const step = found?.plan.nodes.find((node) => node.id === stepId);
    if (!found?.plan.run.sessionId || !step) return { outcome: 'stopped' };
    const { plan } = found;
    fates.forget(runId);
    change(runId, (run) => without(run, 'cutOff'));
    const flight: Flight = { stepId, attempt, submitted: false };
    /** The turn may still be going, so it stays in flight until `fate` says. */
    let lost = false;
    flights.set(runId, flight);
    try {
      const end = await chats.runTurn({
        sessionId: found.plan.run.sessionId,
        text: stepPrompt({
          runId,
          step,
          attempt,
          notes,
          ...(plan.run.briefed ? {} : { first: { plan, chatSummary: plan.run.chatSummary } }),
          ...(interrupted ? { interrupted: true as const } : {}),
        }),
        signal,
        onSubmitted: async () => {
          flight.submitted = true;
          change(runId, (run) => ({ ...run, briefed: true }));
          // Accepted while the quit was already under way.
          if (options.stackStopping()) noteCutOff(runId, flight);
          await onSubmitted();
        },
        onHeld: (held) => {
          if (suspended()) return;
          change(runId, (run) => {
            if (held) return { ...run, waitingFor: 'model' };
            return run.waitingFor === 'model' ? without(run, 'waitingFor') : run;
          });
        },
      });
      if (end.end === 'unknown') {
        lost = true;
        flight.submitted = true;
      }
      // A turn that ends during the teardown may have been cut off by it. The next launch reads how it ended.
      if (suspended()) {
        if (lost && options.stackStopping()) noteCutOff(runId, flight);
        // It finished before the stack stopped, so the quit didn't cut it off after all.
        if (end.end === 'finished') change(runId, (run) => without(run, 'cutOff'));
        return { outcome: 'stopped' };
      }
      const result = settleTurn(runId, stepId, attempt, end);
      log('plan step ended', { runId, stepId, attempt, turn: end.end, outcome: result.outcome });
      return result;
    } finally {
      if (!lost && flights.get(runId) === flight) flights.delete(runId);
    }
  };

  const fate: PlanRunSteps['fate'] = async (runId, stepId, attempt, signal) => {
    await atHome(runId, signal);
    const run = live(runId)?.plan.run;
    // Ended meanwhile: the engine's run is about to be stopped.
    if (!run?.sessionId) return { kind: 'going' };
    const transcript = await chats.transcript(run.sessionId);
    const cutOff = run.cutOff?.stepId === stepId && run.cutOff.attempt === attempt;
    const answer = fates.read({ runId, stepId, attempt, cutOff }, transcript);
    // Read from another stack after a switch, it says nothing about this run.
    if (signal.aborted || suspended() || !isHome(runId)) return { kind: 'going' };
    if (answer.outlivedQuit) change(runId, (current) => without(current, 'cutOff'));

    // One Boundary took, which the transcript may lack after a quit that stopped the stack.
    const reported = reportedFor(runId, stepId, attempt);
    let found = answer.fate;
    if (reported && !transcript?.running) {
      const { summary = '', question } = planOfRun(runId)?.plan.run.steps[stepId] ?? {};
      found = { kind: 'reported', report: { runId, stepId, summary, outcome: reported, ...(question ? { question } : {}) } };
    }
    if (found.kind === 'going') {
      flights.set(runId, { stepId, attempt, submitted: answer.sent });
      if (transcript) track(chats.replayApprovals(transcript.runtimeId).catch((): void => undefined), 'approvals');
      return found;
    }
    flights.delete(runId);
    if (found.kind === 'reported') {
      const { report } = found;
      change(runId, (current) => withStep(current, stepId, (step) => reportedStep(step, report)));
    } else if (found.kind === 'ended') {
      noteReply(runId, stepId, found.text);
    } else if (found.kind === 'not-sent' && !answer.briefed) {
      change(runId, ({ briefed: _briefed, ...current }) => current);
    }
    log('plan step settled', { runId, stepId, attempt, fate: found.kind });
    return found;
  };

  function report(given: StepReport): { ok: true } | { ok: false; message: string } {
    const inFlight = plansWithRuns().flatMap(({ plan: { run: stored } }) =>
      stored.status === 'running' && flights.get(stored.id)?.submitted !== false
        ? Object.entries(stored.steps).flatMap(([stepId, step]) => (step.state === 'running' ? [{ runId: stored.id, stepId }] : []))
        : []
    );
    if (!inFlight.some(({ runId, stepId }) => runId === given.runId && stepId === given.stepId)) {
      if (inFlight.length === 0) return { ok: false, message: 'No plan step is running.' };
      const ids = inFlight.map(({ runId, stepId }) => `run_id "${runId}", step_id "${stepId}"`).join('; ');
      return { ok: false, message: `That isn't the step in progress. In progress: ${ids}.` };
    }
    // Taken after quit began too, so the next launch knows how the step went.
    change(given.runId, (stored) => {
      const next = withStep(stored, given.stepId, (step) => reportedStep(step, given));
      return next.cutOff?.stepId === given.stepId ? without(next, 'cutOff') : next;
    });
    log('plan step reported', { runId: given.runId, stepId: given.stepId, outcome: given.outcome });
    return { ok: true };
  }

  return {
    openSession,
    send,
    fate,
    report,
    noteCutOffs: () => {
      for (const [runId, flight] of flights) noteCutOff(runId, flight);
    },
    forget: (runId) => {
      flights.delete(runId);
      fates.forget(runId);
    },
  };
}
