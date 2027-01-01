import React, { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import { FormError } from '@boundaryapp/ui/alert';
import { InlineConfirm } from '@boundaryapp/ui/inline-confirm';
import { Textarea } from '@boundaryapp/ui/textarea';
import { useSheetAction } from '@boundaryapp/ui/use-sheet-action';
import { APP_NAME } from '../../../shared/buildIdentity';
import {
  criteriaOf,
  HOLD_CHOICES,
  isKnownRule,
  PLAN_CHAT_SUMMARY_MAX,
  PLAN_NOTE_MAX,
  type HoldChoice,
  type HoldKind,
  type PlanHold,
  type PlanRunState,
  type PlanStep,
  type PlanView,
  type StepPlanResult,
} from '../../../shared/stepPlans';

// A plan run as its card shows it (step plans spec Phase 3): the start panel, each step's state,
// the holds and the foot. The hold block stands alone because the run page will take it over.

const RUNS_HERE = `Runs while ${APP_NAME} is open. Quitting or sleeping this Mac pauses it.`;

const WAITING: Record<NonNullable<PlanRunState['waitingFor']>, string> = {
  model: 'Waiting for the model',
  approval: 'Waiting for your approval',
  stack: 'Waiting for the agent stack',
};

export const isUnderWay = (run: PlanRunState): boolean => run.status === 'running' || run.status === 'held';

export function runLabel(run: PlanRunState): string {
  if (run.status === 'done') return 'Done';
  if (run.status === 'stopped') return 'Stopped';
  if (run.waitingFor) return WAITING[run.waitingFor];
  return run.status === 'held' ? 'Waiting for you' : 'Running';
}

/** How a step stands in a run. `tone` colours its number. */
export function stepStatus(run: PlanRunState, step: PlanStep): { label: string; tone: string } {
  const state = run.steps[step.id]?.state ?? 'waiting';
  if (run.hold?.stepId === step.id) return { label: 'Needs you', tone: 'held' };
  if (state === 'done') return { label: 'Done', tone: 'done' };
  if (state === 'failed') return { label: 'Failed', tone: 'failed' };
  if (state === 'running') return { label: run.waitingFor ? 'Waiting' : 'Working', tone: 'running' };
  if (state === 'skipped' || (step.skip && !run.steps[step.id]?.startRead)) return { label: 'Skipped', tone: 'skipped' };
  return { label: isUnderWay(run) ? 'Waiting' : 'Not run', tone: 'waiting' };
}

/** What a step came to, under its row. A step that is held shows its text in the hold instead. */
export const StepResultText: React.FC<{ run: PlanRunState; stepId: string }> = ({ run, stepId }) => {
  const entry = run.steps[stepId];
  if (!entry) return null;
  const held = run.hold?.stepId === stepId;
  const text = entry.state === 'failed' ? (entry.error ?? entry.summary) : entry.state === 'done' ? entry.summary : undefined;
  return (
    <>
      {!held && text ? <p className="wb-plan-kept">{text}</p> : null}
      {entry.unreported ? <p className="wb-plan-kept">Finished without a report.</p> : null}
    </>
  );
};

/** **Stop plan**, which asks before it stops. */
const StopPlan: React.FC<{ onStop: () => void }> = ({ onStop }) => {
  const [asking, setAsking] = useState(false);
  const confirm = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    if (asking) confirm.current?.querySelector('button')?.focus();
    else if (cancelled.current) trigger.current?.focus();
    cancelled.current = false;
  }, [asking]);
  if (!asking) {
    return (
      <Button ref={trigger} type="button" variant="quiet" size="sm" onClick={() => setAsking(true)}>
        Stop plan
      </Button>
    );
  }
  return (
    <div ref={confirm} className="wb-plan-confirm">
      <InlineConfirm
        label="Stop the plan"
        confirmLabel="Stop plan"
        cancelLabel="Keep it running"
        onCancel={() => {
          cancelled.current = true;
          setAsking(false);
        }}
        onConfirm={() => {
          setAsking(false);
          onStop();
        }}
      >
        No more steps will run, and a step under way is interrupted.
      </InlineConfirm>
    </div>
  );
};

const HEADINGS: Record<HoldKind, string> = {
  before_step: 'Check with you before this step',
  after_step: 'Check the result before the run goes on',
  criteria: 'Check the result against your criteria',
  blocked: 'The agent needs an answer',
  failed: 'This step failed',
  interrupted: 'This step was interrupted',
  unknown_rule: `This step has a rule this version of ${APP_NAME} can't apply.`,
};

