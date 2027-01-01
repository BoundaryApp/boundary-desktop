import React, { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAuiState } from '@assistant-ui/store';
import { Bell, Cpu, Ellipsis, Eye, Pause, Pencil, Plus, Target } from 'lucide-react';
import { Button } from '@boundaryapp/ui/button';
import { ChoiceGroup } from '@boundaryapp/ui/choice-group';
import { ChoiceRow } from '@boundaryapp/ui/choice-row';
import { Field } from '@boundaryapp/ui/field';
import { NativeSelect } from '@boundaryapp/ui/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@boundaryapp/ui/popover';
import { Radio } from '@boundaryapp/ui/radio';
import { Textarea } from '@boundaryapp/ui/textarea';
import { APP_NAME } from '../../../shared/buildIdentity';
import {
  criteriaOf,
  isKnownRule,
  newStoredPlan,
  PLAN_CRITERIA_MAX,
  PLAN_NOTE_MAX,
  PLAN_RETRIES_MAX,
  type PlanPoint,
  type PlanRule,
  type PlanRunState,
  type PlanStep,
  type ProposedPlan,
  type StepChange,
} from '../../../shared/stepPlans';
import type { ResolvedSessionInference } from '../../../shared/types/inference';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import { useInferenceStatus } from '../../onboarding/inferenceStatus';
import { useCirclesState } from '../circles';
import { entryKey, type ChainContext } from '../inference/entries';
import { resolvedStack } from '../inference/stack';
import { describeStackRow } from '../inference/stackRow';
import { poolContext, useConfidentialState } from '../inference/useConfidentialState';
import { useListedModels } from '../inference/useListedModels';
import { requestChatOpen } from './chatOpenRequests';
import { HoldBlock, holdHeading, isUnderWay, RunFoot, runLabel, StartPanel, StepResultText, stepStatus } from './PlanRun';
import { messageCustom, useMessageCustom } from './messageCustom';
import { useStepPlansOn, useStoredPlan } from './stepPlans';
import './planCard.css';

// Plans the agent proposed with `propose_plan` (ADR 0086, docs/step-plans-ux-study Phase 2). The
// card is drawn from the tool call; the rules on it come from Boundary's store.

interface PlanCardsContextValue {
  sessionId: string | null;
  /** What main resolves for this chat; its stack is the models a step can be set to. */
  resolved: ResolvedSessionInference | null;
  /** Set where the chat isn't the app's main window, to bring that forward first. */
  leaveFor?: () => void;
}

export const PlanCardsContext = createContext<PlanCardsContextValue | null>(null);

interface RuleOption {
  /** Null is Go or Move on: no rule at that point. */
  kind: string | null;
  label: string;
  meta: string;
  icon?: React.ReactNode;
}

const POINTS: Record<PlanPoint, { label: string; options: RuleOption[] }> = {
  before_start: {
    label: 'On start',
    options: [
      { kind: null, label: 'Go', meta: 'Start the step without stopping.' },
      {
        kind: 'check_with_me',
        label: 'Check with me',
        meta: 'Hold the run before this step and show what the agent will do.',
        icon: <Pause />,
      },
      { kind: 'tell_me', label: 'Tell me', meta: 'Send a notification and carry on.', icon: <Bell /> },
    ],
  },
  after_finish: {
    label: 'On finish',
    options: [
      { kind: null, label: 'Move on', meta: 'Mark the step done when the agent reports it.' },
      {
        kind: 'show_result',
        label: 'Show me the result',
        meta: 'Hold the run after this step until you continue.',
        icon: <Eye />,
      },
      {
        kind: 'success_criteria',
        label: 'Success criteria',
        meta: 'Check the result against your text before the step counts as done.',
        icon: <Target />,
      },
    ],
  },
};
const POINT_IDS = Object.keys(POINTS) as PlanPoint[];
const RETRIES = Array.from({ length: PLAN_RETRIES_MAX + 1 }, (_, n) => n);

const ruleAt = (step: PlanStep, point: PlanPoint): PlanRule | null =>
  step.rules.find((rule) => rule.point === point && isKnownRule(rule)) ?? null;

