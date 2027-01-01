import type { SessionTranscript } from './hermesGatewaySession';
import { promptMark, stepFate, type StepFate } from './planRunTurn';

/**
 * What became of a plan step that was in flight when Boundary quit or crashed, asked until it is
 * known. Hermes continues a turn its own crash cut off, says so once (`auto_continue`), and can take
 * two minutes to start it. In that time the turn looks cut off, and sending the step again would do
 * it twice, so a step that may be continued counts as going until the wait is over.
 */

/** Longer than Hermes waits for the agent of a turn it continues (120 s, `session_auto_continue.py`). */
export const CONTINUE_WAIT_MS = 130_000;

export interface FateQuestion {
  runId: string;
  stepId: string;
  attempt: number;
  /** A quit that stopped the stack cut this try off. */
  cutOff: boolean;
}

export interface FateAnswer {
  fate: StepFate;
  /** The try's prompt is in the chat. */
  sent: boolean;
  /** The turn, or the stack it ran on, went on after the quit, so `cutOff` doesn't say how it ended. */
  outlivedQuit: boolean;
  /** The chat was given the run's first prompt, which carries the plan. */
  briefed: boolean;
}

/** What earlier looks at one try saw. */
interface Watch {
  since: number;
  continuedAt: number | null;
  /** Rows that hold the try's prompt; a continuation adds one. */
  marked: number;
  ran: boolean;
}

export interface PlanRunFates {
  /** `transcript` is null when Hermes has no such session: nothing was ever sent to it. */
  read(question: FateQuestion, transcript: SessionTranscript | null): FateAnswer;
  /** Drops what was seen of a run's steps. */
  forget(runId: string): void;
}

export function createPlanRunFates(now: () => number = Date.now): PlanRunFates {
  const watches = new Map<string, Watch>();

  return {
    read({ runId, stepId, attempt, cutOff }, transcript) {
      if (!transcript) return { fate: { kind: 'not-sent' }, sent: false, outlivedQuit: false, briefed: false };
      const { rows, running, continuedAt, liveBefore } = transcript;
      const mark = promptMark(runId, stepId, attempt);
      const asked = rows.filter((row) => row.role === 'user').map((row) => row.text ?? row.content ?? '');
      const marked = asked.filter((text) => text.includes(mark)).length;

      const key = `${runId}:${stepId}:${attempt}`;
      let watch = watches.get(key);
      // A second crash of Hermes's schedules another continuation, which is waited for afresh.
      if (!watch || watch.continuedAt !== continuedAt) {
        watch = { since: watch?.since ?? now(), continuedAt, marked, ran: false };
        watches.set(key, watch);
      }
      // A turn running after a later message is the user's, not the step's.
      if (running && asked.at(-1)?.includes(mark)) watch.ran = true;
      const wentOn = watch.ran || marked > watch.marked;
      // A stack that stopped has no live sessions until a resume opens them.
      const outlivedQuit = wentOn || liveBefore;
      const continuing = continuedAt !== null && !wentOn && now() - continuedAt < CONTINUE_WAIT_MS;

      let fate = stepFate({
        rows,
        runId,
        stepId,
        promptMark: mark,
        running,
        autoContinue: continuing,
        quitDuringStep: cutOff && !outlivedQuit,
      });
      if (fate.kind === 'reported' && running) {
        // The next step waits for the turn's end, and the turn can report again.
        fate = { kind: 'going' };
      } else if (fate.kind === 'cut-off' && fate.noReply && liveBefore && now() - watch.since < CONTINUE_WAIT_MS) {
        // The one answer that names a continuation may have gone to an earlier Boundary.
        fate = { kind: 'going' };
      }
      return { fate, sent: marked > 0, outlivedQuit, briefed: asked.some((text) => text.includes(`run ${runId}, step `)) };
    },

    forget(runId) {
      for (const key of [...watches.keys()]) if (key.startsWith(`${runId}:`)) watches.delete(key);
    },
  };
}
