import type { InferenceChainEntry } from './types/inferenceChain';
import type { IpcResult } from './ipc/result';
import { isRecord } from './utils/isRecord';

/**
 * Step plans (ADR 0086): a plan the agent proposes with the host bridge's `propose_plan`, the
 * rules the user sets on its steps, and a run of it, whose steps the agent reports with
 * `finish_step`. The arguments are read here for main, which answers the calls, and for what reads
 * them out of the chat, so both accept the same ones.
 */

export const PROPOSE_PLAN_TOOL = 'propose_plan';
/** The tool's name in Hermes: `mcp__<server>__<tool>`, with the bridge's server key. */
export const PROPOSE_PLAN_HERMES_NAME = `mcp__boundary__${PROPOSE_PLAN_TOOL}`;
export const FINISH_STEP_TOOL = 'finish_step';
export const FINISH_STEP_HERMES_NAME = `mcp__boundary__${FINISH_STEP_TOOL}`;

export const PLAN_STEPS_MAX = 30;
export const PLAN_TITLE_MAX = 200;
export const PLAN_DETAIL_MAX = 1000;
export const PLAN_NOTE_MAX = 2000;
export const PLAN_CRITERIA_MAX = 2000;
const PLAN_RETRIES_DEFAULT = 2;
export const PLAN_RETRIES_MAX = 5;
export const STEP_ID_MAX = 64;
export const STEP_SUMMARY_MAX = 4000;
export const STEP_QUESTION_MAX = 1000;
/** The chat summary a run starts from, as the user left it. */
export const PLAN_CHAT_SUMMARY_MAX = 8000;

/** Raised when an older Boundary couldn't read a change to the stored plan safely (ADR 0086 §4). */
export const STEP_PLAN_FORMAT = 2;

export interface PlanProposal {
  title: string;
  steps: Array<{ title: string; detail: string }>;
}

/** The proposal in a finished tool call, with the call's id: the stored plan's key in its chat. */
export interface ProposedPlan {
  callId: string;
  proposal: PlanProposal;
}

export type PlanPoint = 'before_start' | 'after_finish';

/**
 * One rule on a step. `point` and `kind` are open: a stored plan may hold ones this version
 * doesn't know, which are kept and shown. No rule at a point means Go, or Move on.
 */
export interface PlanRule {
  point: string;
  kind: string;
  settings?: Record<string, unknown>;
}

export interface PlanStep {
  type: 'step';
  /** Never changes; the number the user sees is worked out from the order. */
  id: string;
  title: string;
  detail: string;
  rules: PlanRule[];
  /** Runs the step on this model from the chat's stack; absent uses the stack. */
  model?: InferenceChainEntry;
  note?: string;
  skip?: true;
}

export interface StoredPlan {
  format: number;
  title: string;
  nodes: PlanStep[];
  run?: PlanRunState;
}

export const STEP_OUTCOMES = ['done', 'blocked', 'failed'] as const;
export type StepOutcome = (typeof STEP_OUTCOMES)[number];

/** What `finish_step` says about the step the agent was given. */
export interface StepReport {
  runId: string;
  stepId: string;
  summary: string;
  outcome: StepOutcome;
  /** What the agent needs to know to go on; only on a blocked step. */
  question?: string;
}

export type HoldKind =
  | 'before_step'
  | 'after_step'
  | 'criteria'
  | 'blocked'
  | 'failed'
  | 'interrupted'
  | 'unknown_rule';
export type HoldChoice = 'go' | 'skip' | 'retry' | 'reply' | 'stop';

/** What the user can answer each hold with. `go` reads **Go ahead** before a step and **Continue** after one. */
export const HOLD_CHOICES: Readonly<Record<HoldKind, readonly HoldChoice[]>> = {
  before_step: ['go', 'skip', 'stop'],
  after_step: ['go', 'stop'],
  criteria: ['go', 'retry', 'stop'],
  blocked: ['reply', 'skip', 'stop'],
  failed: ['retry', 'skip', 'stop'],
  interrupted: ['retry', 'skip', 'stop'],
  unknown_rule: ['go', 'skip', 'stop'],
};

export interface PlanHold {
  /** The same each time the run comes to this hold, so a run that resumes finds its answer. */
  id: string;
  stepId: string;
  kind: HoldKind;
  /** The try that an answer which sends the step starts; its note is kept under it. */
  nextAttempt: number;
  text?: string;
}

