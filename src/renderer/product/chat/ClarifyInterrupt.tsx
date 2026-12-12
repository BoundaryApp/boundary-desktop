import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  HermesChatClarifyQuestion,
  HermesChatClarifyRequestEvent,
  HermesChatClarifyRespondPayload,
} from '../../../shared/types/hermesChat';
import { InterruptCard } from '../../components/ui/interrupt-card';
import { ChoiceGroup } from '../../components/ui/choice-group';
import { ChoiceRow } from '../../components/ui/choice-row';
import { Radio } from '../../components/ui/radio';
import { Checkbox } from '../../components/ui/checkbox';
import { Input } from '../../components/ui/input';
import { Badge } from '../../components/ui/badge';

type Answers = NonNullable<HermesChatClarifyRespondPayload['answers']>;

/** What the person has put in for one question so far. */
interface Draft {
  /** Picked choices: one for a single-select question. */
  picked: string[];
  /** The Other row is selected (always, for an open-ended question). */
  other: boolean;
  otherText: string;
}

const EMPTY_DRAFT: Draft = { picked: [], other: false, otherText: '' };

/** A draft from an answer Hermes already holds (a reconnect), so the card shows it again. */
function draftFrom(question: HermesChatClarifyQuestion, value: string | null | undefined): Draft {
  if (!value) return EMPTY_DRAFT;
  let values = [value];
  if (question.multiSelect) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) values = parsed.filter((item): item is string => typeof item === 'string');
    } catch {
      /* one typed answer */
    }
  }
  const picked = values.filter((item) => question.choices.includes(item));
  const typed = values.find((item) => !question.choices.includes(item));
  return { picked, other: typed !== undefined, otherText: typed ?? '' };
}

/** The answer a draft gives, or null when it gives none. */
function answerOf(question: HermesChatClarifyQuestion, draft: Draft): string | string[] | null {
  const typed = draft.other ? draft.otherText.trim() : '';
  if (question.multiSelect) {
    const all = typed ? [...draft.picked, typed] : draft.picked;
    return all.length ? all : null;
  }
  if (question.choices.length === 0 || draft.other) return typed || null;
  return draft.picked[0] ?? null;
}

interface ClarifyInterruptProps {
  request: HermesChatClarifyRequestEvent;
  /** Who is asking, for the kicker. */
  askerName?: string;
  queueSize: number;
  busy?: boolean;
  error?: string | null;
  /** `undefined` skips every question. */
  onRespond: (answers: Answers | undefined) => void;
}

/**
 * The agent's questions (Hermes `clarify`), one at a time in the ADR 0006 interrupt slot. Each
 * question takes a choice, several for a multi-select question, or a typed answer; the last
 * step sends them all. Skip question leaves one unanswered; Escape skips them all.
 */