type ChangeStep = (change: StepChange) => void;

/** Text saved when the field loses focus, and when its menu or the chat closes with it focused. */
function useSavedOnLeave(value: string, save: (value: string) => void) {
  const [text, setText] = useState(value);
  // What was last saved, so closing the menu doesn't save it again over a later choice.
  const sent = useRef(value);
  const pending = useRef<() => void>(() => undefined);
  useEffect(() => {
    pending.current = () => {
      const next = text.trim();
      if (next === sent.current) return;
      sent.current = next;
      save(next);
    };
  });
  useEffect(() => () => pending.current(), []);
  return { value: text, onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => setText(e.target.value), onBlur: () => pending.current() };
}

const CriteriaFields: React.FC<{ rule: PlanRule | null; change: ChangeStep }> = ({ rule, change }) => {
  const id = useId();
  const saved = rule?.kind === 'success_criteria' ? criteriaOf(rule) : null;
  const [retries, setRetries] = useState(() => criteriaOf(rule ?? { point: 'after_finish', kind: '' }).retries);
  const save = (text: string, tries: number) => {
    // Blank criteria would check nothing, so the rule already set stays.
    if (!text) return;
    const settings = { text, retries: tries };
    change({ point: 'after_finish', rule: { point: 'after_finish', kind: 'success_criteria', settings } });
  };
  const field = useSavedOnLeave(saved?.text ?? '', (text) => save(text, retries));
  return (
    <div className="wb-plan-criteria">
      <Textarea
        {...field}
        aria-label="Success criteria"
        placeholder="What has to be true for this step to count as done"
        maxLength={PLAN_CRITERIA_MAX}
      />
      <div className="wb-plan-retries">
        <label htmlFor={id}>If not met, retry</label>
        <NativeSelect
          id={id}
          size="sm"
          value={retries}
          onChange={(e) => {
            const tries = Number(e.target.value);
            setRetries(tries);
            save(field.value.trim(), tries);
          }}
        >
          {RETRIES.map((n) => (
            <option key={n} value={n}>
              {n === 1 ? '1 time' : `${n} times`}
            </option>
          ))}
        </NativeSelect>
        <span>then check with me</span>
      </div>
    </div>
  );
};

/** The choices at one point of a step. Rules are mounted while the menu is open. */
const RuleChoices: React.FC<{ point: PlanPoint; rule: PlanRule | null; name: string; change: ChangeStep }> = ({
  point,
  rule,
  name,
  change,
}) => {
  const group = useId();
  // Success criteria is picked before it has any text, so the pick is held here until it is saved.
  const [picked, setPicked] = useState<string | null>(rule?.kind ?? null);
  return (
    <ChoiceGroup kind="radio" aria-label={name}>
      {POINTS[point].options.map(({ kind, label, meta }) => (
        <React.Fragment key={label}>
          <ChoiceRow
            control={
              <Radio
                name={group}
                checked={picked === kind}
                onChange={() => {
                  setPicked(kind);
                  if (kind !== 'success_criteria') change({ point, rule: kind ? { point, kind } : null });
                }}
              />
            }
            title={label}
            description={meta}
          />
          {kind === 'success_criteria' && picked === kind ? <CriteriaFields rule={rule} change={change} /> : null}
        </React.Fragment>
      ))}
    </ChoiceGroup>
  );
};

interface StackModels {
  stack: InferenceChainEntry[];
  nameOf: (entry: InferenceChainEntry) => string;
}

/** The chat's stack, named as its rows are in Inference. */
function useStackModels(resolved: ResolvedSessionInference | null): StackModels {
  const { status } = useInferenceStatus();
  const circles = useCirclesState();
  const { state: confidential } = useConfidentialState();
  const stack = useMemo(() => resolvedStack(resolved), [resolved]);
  const listed = useListedModels(stack, status?.slots ?? {});
  const ctx: ChainContext = { slots: status?.slots ?? {}, circles, pools: poolContext(confidential), listed };
  return { stack, nameOf: (entry) => describeStackRow(entry, ctx, null).name };
}