export interface HoldAnswer {
  choice: HoldChoice;
  note?: string;
}

export type RunStepState = 'waiting' | 'running' | 'done' | 'skipped' | 'failed';

export interface PlanRunStep {
  state: RunStepState;
  summary?: string;
  unreported?: true;
  /** The run has read whether to skip or hold before this step, so changing that does nothing now. */
  startRead?: true;
  /** What a blocked step asked. */
  question?: string;
  /** The try the rest of this entry is about, set as it is sent. */
  attempt?: number;
  /** The outcome `finish_step` gave for `attempt`. It counts once the turn has ended. */
  reported?: StepOutcome;
  /** Why the step's turn failed. */
  error?: string;
  /** Given with a hold's answer, by the try each is sent with. Kept here because the run journal holds no text. */
  notes?: Record<string, string>;
}

export interface PlanRunState {
  /** 8 lower-case letters and digits, what the agent is given. */
  id: string;
  status: 'running' | 'held' | 'done' | 'stopped';
  /** The run's stored session id. */
  sessionId: string | null;
  chatSummary: string;
  steps: Record<string, PlanRunStep>;
  hold?: PlanHold;
  /** The answer to `hold`, kept until the run acts on it, so it survives a crash. */
  answer?: { holdId: string; choice: HoldChoice };
  waitingFor?: 'model' | 'approval' | 'stack';
  /** Why the run ended when it couldn't go on, as a sentence for the card. */
  error?: string;
  /** The run's chat has been given the plan and the chat summary. */
  briefed?: true;
  /** The try whose turn a quit cut off by stopping the stack, until that is known to be settled. */
  cutOff?: { stepId: string; attempt: number };
  /** The run was stopped with a step in Hermes, which hasn't been told yet. */
  interrupt?: true;
}

/** A stored plan as the card shows it. `newer`: a later Boundary saved it, so it can't be read here. */
export type PlanView = { state: 'ok'; plan: StoredPlan } | { state: 'newer' };

export interface OpenStepPlanPayload {
  sessionId: string;
  callId: string;
  proposal: PlanProposal;
}

export interface ChangePlanStepPayload {
  sessionId: string;
  callId: string;
  stepId: string;
  change: StepChange;
}

export type StepPlanResult = IpcResult<{ view?: PlanView }>;

export interface SummariseChatPayload {
  sessionId: string;
  callId: string;
}

export type SummariseChatResult = IpcResult<{ summary?: string }>;

export interface RunStepPlanPayload {
  sessionId: string;
  callId: string;
  /** What the run's chat is told of the chat before; may be empty. */
  chatSummary: string;
}

export interface AnswerPlanHoldPayload {
  runId: string;
  holdId: string;
  answer: HoldAnswer;
}

export interface StopPlanRunPayload {
  runId: string;
}

/** Sent to every window each time a plan's stored run changes. */
export interface PlanRunChangedEvent {
  /** Every id the plan's chat goes by; a card holds one of them. */
  sessionIds: string[];
  callId: string;
  view: PlanView;
}

/** One change the user made to one step. */
export type StepChange =
  | { point: PlanPoint; rule: PlanRule | null }
  | { model: InferenceChainEntry | null }
  | { note: string }
  | { skip: boolean };

const RULE_KINDS: Readonly<Record<PlanPoint, readonly string[]>> = {
  before_start: ['check_with_me', 'tell_me'],
  after_finish: ['show_result', 'success_criteria'],
};

function isPlanPoint(value: unknown): value is PlanPoint {
  return value === 'before_start' || value === 'after_finish';
}

/** Whether this version of Boundary knows what the rule means. */
export function isKnownRule(rule: PlanRule): boolean {
  return isPlanPoint(rule.point) && RULE_KINDS[rule.point].includes(rule.kind);
}

/** The criteria a **Success criteria** rule holds. */
export function criteriaOf(rule: PlanRule): { text: string; retries: number } {
  const { text, retries } = rule.settings ?? {};
  return {
    text: typeof text === 'string' ? text : '',
    retries: typeof retries === 'number' ? retries : PLAN_RETRIES_DEFAULT,
  };
}

/** A value some models send as JSON text where the schema asks for a list or an object. */
function parsedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function unexpectedKey(value: Record<string, unknown>, allowed: readonly string[]): string | null {
  return Object.keys(value).find((key) => !allowed.includes(key)) ?? null;
}