export const holdHeading = (kind: HoldKind): string => HEADINGS[kind];

const goesBefore = (kind: HoldKind) => kind === 'before_step' || kind === 'unknown_rule';

const choiceLabel = (kind: HoldKind, choice: HoldChoice): string =>
  ({
    go: goesBefore(kind) ? 'Go ahead' : 'Continue',
    skip: 'Skip this step',
    stop: 'Stop plan',
    retry: 'Try again',
    reply: 'Reply',
  })[choice];

/** Whether an answer sends the step, which is when a note goes with it. */
const sends = (kind: HoldKind, choice: HoldChoice) =>
  choice === 'retry' || choice === 'reply' || (choice === 'go' && goesBefore(kind));

export interface HoldBlockProps {
  runId: string;
  hold: PlanHold;
  /** True once main holds an answer the run hasn't acted on. */
  answered: boolean;
  step: PlanStep;
  /** Called as an answer is sent, before its buttons go. */
  onAnswering: () => void;
  onView: (view: PlanView) => void;
  /** Whether focus should come here as the hold appears. */
  takeFocus: () => boolean;
}

/** A hold inside its step: what it is about, and the answers it takes. */
export const HoldBlock: React.FC<HoldBlockProps> = ({
  runId,
  hold,
  answered,
  step,
  onAnswering,
  onView,
  takeFocus,
}) => {
  const titleId = useId();
  const noteId = useId();
  const block = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState('');
  const { busy, error, setError, run } = useSheetAction();
  const [accepted, setAccepted] = useState(false);
  const { kind } = hold;
  const choices = HOLD_CHOICES[kind];
  const takesNote = choices.some((choice) => sends(kind, choice));
  const criteria = step.rules.find((rule) => rule.kind === 'success_criteria' && isKnownRule(rule));

  useEffect(() => {
    if (takeFocus()) block.current?.focus();
    // Only as the hold appears.
  }, []);

  const answer = async (choice: HoldChoice) => {
    onAnswering();
    const given = note.trim();
    const result: StepPlanResult | null | undefined = await run(() =>
      window.electronAPI.stepPlans
        .answer({ runId, holdId: hold.id, answer: { choice, ...(given && sends(kind, choice) ? { note: given } : {}) } })
        .catch((): null => null)
    );
    if (result?.success) {
      setAccepted(true);
      if (result.view) onView(result.view);
      return;
    }
    setError(result?.error ?? 'That answer couldn’t be sent.');
  };

  return (
    <div ref={block} className={`wb-plan-hold is-${kind}`} role="group" aria-labelledby={titleId} tabIndex={-1}>
      <div id={titleId} className="wb-plan-hold-title">
        {holdHeading(kind)}
      </div>
      {hold.text ? <p className="wb-plan-hold-text">{hold.text}</p> : null}
      {kind === 'interrupted' ? (
        <p className="wb-plan-hold-text">Some of it may already be done. Check before you try again.</p>
      ) : null}
      {kind === 'criteria' && criteria ? (
        <>
          <p className="wb-plan-hold-text">Success criteria: {criteriaOf(criteria).text}</p>
          <p className="wb-plan-hold-text">{APP_NAME} can’t check this yet.</p>
        </>
      ) : null}
      <FormError>{error}</FormError>
      {busy || accepted || answered ? (
        <p className="wb-plan-hold-text">Answer sent.</p>
      ) : (
        <>
          {takesNote ? (
            <>
              <label className="wb-plan-hold-label" htmlFor={noteId}>
                {kind === 'blocked' ? 'Your reply' : 'Note for the agent (optional)'}
              </label>
              <Textarea id={noteId} value={note} maxLength={PLAN_NOTE_MAX} onChange={(e) => setNote(e.target.value)} />
            </>
          ) : null}
          <div className="wb-plan-acts">
            {choices.map((choice, i) =>
              choice === 'stop' ? (
                <StopPlan key={choice} onStop={() => void answer('stop')} />
              ) : (
                <Button
                  key={choice}
                  type="button"
                  variant={i === 0 ? 'primary' : 'secondary'}
                  size="sm"
                  disabled={choice === 'reply' && !note.trim()}
                  onClick={() => void answer(choice)}
                >
                  {choiceLabel(kind, choice)}
                </Button>
              )
            )}
          </div>
        </>
      )}
    </div>
  );
};