export const ClarifyInterrupt: React.FC<ClarifyInterruptProps> = ({
  request,
  askerName,
  queueSize,
  busy = false,
  error = null,
  onRespond,
}) => {
  const { questions } = request;
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  // Questions the person skipped here; sent as skipped even when they typed something first.
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const cardRef = useRef<HTMLDivElement | null>(null);
  const groupName = useId();

  useEffect(() => {
    setStep(0);
    setSkipped(new Set());
    setDrafts(
      Object.fromEntries(questions.map((q) => [q.qid, draftFrom(q, request.answered?.[q.qid])]))
    );
  }, [request.rpcRequestId, request.answered, questions]);

  const question = questions[Math.min(step, questions.length - 1)];
  const draft = drafts[question.qid] ?? EMPTY_DRAFT;
  const isLast = step >= questions.length - 1;
  const isBatch = questions.length > 1;
  const answer = answerOf(question, draft);
  const canGo = answer !== null && !busy;

  // Focus the step's first control, so typing or arrow keys work at once.
  useEffect(() => {
    cardRef.current?.querySelector<HTMLInputElement>('form input:not([disabled])')?.focus();
  }, [request.rpcRequestId, step]);

  const setDraft = useCallback(
    (change: (current: Draft) => Draft) =>
      setDrafts((all) => ({ ...all, [question.qid]: change(all[question.qid] ?? EMPTY_DRAFT) })),
    [question.qid]
  );

  const finish = useCallback(
    (nextSkipped: ReadonlySet<string>) => {
      const answers: Answers = {};
      for (const q of questions) {
        answers[q.qid] = nextSkipped.has(q.qid) ? null : answerOf(q, drafts[q.qid] ?? EMPTY_DRAFT);
      }
      onRespond(answers);
    },
    [drafts, onRespond, questions]
  );

  const advance = useCallback(
    (skip: boolean) => {
      if (busy) return;
      const nextSkipped = new Set(skipped);
      if (skip) nextSkipped.add(question.qid);
      else nextSkipped.delete(question.qid);
      setSkipped(nextSkipped);
      if (isLast) finish(nextSkipped);
      else setStep((current) => current + 1);
    },
    [busy, finish, isLast, question.qid, skipped]
  );

  const skipAll = useCallback(() => {
    if (busy) return;
    onRespond(undefined);
  }, [busy, onRespond]);

  const kicker = `Question${askerName ? ` from ${askerName}` : ''}${
    isBatch ? ` · ${step + 1} of ${questions.length}` : ''
  }`;
  const otherInput = (
    <Input
      type="text"
      aria-label={question.choices.length ? 'Other answer' : 'Your answer'}
      value={draft.otherText}
      disabled={busy}
      onFocus={() => {
        if (question.choices.length) setDraft((current) => ({ ...current, other: true }));
      }}
      onChange={(event) => {
        const otherText = event.target.value;
        setDraft((current) => ({ ...current, otherText, other: true }));
      }}
    />
  );

  return (
    <InterruptCard
      as="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (canGo) advance(false);
      }}
      hostRef={cardRef}
      className="wb-clarify"
      labelledBy="wb-clarify-title"
      describedBy="wb-clarify-question"
      kicker={kicker}
      kickerId="wb-clarify-title"
      queueSize={queueSize}
      busy={busy}
      onEscape={skipAll}
    >
      <p className="why" id="wb-clarify-question">
        {question.question}
      </p>
      {question.choices.length === 0 ? (
        <div className="wb-clarify-choices">{otherInput}</div>
      ) : (
        <ChoiceGroup
          kind={question.multiSelect ? 'checkbox' : 'radio'}
          aria-label={question.question}
          hint={question.multiSelect ? 'Pick any that apply.' : undefined}
          className="wb-clarify-choices"
        >
          {question.choices.map((choice) => {
            const checked = draft.picked.includes(choice);
            const control = question.multiSelect ? (
              <Checkbox
                checked={checked}
                disabled={busy}
                onChange={() =>
                  setDraft((current) => ({
                    ...current,
                    picked: checked
                      ? current.picked.filter((item) => item !== choice)
                      : [...current.picked, choice],
                  }))
                }
              />
            ) : (
              <Radio
                name={groupName}
                checked={checked && !draft.other}
                disabled={busy}
                onChange={() => setDraft((current) => ({ ...current, picked: [choice], other: false }))}
              />
            );
            return (
              <ChoiceRow
                key={choice}
                variant="card"
                control={control}
                title={choice}
                aside={choice === question.recommended ? <Badge variant="brand">Recommended</Badge> : undefined}
              />
            );
          })}
          <ChoiceRow
            variant="card"
            control={
              question.multiSelect ? (
                <Checkbox
                  aria-label="Other"
                  checked={draft.other}
                  disabled={busy}
                  onChange={() => setDraft((current) => ({ ...current, other: !current.other }))}
                />
              ) : (
                <Radio
                  name={groupName}
                  aria-label="Other"
                  checked={draft.other}
                  disabled={busy}
                  onChange={() => setDraft((current) => ({ ...current, other: true }))}
                />
              )
            }
            title="Other"
            description={otherInput}
          />
        </ChoiceGroup>
      )}
      {error ? (
        <p className="wb-credential-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wb-approve-actions">
        <button type="submit" className="run" disabled={!canGo}>
          {isLast ? 'Send' : 'Next'} <kbd>↵</kbd>
        </button>
        <button type="button" className="reject" disabled={busy} onClick={() => advance(true)}>
          {isBatch ? 'Skip question' : 'Skip'}
        </button>
        {step > 0 ? (
          <button
            type="button"
            className="reject"
            disabled={busy}
            onClick={() => setStep((current) => current - 1)}
          >
            Back
          </button>
        ) : null}
        {isBatch ? (
          <button type="button" className="reject" disabled={busy} onClick={skipAll}>
            Skip all
          </button>
        ) : null}
      </div>
    </InterruptCard>
  );
};