/** `propose_plan`'s arguments, checked and trimmed, or why they were refused. */
export function readProposal(args: unknown): { value: PlanProposal } | { error: string } {
  if (!isRecord(args)) return { error: 'title and steps are required' };
  const extra = unexpectedKey(args, ['title', 'steps']);
  if (extra) return { error: `Unexpected arguments: ${extra}` };
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  if (!title || title.length > PLAN_TITLE_MAX) {
    return { error: `title is required and at most ${PLAN_TITLE_MAX} characters` };
  }
  const rawSteps = parsedJson(args.steps);
  if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > PLAN_STEPS_MAX) {
    return { error: `steps must be a list of 1 to ${PLAN_STEPS_MAX} steps` };
  }
  const steps: PlanProposal['steps'] = [];
  for (const [index, raw] of rawSteps.entries()) {
    const at = `steps[${index}]`;
    if (!isRecord(raw)) return { error: `${at} must have a title and a detail` };
    const extraKey = unexpectedKey(raw, ['title', 'detail']);
    if (extraKey) return { error: `Unexpected arguments: ${at}.${extraKey}` };
    const stepTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!stepTitle || stepTitle.length > PLAN_TITLE_MAX) {
      return { error: `${at}.title is required and at most ${PLAN_TITLE_MAX} characters` };
    }
    const rawDetail = raw.detail ?? '';
    if (typeof rawDetail !== 'string') return { error: `${at}.detail must be text` };
    const detail = rawDetail.trim();
    if (detail.length > PLAN_DETAIL_MAX) return { error: `${at}.detail is over ${PLAN_DETAIL_MAX} characters` };
    steps.push({ title: stepTitle, detail });
  }
  return { value: { title, steps } };
}

/**
 * The arguments a tool row passed to `tool`, or null for any other call. Live events carry the
 * tool's own name; a transcript keeps a deferred call as `tool_call` with
 * `{ calls: [{ name, arguments }] }`.
 */
function argsOfCall(tool: string, name: string | null | undefined, args: unknown): unknown {
  if (name === tool) return args;
  if (name !== 'tool_call' || !isRecord(args)) return null;
  const calls = parsedJson(args.calls);
  const call: unknown = Array.isArray(calls) && calls.length === 1 ? calls[0] : null;
  return isRecord(call) && call.name === tool ? parsedJson(call.arguments) : null;
}

/** The plan a tool call proposes, or null for any other call. */
export function proposalOf(name: string | null | undefined, args: unknown): PlanProposal | null {
  const inner = argsOfCall(PROPOSE_PLAN_HERMES_NAME, name, args);
  if (!inner) return null;
  const read = readProposal(inner);
  return 'value' in read ? read.value : null;
}

/** A required text argument, trimmed; null when it is missing, blank or too long. */
function boundedText(value: unknown, max: number): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.length <= max ? text : null;
}

/** `finish_step`'s arguments, checked and trimmed, or why they were refused. */
export function readStepReport(args: unknown): { value: StepReport } | { error: string } {
  const given = parsedJson(args);
  if (!isRecord(given)) return { error: 'run_id, step_id, summary and outcome are required' };
  const extra = unexpectedKey(given, ['run_id', 'step_id', 'summary', 'outcome', 'question']);
  if (extra) return { error: `Unexpected arguments: ${extra}` };
  const runId = boundedText(given.run_id, STEP_ID_MAX);
  if (!runId) return { error: `run_id is required and at most ${STEP_ID_MAX} characters` };
  const stepId = boundedText(given.step_id, STEP_ID_MAX);
  if (!stepId) return { error: `step_id is required and at most ${STEP_ID_MAX} characters` };
  const summary = boundedText(given.summary, STEP_SUMMARY_MAX);
  if (!summary) return { error: `summary is required and at most ${STEP_SUMMARY_MAX} characters` };
  const outcome = STEP_OUTCOMES.find((known) => known === given.outcome);
  if (!outcome) return { error: `outcome must be one of ${STEP_OUTCOMES.join(', ')}` };
  const report: StepReport = { runId, stepId, summary, outcome };
  // Models fill optional fields on any outcome; only a blocked step has something to ask.
  if (outcome !== 'blocked') return { value: report };
  const rawQuestion = given.question ?? '';
  if (typeof rawQuestion !== 'string' || rawQuestion.trim().length > STEP_QUESTION_MAX) {
    return { error: `question must be text of at most ${STEP_QUESTION_MAX} characters` };
  }
  const question = rawQuestion.trim();
  return { value: question ? { ...report, question } : report };
}

