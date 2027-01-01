import { reportOf, type PlanStep, type StepReport, type StoredPlan } from '../../../../shared/stepPlans';
import type { TranscriptRow } from './hermesTranscriptMap';

/**
 * A plan run's step: the prompt it is sent as, and what its chat's transcript says became of it.
 * No rule of the plan goes into a prompt (ADR 0086 decision 1).
 */

const INTERRUPTED =
  'This step was interrupted. Some of it may already be done. Check before repeating anything, then finish it.';

/** The line that ends a step's prompt, by which its turn is found in the transcript. */
export function promptMark(runId: string, stepId: string, attempt: number): string {
  return `run ${runId}, step ${stepId}, try ${attempt}`;
}

export function stepPrompt(input: {
  runId: string;
  step: PlanStep;
  /** Which send of this step this is, from 1. */
  attempt: number;
  /** Given with a hold's answer; the step's own note is added here. */
  notes: string[];
  /** The run's first step carries the plan and what was said before it. */
  first?: { plan: StoredPlan; chatSummary: string };
  interrupted?: true;
}): string {
  const { runId, step, attempt, first } = input;
  const notes = [...new Set([step.note, ...input.notes].filter((note): note is string => Boolean(note)))];
  const parts: string[] = [];
  if (first) {
    parts.push('You are working through a plan the user approved, one step at a time. Do only the step given below.');
    const titles = first.plan.nodes.map((node, index) => `${index + 1}. ${node.title}`);
    parts.push([`Plan: ${first.plan.title}`, ...titles].join('\n'));
    if (first.chatSummary.trim()) {
      parts.push(`Summary of the chat the plan came from:\n${first.chatSummary.trim()}`);
    }
  } else {
    parts.push('Here is the next step of the plan. Do only this step.');
  }
  parts.push([`Step: ${step.title}`, step.detail].filter(Boolean).join('\n'));
  for (const note of notes) parts.push(`Note from the user: ${note}`);
  if (input.interrupted) parts.push(INTERRUPTED);
  parts.push(
    `When the step is done, or you can't do it, call finish_step once with run_id "${runId}", ` +
      `step_id "${step.id}", a short summary, and the outcome: done, blocked (with your question) or failed.`
  );
  parts.push(promptMark(runId, step.id, attempt));
  return parts.join('\n\n');
}

export type StepFate =
  | { kind: 'reported'; report: StepReport }
  /** The turn ended with no report. */
  | { kind: 'ended'; text: string }
  /** Running, or Hermes is continuing it. */
  | { kind: 'going' }
  /** `noReply`: nothing marks the turn as cut off; it only has no reply. */
  | { kind: 'cut-off'; noReply?: true }
  | { kind: 'not-sent' };

function rowText(row: TranscriptRow): string {
  return row.text ?? row.content ?? '';
}

/** What became of the send that `promptMark` names, read from the rows after it. */
export function stepFate(input: {
  rows: TranscriptRow[];
  runId: string;
  stepId: string;
  promptMark: string;
  running: boolean;
  autoContinue: boolean;
  /** Boundary stopped the stack while this step was in flight. */
  quitDuringStep: boolean;
}): StepFate {
  const { rows, runId, stepId } = input;
  let asked = -1;
  rows.forEach((row, index) => {
    if (row.role === 'user' && rowText(row).includes(input.promptMark)) asked = index;
  });
  const after = asked < 0 ? [] : rows.slice(asked + 1);
  // The last one counts, as it does while Boundary is open to take them.
  const report = after
    .map((row) => (row.role === 'tool' ? reportOf(row.name, row.args) : null))
    .findLast((made) => made?.runId === runId && made.stepId === stepId);
  if (report) return { kind: 'reported', report };
  if (input.running || input.autoContinue) return { kind: 'going' };
  if (asked < 0) return { kind: 'not-sent' };
  // How the step's turn ended is read up to what the user said next; a continuation's row holds
  // the mark, so it is never that.
  const theirs = after.findIndex((row) => row.role === 'user');
  const own = theirs < 0 ? after : after.slice(0, theirs);
  if (input.quitDuringStep || own.some((row) => row.display_metadata?.interrupted === true)) {
    return { kind: 'cut-off' };
  }
  const last = own.at(-1);
  const text = last?.role === 'assistant' ? rowText(last) : '';
  return text.trim() ? { kind: 'ended', text } : { kind: 'cut-off', noReply: true };
}