const StepSettings: React.FC<{
  step: PlanStep;
  models: StackModels;
  /** The run has read whether to skip the step. */
  startRead: boolean;
  change: ChangeStep;
  close: () => void;
}> = ({
  step,
  models,
  startRead,
  change,
  close,
}) => {
  const id = useId();
  const note = useSavedOnLeave(step.note ?? '', (text) => change({ note: text }));
  const chosen = step.model ? entryKey(step.model) : '';
  const listed = models.stack.some((entry) => entryKey(entry) === chosen);
  return (
    <>
      <Field label="Model for this step" htmlFor={`${id}-model`}>
        <NativeSelect
          id={`${id}-model`}
          value={chosen}
          onChange={(e) => {
            const entry = models.stack.find((option) => entryKey(option) === e.target.value);
            change({ model: entry ?? null });
          }}
        >
          <option value="">Use the chat’s stack</option>
          {models.stack.map((entry) => (
            <option key={entryKey(entry)} value={entryKey(entry)}>
              {models.nameOf(entry)}
            </option>
          ))}
          {step.model && !listed ? (
            <option value={chosen} disabled>
              {models.nameOf(step.model)} (not in this chat’s stack)
            </option>
          ) : null}
        </NativeSelect>
      </Field>
      <Field label="Note for the agent" htmlFor={`${id}-note`}>
        <Textarea
          {...note}
          id={`${id}-note`}
          placeholder="Added to this step’s instructions"
          maxLength={PLAN_NOTE_MAX}
        />
      </Field>
      {startRead ? null : (
        <Button
          type="button"
          variant="quiet"
          size="sm"
          onClick={() => {
            change({ skip: !step.skip });
            close();
          }}
        >
          {step.skip ? 'Don’t skip this step' : 'Skip this step'}
        </Button>
      )}
    </>
  );
};