/** The report in a transcript tool row, direct or inside `tool_call`; else null. */
export function reportOf(name: string | null | undefined, args: unknown): StepReport | null {
  const inner = argsOfCall(FINISH_STEP_HERMES_NAME, name, args);
  if (!inner) return null;
  const read = readStepReport(inner);
  return 'value' in read ? read.value : null;
}

export function newStoredPlan(proposal: PlanProposal): StoredPlan {
  return {
    format: STEP_PLAN_FORMAT,
    title: proposal.title,
    nodes: proposal.steps.map((step, index) => ({ type: 'step', id: `s${index + 1}`, ...step, rules: [] as PlanRule[] })),
  };
}

/** Whether a rule the card sent is one this version can save at `point`. */
function savableRule(point: PlanPoint, rule: PlanRule): boolean {
  if (rule.point !== point || !isKnownRule(rule)) return false;
  if (rule.kind !== 'success_criteria') return true;
  const { text, retries } = criteriaOf(rule);
  return (
    text.trim() !== '' &&
    text.length <= PLAN_CRITERIA_MAX &&
    Number.isInteger(retries) &&
    retries >= 0 &&
    retries <= PLAN_RETRIES_MAX
  );
}

/** Whether a change is about how a step starts, which counts only until the run reads it. */
export function changesStart(change: StepChange): boolean {
  return 'skip' in change || ('point' in change && change.point === 'before_start');
}

/** `step` with one change made, or null when the change can't be saved. Unknown rules stay. */
export function changedStep(step: PlanStep, change: StepChange): PlanStep | null {
  if ('point' in change) {
    const { point, rule } = change;
    if (!isPlanPoint(point) || (rule && !savableRule(point, rule))) return null;
    const kept = step.rules.filter((r) => r.point !== point || !isKnownRule(r));
    return { ...step, rules: rule ? [...kept, rule] : kept };
  }
  if ('model' in change) {
    const { model: _model, ...rest } = step;
    return change.model ? { ...rest, model: change.model } : rest;
  }
  if ('note' in change) {
    const note = change.note.trim();
    if (note.length > PLAN_NOTE_MAX) return null;
    const { note: _note, ...rest } = step;
    return note ? { ...rest, note } : rest;
  }
  const { skip: _skip, ...rest } = step;
  return change.skip ? { ...rest, skip: true } : rest;
}

/** Whether an answer sends the held step, which is when its note is needed. */
function sendsStep(kind: HoldKind, choice: HoldChoice): boolean {
  if (choice === 'go') return kind === 'before_step' || kind === 'unknown_rule';
  return choice === 'retry' || choice === 'reply';
}

/**
 * `run` with its hold answered, or null when that hold isn't open, already has an answer, or doesn't
 * offer the choice.
 */
export function answerHold(run: PlanRunState, holdId: string, given: HoldAnswer): PlanRunState | null {
  const { hold } = run;
  if (!hold || hold.id !== holdId || run.answer?.holdId === holdId) return null;
  if (!HOLD_CHOICES[hold.kind].includes(given.choice)) return null;
  const answered: PlanRunState = { ...run, answer: { holdId, choice: given.choice } };
  const note = given.note?.trim();
  if (!note || !sendsStep(hold.kind, given.choice)) return answered;
  const entry: PlanRunStep = run.steps[hold.stepId] ?? { state: 'waiting' };
  const notes = { ...entry.notes, [hold.nextAttempt]: note };
  return { ...answered, steps: { ...run.steps, [hold.stepId]: { ...entry, notes } } };
}

/** `run` ended: nothing is left waiting, and a step that was under way reads as failed. */
export function endRun(run: PlanRunState, status: 'done' | 'stopped'): PlanRunState {
  const { hold: _hold, answer: _answer, waitingFor: _waitingFor, cutOff: _cutOff, ...rest } = run;
  const steps = Object.fromEntries(
    Object.entries(run.steps).map(([id, entry]) => [id, entry.state === 'running' ? { ...entry, state: 'failed' as const } : entry])
  );
  return { ...rest, status, steps };
}