/** What **Run plan** opens: the summary of the chat the run starts from, to read and edit. */
export const StartPanel: React.FC<{
  sessionId: string;
  callId: string;
  onStarting: () => void;
  onStarted: (view: PlanView) => void;
  /** The plan didn't start; the panel says why. */
  onFailed: () => void;
  onCancel: () => void;
}> = ({ sessionId, callId, onStarting, onStarted, onFailed, onCancel }) => {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const typed = useRef(false);
  /** Starting cancels a summary still being written, which isn't worth a message. */
  const started = useRef(false);
  const [summary, setSummary] = useState('');
  const [writing, setWriting] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const { busy: starting, error, setError, run } = useSheetAction();

  useEffect(() => {
    field.current?.focus();
    let shown = true;
    let pending = true;
    void window.electronAPI.stepPlans
      .summarise({ sessionId, callId })
      .catch((): null => null)
      .then((result) => {
        pending = false;
        if (!shown) return;
        setWriting(false);
        if (result?.success) {
          if (!typed.current) setSummary(result.summary ?? '');
        } else if (!started.current) {
          setSummaryError(result?.error ?? 'The chat couldn’t be summarised.');
        }
      });
    return () => {
      shown = false;
      if (pending) void window.electronAPI.stepPlans.cancelSummary({ sessionId, callId }).catch((): void => undefined);
    };
  }, [sessionId, callId]);

  const start = async () => {
    started.current = true;
    onStarting();
    const result = await run(() =>
      window.electronAPI.stepPlans.run({ sessionId, callId, chatSummary: summary }).catch((): null => null)
    );
    if (result?.success && result.view) onStarted(result.view);
    else {
      onFailed();
      setError((result && !result.success ? result.error : null) ?? 'The plan couldn’t be started.');
    }
  };

  return (
    <div className="wb-plan-foot">
      <label className="wb-plan-hold-label" htmlFor={id}>
        Summary of this chat
      </label>
      <Textarea
        ref={field}
        id={id}
        value={summary}
        maxLength={PLAN_CHAT_SUMMARY_MAX}
        placeholder={writing ? 'Summarising the chat…' : 'What the run should know from this chat'}
        onChange={(e) => {
          typed.current = true;
          setSummary(e.target.value);
        }}
      />
      {writing && !summary.trim() ? (
        <p className="wb-plan-kept">Starting now runs the plan without a summary of this chat.</p>
      ) : null}
      {summaryError ? <p className="wb-plan-kept">{summaryError} You can still start.</p> : null}
      <p className="wb-plan-kept">{RUNS_HERE}</p>
      <FormError>{error}</FormError>
      <div className="wb-plan-acts">
        <Button type="button" size="sm" disabled={starting} onClick={() => void start()}>
          Start
        </Button>
        <Button type="button" variant="secondary" size="sm" disabled={starting} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
};

/** The foot of a card with a run: where it runs, why it ended, and what can be done with it. */
export const RunFoot: React.FC<{
  run: PlanRunState;
  /** Called as a stop is sent, before its button goes. */
  onStopping: () => void;
  onView: (view: PlanView) => void;
  onOpenChat: (chatId: string) => void;
}> = ({ run, onStopping, onView, onOpenChat }) => {
  const [error, setError] = useState<string | null>(null);
  const underWay = isUnderWay(run);
  // A hold that waits for an answer has its own Stop plan.
  const stoppable = underWay && !(run.hold && run.answer?.holdId !== run.hold.id);

  const stop = async () => {
    onStopping();
    setError(null);
    const result = await window.electronAPI.stepPlans.stop({ runId: run.id }).catch((): null => null);
    if (result?.success) {
      if (result.view) onView(result.view);
    } else setError(result?.error ?? 'The plan couldn’t be stopped.');
  };

  if (!underWay && !run.error && !run.sessionId) return null;
  return (
    <div className="wb-plan-foot">
      {underWay ? <p className="wb-plan-kept">{RUNS_HERE}</p> : null}
      {run.error ? <p className="wb-plan-kept">{run.error}</p> : null}
      <FormError>{error}</FormError>
      <div className="wb-plan-acts">
        {run.sessionId ? (
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChat(run.sessionId!)}>
            Open chat
          </Button>
        ) : null}
        {stoppable ? <StopPlan onStop={() => void stop()} /> : null}
      </div>
    </div>
  );
};