/** One of a step's buttons and the menu it opens. */
const StepMenu: React.FC<{
  /** The menu's heading, such as "Step 2 · On start". */
  title: string;
  /** What is set, read after the title on the button. */
  value?: string;
  isSet: boolean;
  label: React.ReactNode;
  children: (close: () => void) => React.ReactNode;
}> = ({ title, value, isSet, label, children }) => {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger>
        <button
          type="button"
          className={`wb-plan-chip${isSet ? ' is-set' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={value ? `${title}: ${value}` : title}
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent className="wb-inf-menu wb-plan-menu" role="dialog" aria-label={title} side="bottom" align="start">
        <div className="wb-inf-kicker">{title}</div>
        {children(() => setOpen(false))}
        <div className="wb-plan-menu-foot">
          <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(false)}>
            Done
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
};

const PlanStepRow: React.FC<{
  step: PlanStep;
  number: number;
  models: StackModels;
  /** Absent on a plan that can't be changed: it shows what is set and has no buttons. */
  change?: ChangeStep;
  run?: PlanRunState;
  /** The hold on this step. */
  hold?: React.ReactNode;
}> = ({ step, number, models, change, run, hold }) => {
  const extras = [
    ...(step.model ? [{ key: 'model', icon: <Cpu />, text: models.nameOf(step.model) }] : []),
    ...(step.note ? [{ key: 'note', icon: <Pencil />, text: 'Note' }] : []),
  ];
  const criteria = step.rules.find((rule) => rule.kind === 'success_criteria' && isKnownRule(rule));
  const status = run ? stepStatus(run, step) : step.skip ? { label: 'Skipped', tone: 'skipped' } : null;
  const state = run?.steps[step.id]?.state ?? 'waiting';
  const startRead = Boolean(run?.steps[step.id]?.startRead);
  const unused = step.model && !step.skip && (state === 'waiting' || state === 'running');
  return (
    <li className={`wb-plan-step${status ? ` is-${status.tone}` : ''}`}>
      <span className="wb-plan-num" aria-hidden="true">
        {number}
      </span>
      <div className="wb-plan-step-body">
        <div className="wb-plan-step-title">
          {step.title}
          {status ? <span className="wb-plan-step-status">{status.label}</span> : null}
        </div>
        {step.detail ? <div className="wb-plan-step-detail">{step.detail}</div> : null}
        <div className="wb-plan-chips">
          {POINT_IDS.map((point) => {
            const { label, options } = POINTS[point];
            const rule = ruleAt(step, point);
            const option = rule ? options.find((o) => o.kind === rule.kind) : null;
            const text = option ? (
              <>
                {option.icon}
                <span className="wb-plan-chip-point">{label}:</span> {option.label}
              </>
            ) : null;
            if (!change || (startRead && point === 'before_start')) {
              return text ? (
                <span key={point} className="wb-plan-chip is-set">
                  {text}
                </span>
              ) : null;
            }
            const name = `Step ${number} · ${label}`;
            return (
              <StepMenu
                key={point}
                title={name}
                value={option?.label}
                isSet={Boolean(option)}
                label={
                  text ?? (
                    <>
                      <Plus />
                      {label}
                    </>
                  )
                }
              >
                {() => <RuleChoices point={point} rule={rule} name={name} change={change} />}
              </StepMenu>
            );
          })}
          {step.rules.filter((rule) => !isKnownRule(rule)).map((rule, i) => (
            <span key={`other-${i}`} className="wb-plan-chip is-set">
              Rule from another version
            </span>
          ))}
          {change ? (
            <StepMenu
              title={`Step ${number} · Settings`}
              value={extras.map((e) => e.text).join(', ')}
              isSet={extras.length > 0}
              label={
                extras.length > 0 ? (
                  extras.map((e) => (
                    <span key={e.key} className="wb-plan-chip-part">
                      {e.icon}
                      {e.text}
                    </span>
                  ))
                ) : (
                  <Ellipsis />
                )
              }
            >
              {(close) => <StepSettings step={step} models={models} startRead={startRead} change={change} close={close} />}
            </StepMenu>
          ) : (
            extras.map((e) => (
              <span key={e.key} className="wb-plan-chip is-set">
                {e.icon}
                {e.text}
              </span>
            ))
          )}
        </div>
        {unused ? <p className="wb-plan-kept">The model choice isn’t used yet.</p> : null}
        {/* With no menu to open, the text behind a chip is shown under it. */}
        {!change && criteria && !hold ? <p className="wb-plan-kept">Success criteria: {criteriaOf(criteria).text}</p> : null}
        {!change && step.note ? <p className="wb-plan-kept">Note: {step.note}</p> : null}
        {run ? <StepResultText run={run} stepId={step.id} /> : null}
        {hold}
      </div>
    </li>
  );
};

const isRuled = (step: PlanStep) => Boolean(step.rules.length || step.model || step.note);

const PlanCard: React.FC<{ proposed: ProposedPlan; replaced: boolean; context: PlanCardsContextValue }> = ({
  proposed,
  replaced,
  context,
}) => {
  const titleId = useId();
  const { view, error, change, apply } = useStoredPlan(context.sessionId, proposed);
  const card = useRef<HTMLElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  /** `sending` keeps the start panel, with what was typed, until main says whether the run started. */
  const [startPanel, setStartPanel] = useState<'closed' | 'open' | 'sending'>('closed');
  const cancelled = useRef(false);
  useEffect(() => {
    if (startPanel === 'closed' && cancelled.current) runButton.current?.focus();
    cancelled.current = false;
  }, [startPanel]);
  // A button that is about to go leaves focus on the card, not on the page.
  const keepFocus = () => {
    if (card.current?.contains(document.activeElement)) card.current.focus();
  };
  const models = useStackModels(context.resolved);
  // Until main answers, and for a plan it can't read, the card shows what the agent proposed.
  const plan = useMemo(
    () => (view?.state === 'ok' ? view.plan : newStoredPlan(proposed.proposal)),
    [view, proposed.proposal]
  );
  const run = view?.state === 'ok' ? view.plan.run : undefined;
  // A plan that has a run stays the run's card, whatever the agent proposed since.
  const editable = view?.state === 'ok' && (run ? isUnderWay(run) : !replaced);
  const hold = run?.hold;
  const holdNumber = hold ? plan.nodes.findIndex((step) => step.id === hold.stepId) + 1 : 0;
  const ruled = plan.nodes.filter(isRuled).length;
  const count = `${plan.nodes.length} ${plan.nodes.length === 1 ? 'step' : 'steps'}`;
  const state =
    view?.state === 'newer'
      ? `Made by a newer version of ${APP_NAME}.`
      : run
        ? runLabel(run)
        : replaced
          ? 'Replaced by a newer plan'
          : 'Not started';
  return (
    <section
      ref={card}
      className={`wb-plan${replaced && !run ? ' is-replaced' : ''}`}
      aria-labelledby={titleId}
      tabIndex={-1}
    >
      <header className="wb-plan-head">
        <div className="wb-plan-head-text">
          <h3 id={titleId} className="wb-plan-title">
            {plan.title}
          </h3>
          <div className="wb-plan-count">{ruled ? `${count} · ${ruled} with rules` : count}</div>
        </div>
        <span className="wb-plan-state">{state}</span>
      </header>
      <ol className="wb-plan-steps">
        {plan.nodes.map((step, i) => (
          <PlanStepRow
            key={step.id}
            step={step}
            number={i + 1}
            models={models}
            // A step the run has started keeps what it has.
            {...(editable && (run?.steps[step.id]?.state ?? 'waiting') === 'waiting'
              ? { change: (next: StepChange) => void change(step.id, next) }
              : {})}
            {...(run ? { run } : {})}
            hold={
              run && hold?.stepId === step.id ? (
                <HoldBlock
                  key={hold.id}
                  runId={run.id}
                  hold={hold}
                  answered={run.answer?.holdId === hold.id}
                  step={step}
                  onAnswering={keepFocus}
                  onView={apply}
                  takeFocus={() => Boolean(card.current?.contains(document.activeElement))}
                />
              ) : null
            }
          />
        ))}
      </ol>
      {context.sessionId && (startPanel === 'sending' || (startPanel === 'open' && editable && !run)) ? (
        <StartPanel
          sessionId={context.sessionId}
          callId={proposed.callId}
          onStarting={() => {
            keepFocus();
            setStartPanel('sending');
          }}
          onStarted={(started) => {
            setStartPanel('closed');
            apply(started);
          }}
          onFailed={() => setStartPanel('open')}
          onCancel={() => {
            cancelled.current = true;
            setStartPanel('closed');
          }}
        />
      ) : run ? (
        <RunFoot
          run={run}
          onStopping={keepFocus}
          onView={apply}
          onOpenChat={(chatId) => {
            context.leaveFor?.();
            requestChatOpen(chatId);
          }}
        />
      ) : editable ? (
        <div className="wb-plan-foot">
          <div className="wb-plan-acts">
            <Button ref={runButton} type="button" size="sm" onClick={() => setStartPanel('open')}>
              Run plan
            </Button>
          </div>
        </div>
      ) : null}
      {/* Always here, so that a hold or an approval is read out when it arrives. */}
      <p className="sr-only" role="status">
        {hold && run?.answer?.holdId !== hold.id
          ? `Step ${holdNumber} needs you: ${holdHeading(hold.kind)}`
          : run?.waitingFor === 'approval'
            ? runLabel(run)
            : ''}
      </p>
      {error ? (
        <p className="wb-plan-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
};

const MessagePlans: React.FC<{ plans: ProposedPlan[]; context: PlanCardsContextValue }> = ({ plans, context }) => {
  const on = useStepPlansOn();
  // The chat's newest plan is the last one on the last message that has any.
  const newest = useAuiState(
    (s) => s.thread.messages.findLast((m) => messageCustom(m).plansProposed?.length)?.id
  );
  const messageId = useAuiState((s) => s.message.id);
  if (!on) return null;
  return plans.map((proposed, i) => (
    <PlanCard
      key={proposed.callId}
      proposed={proposed}
      replaced={messageId !== newest || i < plans.length - 1}
      context={context}
    />
  ));
};

/** The plans a turn proposed, as cards. Nothing while step plans are off. */
export const PlanCards: React.FC = () => {
  const context = useContext(PlanCardsContext);
  const { plansProposed } = useMessageCustom();
  if (!context || !plansProposed?.length) return null;
  return <MessagePlans plans={plansProposed} context={context} />;
};
