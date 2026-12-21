import { MAX_NOTE_CHARS, type RunReport, type StepReport, type StepStatus } from './report';
import { matches, matchesState } from './match';
import {
  parseDuration,
  answerStatus,
  offeredAnswers,
  stepKind,
  type ActionStep,
  type ExpectStep,
  type HumanStep,
  type LogProbe,
  type ReadyStep,
  type TestPackage,
  type TestStep,
} from './testPackage';
import type { ResumeEnded, RunCheckpoint } from './checkpoint';
import { extractSaved, substitute } from './variables';
import { LATE_ACT_CAP_MS, type TimeoutFloor } from './actionFloors';

/**
 * Time source. `sleep` resolves after `ms`, and also resolves (does not reject) as soon as
 * `signal` aborts, so a caller that stops waiting can release the timer by aborting.
 */
export interface Clock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** The error on a step the run never reached. */
export const NOT_RUN = 'Not run';
/** The error on a step a stop cut short. */
export const STOPPED = 'Stopped';

/** The error on a step skipped because an earlier `skipPart` step in its part failed. */
const partSkippedText = (failed: string): string => `Skipped: ${failed} failed`;

/** A step the run never reached, as the report lists it. */
export function unreachedStep(step: TestStep, now: number, error: string = NOT_RUN): StepReport {
  return { id: step.id, role: step.role, kind: stepKind(step), status: 'skipped', start: now, duration: 0, error };
}

export type ExecResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: string; code?: string };

/** A question as the ready card previews it: the labels its own card will offer, `NOT_SEEN` and `NOT_SURE` included. */
export interface QuestionPreview {
  step: string;
  ask: string;
  answers: string[];
}

export type CardAsk =
  | { kind: 'approval'; step: string; action: string; args: Record<string, unknown>; why?: string }
  | {
      kind: 'question';
      step: string;
      ask: string;
      answers: string[];
      means?: Record<string, string>;
      after?: string;
      do?: string[];
    }
  | {
      kind: 'ready';
      step: string;
      where: string;
      watch: string;
      title?: string;
      do?: string[];
      questions?: QuestionPreview[];
    };

/** A question's answer with the tester's note on it. */
interface NotedAnswer {
  answer: string;
  note?: string;
  /** An approval answered from the start card, with no card of its own. */
  atStart?: true;
}

export interface RoleExecutor {
  act(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<ExecResult>;
  query(name: string, args: Record<string, unknown>): Promise<ExecResult>;
  observe(since: number): Promise<{ events: { seq: number; kind: string; data: Record<string, unknown> }[]; next: number }>;
  /**
   * An approval answer is `'allowed'`, `'declined'` or null (no answer); a ready answer is
   * `'ready'`, `'not-now'` or null. A question's answer may come with a note. Throws when the role
   * couldn’t be asked, which fails the step rather than declining it.
   */
  ask(card: CardAsk): Promise<string | NotedAnswer | null>;
}

export interface RunOptions {
  pkg: TestPackage;
  hash: string;
  run: string;
  format: string;
  roles: Record<string, { identity: string; name: string; executor: RoleExecutor }>;
  clock: Clock;
  actionTimeoutMs: number;
  /** The host's floors: an act gets at least this long, whatever its step says. */
  timeoutFloor?: TimeoutFloor;
  /** How often an expect step checks again. Defaults to 1,000 ms. */
  pollMs?: number;
  /** Query run on every role before the first step and after the last. */
  statusAction?: string;
  /** Action whose result data carries `bundles`, copied into the report's logs. */
  logsAction?: string;
  /** The action that ends the app; a step with it gets a checkpoint saved before it runs. */
  relaunchAction?: string;
  onStep?(step: StepReport): void;
  /** Called as each step starts, with the same start time its report will carry. */
  onStepStart?(step: { id: string; role: string; kind: StepReport['kind'] }, start: number): void;
  /**
   * Ends the run on every tester's machine. Called once per run in the cleanup pass, after the
   * tester roles' cleanup steps and end status and before the developer roles' ones. A
   * rejection is ignored; the caller records each tester's outcome itself.
   */
  endTesters?: () => Promise<void>;
  /**
   * Called when an act that timed out settles, with its step id, whether it succeeded and how long
   * after the timeout it settled. Called whenever it settles, also after the run has returned.
   */
  onLateAct?(step: string, ok: boolean, afterMs: number): void;
  /** Ends the run's steps: aborted by a stop, whatever its cause. Cleanup still runs. */
  signal: AbortSignal;
  /**
   * Aborted only by a stop the developer asked for (or a quit), alongside `signal`. When `signal`
   * aborts and this doesn't, a tester's machine left the run: the developer roles' pending expect steps
   * still run, in package order, until this aborts. Without it every abort counts as a stop.
   */
  stopSignal?: AbortSignal;
  /**
   * Called with the runner's state after every main-loop step, and before a step that runs the
   * package's relaunch action, with `ending` set. A rejection before a relaunch step fails that step
   * and halts the run: the app must not end without a checkpoint to continue from.
   */
  onCheckpoint?(checkpoint: RunCheckpoint): void | Promise<void>;
  /**
   * Continues a run the app ended in: state comes from `checkpoint`, the start status isn't taken
   * again, and the step in `checkpoint.ending` is recorded from `ended` instead of being run.
   */
  resume?: { checkpoint: RunCheckpoint; ended: ResumeEnded };
}

type Late = NonNullable<StepReport['late']>;

type Outcome = Pick<StepReport, 'status'> &
  Partial<Pick<StepReport, 'observed' | 'error' | 'answer' | 'note' | 'approvals' | 'timeoutMs'>> & {
    /** An act that timed out and is still running; settles when it does. */
    late?: Promise<Late>;
  };

interface Ctx {
  options: RunOptions;
  vars: Record<string, string>;
  report: RunReport;
  /** Next `observe` position per role, kept across steps. */
  cursors: Record<string, number>;
  /** Ready steps answered Not now (or not answered); the questions after them aren't asked. */
  notReady: Set<string>;
  /** What an expect step polls under: `signal`, or `stopSignal` for the checks after a tester halt. */
  signal: AbortSignal;
}

/** The answer alone, for cards that carry no note. */
function answerOf(reply: string | NotedAnswer | null): string | null {
  if (reply === null) return null;
  return typeof reply === 'string' ? reply : reply.answer;
}

const TIMED_OUT = Symbol('timed out');

/**
 * Calls `act` and races it against `clock.sleep`. A result that arrives after the timeout is
 * dropped: nothing past this function sees it. When the timer wins, `late` settles when the act
 * does, with whether it succeeded and how long after the timeout. A thrown `act` becomes a failed
 * result.
 */
async function actWithTimeout(
  options: RunOptions,
  executor: RoleExecutor,
  name: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ result: ExecResult; late?: Promise<Late> }> {
  const stopTimer = new AbortController();
  let acting: Promise<ExecResult>;
  try {
    acting = executor.act(name, args, timeoutMs);
  } catch (err) {
    return { result: { ok: false, error: errorText(err) } };
  }
  try {
    const timer = options.clock.sleep(timeoutMs, stopTimer.signal).then((): typeof TIMED_OUT => TIMED_OUT);
    const first = await Promise.race([acting, timer]);
    if (first !== TIMED_OUT) return { result: first };
  } catch (err) {
    return { result: { ok: false, error: errorText(err) } };
  } finally {
    stopTimer.abort();
  }
  const at = options.clock.now();
  const late = acting.then(
    (r): Late => ({ ok: r.ok, afterMs: options.clock.now() - at }),
    (): Late => ({ ok: false, afterMs: options.clock.now() - at }),
  );
  return { result: { ok: false, error: `Timed out after ${timeoutMs / 1000} s` }, late };
}

/** A logs step names probes by id; the act gets the package's full probe for each. */
function withProbes(
  pkg: TestPackage,
  args: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (!Array.isArray(args.probes)) return { ok: true, args };
  const probes: LogProbe[] = [];
  for (const id of args.probes as unknown[]) {
    const probe = typeof id === 'string' ? pkg.logs.find((p) => p.id === id) : undefined;
    if (!probe) return { ok: false, error: `probe "${String(id)}" isn’t in this package` };
    probes.push(probe);
  }
  return { ok: true, args: { ...args, probes } };
}

async function runAction(ctx: Ctx, step: ActionStep): Promise<Outcome> {
  const { options, vars } = ctx;
  const role = options.roles[step.role];
  if (!role) return { status: 'failed', error: `no executor for role ${step.role}` };

  const args = substitute(step.args ?? {}, vars);
  if (args.ok === false) return { status: 'skipped', error: `missing ${args.missing.map((n) => `\${${n}}`).join(', ')}` };

  const isLogs = options.logsAction !== undefined && step.action === options.logsAction;
  let callArgs = args.value as Record<string, unknown>;
  if (isLogs) {
    const probes = withProbes(options.pkg, callArgs);
    if (probes.ok === false) return { status: 'failed', error: probes.error };
    callArgs = probes.args;
  }

  const stepTimeoutMs = (step.timeout !== undefined ? parseDuration(step.timeout) : null) ?? options.actionTimeoutMs;
  const timeoutMs = Math.max(stepTimeoutMs, options.timeoutFloor?.(step.action, callArgs) ?? 0);
  const { result, late } = await actWithTimeout(options, role.executor, step.action, callArgs, timeoutMs);
  const outcome = { ...actionOutcome(ctx, step, result, isLogs), timeoutMs };
  return late ? { ...outcome, late } : outcome;
}

/** The step's outcome from its act's result. */
function actionOutcome(ctx: Ctx, step: ActionStep, result: ExecResult, isLogs: boolean): Outcome {
  const { vars, report } = ctx;
  if (step.refused !== undefined) {
    // The step passes only when the action fails with exactly this code. A success never passes.
    if (result.ok === true) return { status: 'failed', observed: result.data };
    const observed = { ...(result.code !== undefined ? { code: result.code } : {}), error: result.error };
    return { status: result.code === step.refused ? 'passed' : 'failed', observed };
  }
  if (result.ok === false) {
    return {
      status: 'failed',
      error: result.error,
      ...(result.code !== undefined ? { observed: { code: result.code } } : {}),
    };
  }

  if (isLogs && Array.isArray(result.data.bundles)) {
    (report.logs[step.role] ??= []).push(...(result.data.bundles as unknown[]));
  }

  if (step.save) {
    const saved = extractSaved(step.save, result.data);
    if (saved.ok === false) return { status: 'failed', error: `couldn’t save ${saved.missing.join(', ')}` };
    Object.assign(vars, saved.vars);
  }
  return isLogs ? { status: 'passed' } : { status: 'passed', observed: result.data };
}

const missingText = (missing: string[]): string => `missing ${missing.map((n) => `\${${n}}`).join(', ')}`;
// The core imports only its own files and zod, so it can't use src/shared's errorText.
// eslint-disable-next-line no-restricted-syntax
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function runExpect(ctx: Ctx, step: ExpectStep): Promise<Outcome> {
  const { options, cursors } = ctx;
  const role = options.roles[step.role];
  if (!role) return { status: 'failed', error: `no executor for role ${step.role}` };

  const spec = substitute(step.expect, ctx.vars);
  if (spec.ok === false) return { status: 'skipped', error: missingText(spec.missing) };
  const expectation = spec.value as ExpectStep['expect'];
  const withinMs = parseDuration(expectation.within) ?? 0;
  const pollMs = options.pollMs ?? 1000;
  const holdMs = 'state' in expectation && expectation.hold !== undefined ? (parseDuration(expectation.hold) ?? 0) : 0;
  const deadline = options.clock.now() + withinMs;
  /** When the current unbroken run of matching polls began; a mismatch or failed query clears it. */
  let runStart: number | null = null;

  let lastEvent: Record<string, unknown> | null = null;
  let lastState: unknown = null;
  for (;;) {
    if (ctx.signal.aborted) return { status: 'failed', error: STOPPED };
    try {
      if ('event' in expectation) {
        const { events, next } = await role.executor.observe(cursors[step.role] ?? 0);
        for (const event of events) {
          if (event.kind !== expectation.event) continue;
          if (matches(expectation.match, event.data)) {
            // Later events in this batch stay unread for the next expect.
            cursors[step.role] = event.seq;
            return { status: 'passed', observed: event.data };
          }
          lastEvent = event.data;
        }
        cursors[step.role] = next;
      } else {
        const result = await role.executor.query(expectation.state, expectation.args);
        if (result.ok === false) {
          lastState = { error: result.error };
          runStart = null;
        } else {
          lastState = result.data;
          if (matchesState(expectation.match, result.data)) {
            runStart ??= options.clock.now();
            if (options.clock.now() - runStart >= holdMs) return { status: 'passed', observed: result.data };
          } else {
            runStart = null;
          }
        }
      }
    } catch (err) {
      return { status: 'failed', error: errorText(err) };
    }
    const remaining = deadline - options.clock.now();
    if (remaining <= 0) break;
    await options.clock.sleep(Math.min(pollMs, remaining), ctx.signal);
  }
  return { status: 'failed', observed: 'event' in expectation ? { last: lastEvent } : lastState };
}

async function runHuman(ctx: Ctx, step: HumanStep): Promise<Outcome> {
  const role = ctx.options.roles[step.role];
  if (!role) return { status: 'failed', error: `no executor for role ${step.role}` };
  const spec = substitute(step.human, ctx.vars);
  if (spec.ok === false) return { status: 'skipped', error: missingText(spec.missing) };
  const human = spec.value as HumanStep['human'];

  const answers = offeredAnswers(human);
  const means = Object.fromEntries(human.answers.flatMap((a) => (typeof a === 'string' ? [] : [[a.label, a.means]])));
  let reply: string | NotedAnswer | null;
  try {
    reply = await role.executor.ask({
      kind: 'question',
      step: step.id,
      ask: human.ask,
      answers,
      ...(Object.keys(means).length > 0 ? { means } : {}),
      ...(human.after !== undefined ? { after: human.after } : {}),
      ...(human.do !== undefined ? { do: human.do } : {}),
    });
  } catch (err) {
    return { status: 'failed', error: errorText(err) };
  }
  if (reply === null) return { status: 'failed', error: 'No answer' };
  const { answer, note } = typeof reply === 'string' ? { answer: reply, note: undefined } : reply;
  const kept = typeof note === 'string' && note !== '' ? note.slice(0, MAX_NOTE_CHARS) : undefined;
  return { status: answerStatus(human, answer), answer, ...(kept !== undefined ? { note: kept } : {}) };
}

/**
 * The questions that wait on `ready`, as its card previews them, with the answers their own cards
 * will offer. A question whose text still
 * names a variable no step has saved yet is left out; its own card will show it.
 */
function questionPreviews(ctx: Ctx, ready: ReadyStep): QuestionPreview[] {
  const previews: QuestionPreview[] = [];
  for (const step of ctx.options.pkg.steps) {
    if (!('human' in step) || step.human.after !== ready.id) continue;
    const spec = substitute(step.human, ctx.vars);
    if (spec.ok === false) continue;
    const human = spec.value as HumanStep['human'];
    previews.push({ step: step.id, ask: human.ask, answers: offeredAnswers(human) });
  }
  return previews;
}

/** Ready continues; Not now or no answer marks this step and the questions after it not-observed. */
async function runReady(ctx: Ctx, step: ReadyStep): Promise<Outcome> {
  const role = ctx.options.roles[step.role];
  if (!role) return { status: 'failed', error: `no executor for role ${step.role}` };
  const spec = substitute(step.ready, ctx.vars);
  if (spec.ok === false) return { status: 'skipped', error: missingText(spec.missing) };
  const { where, watch, title, do: todo } = spec.value as ReadyStep['ready'];
  const questions = questionPreviews(ctx, step);

  let answer: string | null;
  try {
    const reply = await role.executor.ask({
      kind: 'ready',
      step: step.id,
      where,
      watch,
      ...(title !== undefined ? { title } : {}),
      ...(todo !== undefined ? { do: todo } : {}),
      ...(questions.length > 0 ? { questions } : {}),
    });
    answer = answerOf(reply);
  } catch (err) {
    // The tester never saw the card, so they aren't watching either.
    ctx.notReady.add(step.id);
    return { status: 'failed', error: errorText(err) };
  }
  if (answer === 'ready') return { status: 'passed', answer };
  ctx.notReady.add(step.id);
  return answer === null ? { status: 'not-observed' } : { status: 'not-observed', answer };
}

/**
 * Names of the roles a step's approval asks, whatever role owns the step; empty when it asks no
 * one. `both` is every role, `tester` every tester role and `host` every developer role.
 */
export function stepApprovers(pkg: TestPackage, step: TestStep): string[] {
  const approval = step.approval;
  if (approval === undefined || approval === 'none') return [];
  const names = Object.keys(pkg.roles);
  if (approval === 'both') return names;
  return names.filter((n) => pkg.roles[n].who === (approval === 'tester' ? 'tester' : 'developer'));
}

/** The action an approval card for `step` names: the step's action, or its kind for other steps. */
export function approvalAction(step: TestStep): string {
  return 'action' in step ? step.action : stepKind(step);
}

type ApprovalAnswer = NonNullable<StepReport['approvals']>[string];

/** Asks the roles together. A status other than `passed` means the step must not run; null means no approval was needed. */
async function requestApproval(ctx: Ctx, step: TestStep): Promise<Outcome | null> {
  const { options } = ctx;
  if (step.approval === undefined || step.approval === 'none') return null;
  const card = substitute({ args: 'action' in step ? (step.args ?? {}) : {}, why: step.why }, ctx.vars);
  if (card.ok === false) return { status: 'skipped', error: missingText(card.missing) };
  const { args, why } = card.value as { args: Record<string, unknown>; why?: string };
  const action = approvalAction(step);

  const names = stepApprovers(options.pkg, step).filter((n) => options.roles[n] !== undefined);
  if (names.length === 0) return { status: 'failed', error: 'No one to approve this step.' };
  // A thrown ask is a failure to reach the role, not a decline. Null is no answer: the card timed out.
  const answers = await Promise.all(
    names.map(async (name): Promise<ApprovalAnswer | { error: string }> => {
      try {
        const reply = await options.roles[name].executor.ask({
          kind: 'approval',
          step: step.id,
          action,
          args,
          ...(why !== undefined ? { why } : {}),
        });
        const answer = answerOf(reply);
        if (answer === null) return 'no-answer';
        if (answer !== 'allowed') return 'declined';
        return typeof reply === 'object' && reply?.atStart === true ? 'allowed-at-start' : 'allowed';
      } catch (err) {
        return { error: errorText(err) };
      }
    }),
  );
  const thrown = answers.find((a): a is { error: string } => typeof a === 'object');
  if (thrown) return { status: 'failed', error: thrown.error };
  const approvals = Object.fromEntries(names.map((n, i) => [n, answers[i] as ApprovalAnswer]));
  const status = answers.includes('declined') ? 'declined' : answers.includes('no-answer') ? 'no-answer' : 'passed';
  return { status, approvals };
}

async function runStep(ctx: Ctx, step: TestStep): Promise<Outcome> {
  if ('human' in step && step.human.after !== undefined && ctx.notReady.has(step.human.after)) {
    return { status: 'not-observed', error: 'Not watched' };
  }
  const approval = await requestApproval(ctx, step);
  if (approval && approval.status !== 'passed') return approval;
  const outcome = await runKind(ctx, step);
  return approval?.approvals ? { ...outcome, approvals: approval.approvals } : outcome;
}

async function runKind(ctx: Ctx, step: TestStep): Promise<Outcome> {
  const kind = stepKind(step);
  if (kind === 'action') return runAction(ctx, step as ActionStep);
  if (kind === 'expect') {
    const outcome = await runExpect(ctx, step as ExpectStep);
    const withinMs = parseDuration((step as ExpectStep).expect.within);
    return outcome.status === 'skipped' || withinMs === null ? outcome : { ...outcome, timeoutMs: withinMs };
  }
  if (kind === 'human') return runHuman(ctx, step as HumanStep);
  if (kind === 'ready') return runReady(ctx, step as ReadyStep);
  return { status: 'failed', error: 'agent steps are not supported' };
}

/** Runs the status query on each role, or only the roles `only` keeps. */
async function collectStatus(ctx: Ctx, phase: 'start' | 'end', only?: (role: string) => boolean): Promise<void> {
  const { options, report } = ctx;
  if (options.statusAction === undefined) return;
  for (const [name, role] of Object.entries(options.roles)) {
    if (only && !only(name)) continue;
    // A status query changes nothing, so one that outlives its timeout isn't waited for.
    const { result: r } = await actWithTimeout(options, role.executor, options.statusAction, {}, options.actionTimeoutMs);
    const value: unknown = r.ok === false ? { error: r.error } : r.data;
    (report.appStatus[name] ??= {})[phase] = value;
  }
}

/**
 * Whether a step's status counts against the run. A skipped always step (its variables were never
 * saved) is expected after a failure; a skipped regular step means the package asked for something
 * that doesn't exist, or the run halted or stopped before it. Not-observed is never bad.
 */
function isBadStatus(step: TestStep, status: StepStatus): boolean {
  return status === 'failed' || status === 'declined' || status === 'no-answer' || (status === 'skipped' && step.always !== true);
}

/**
 * Sets the report's status and not-observed count from its steps. A step the run never reached
 * counts against it: a run reaches that only by halting or stopping, so a correction to the halting
 * answer leaves the run failed rather than passed.
 */
export function settleRunStatus(pkg: TestPackage, report: RunReport, stopped: boolean): void {
  const byId = new Map(pkg.steps.map((s) => [s.id, s]));
  const anyDeclined = report.steps.some((s) => s.status === 'declined');
  const anyNoAnswer = report.steps.some((s) => s.status === 'no-answer');
  const anyBad = report.steps.some((s) => {
    const step = byId.get(s.id);
    return step !== undefined && isBadStatus(step, s.status);
  });
  const notObserved = report.steps.filter((s) => s.status === 'not-observed').length;
  if (notObserved > 0) report.notObserved = notObserved;
  else delete report.notObserved;
  report.status = anyDeclined ? 'declined' : anyNoAnswer ? 'no-answer' : stopped ? 'stopped' : anyBad ? 'failed' : 'passed';
}

/** Ids of the trailing log steps: log steps not marked always with only log and always steps after them. */
function trailingLogIds(pkg: TestPackage, logsAction: string | undefined): Set<string> {
  const trailing = new Set<string>();
  for (let i = pkg.steps.length - 1; i >= 0; i--) {
    const step = pkg.steps[i];
    if (step.always === true) continue;
    if (logsAction === undefined || !('action' in step) || step.action !== logsAction) break;
    trailing.add(step.id);
  }
  return trailing;
}

/**
 * The step the main loop runs next after `checkpoint`, which a resumed run names as the step the
 * app ended during. Undefined when the main loop has nothing left (it halted, or only always and
 * trailing log steps remain): the app then ended in the cleanup pass, which runs those steps.
 */
export function nextMainStep(pkg: TestPackage, checkpoint: RunCheckpoint, logsAction?: string): TestStep | undefined {
  if (checkpoint.halted) return undefined;
  const trailing = trailingLogIds(pkg, logsAction);
  const ran = new Set(checkpoint.ran);
  return pkg.steps.slice(checkpoint.next).find((step) => step.always !== true && !trailing.has(step.id) && !ran.has(step.id));
}

export async function runPackage(options: RunOptions): Promise<RunReport> {
  const { pkg, clock, signal } = options;
  if (pkg.steps.some((step) => stepKind(step) === 'agent')) {
    throw new Error('Agent steps need guest agents (test runs T5).');
  }
  const resumed = options.resume?.checkpoint;
  const report: RunReport = resumed
    ? structuredClone(resumed.report)
    : {
        format: options.format,
        package: { id: pkg.id, title: pkg.title, hash: options.hash },
        run: options.run,
        start: clock.now(),
        stop: 0,
        status: 'passed',
        roles: Object.fromEntries(
          Object.entries(options.roles).map(([name, r]) => [name, { identity: r.identity, name: r.name }]),
        ),
        steps: [],
        appStatus: {},
        logs: {},
      };
  const ctx: Ctx = {
    options,
    vars: resumed ? { ...resumed.vars } : { run: options.run },
    report,
    cursors: resumed ? { ...resumed.cursors } : {},
    notReady: new Set(resumed?.notReady),
    signal,
  };
  /** Steps' acts that outlived their timeout; the cleanup pass waits for them first. */
  const lateActs: Promise<void>[] = [];
  /** Set when the report is returned; a late act that settles after that changes the report no more. */
  let written = false;

  if (!resumed) await collectStatus(ctx, 'start');

  const execute = async (step: TestStep): Promise<void> => {
    const start = clock.now();
    options.onStepStart?.({ id: step.id, role: step.role, kind: stepKind(step) }, start);
    const outcome = await runStep(ctx, step);
    const entry: StepReport = {
      id: step.id,
      role: step.role,
      kind: stepKind(step),
      status: outcome.status,
      start,
      duration: clock.now() - start,
      ...(outcome.observed !== undefined ? { observed: outcome.observed } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.answer !== undefined ? { answer: outcome.answer } : {}),
      ...(outcome.note !== undefined ? { note: outcome.note } : {}),
      ...(outcome.approvals !== undefined ? { approvals: outcome.approvals } : {}),
      ...(outcome.timeoutMs !== undefined ? { timeoutMs: outcome.timeoutMs } : {}),
    };
    report.steps.push(entry);
    options.onStep?.(entry);
    if (outcome.late) {
      lateActs.push(
        outcome.late.then((late) => {
          if (!written) entry.late = late;
          try {
            options.onLateAct?.(step.id, late.ok, late.afterMs);
          } catch {
            // A late act can settle after the run returned, with nothing left to catch this.
          }
        }),
      );
    }
  };

  const isBad = (step: TestStep, status: StepStatus): boolean => isBadStatus(step, status);
  // A bad human answer halts only when the step asks for it, and a failed ready step never does
  // (its questions become not-observed); other kinds halt unless continueOnFail.
  const halts = (step: TestStep, status: StepStatus): boolean => {
    if (status === 'declined' || status === 'no-answer') return true;
    if (!isBad(step, status)) return false;
    const kind = stepKind(step);
    if (kind === 'ready') return false;
    return kind === 'human' ? step.halt === true : step.continueOnFail !== true;
  };

  const isLogs = (step: TestStep): boolean =>
    options.logsAction !== undefined && 'action' in step && step.action === options.logsAction;
  // A trailing log step is a log step not marked always with only log and always steps after it. It
  // runs in the cleanup pass, after the testers' always steps, so it sees what their leave-time
  // cleanup changed. A log step marked always is an always step and runs among them.
  const trailing = trailingLogIds(pkg, options.logsAction);

  const ran = new Set<string>(resumed?.ran);
  let halted = resumed?.halted ?? false;
  /** The failed skipPart step whose part the loop is skipping; a ready step starts the next part. */
  let skippingFrom: string | null = resumed?.skippingFrom ?? null;

  const snapshot = (next: number, ending?: string): RunCheckpoint =>
    structuredClone({
      format: 1,
      next,
      vars: ctx.vars,
      report,
      ran: [...ran],
      halted,
      skippingFrom,
      cursors: ctx.cursors,
      notReady: [...ctx.notReady],
      ...(ending !== undefined ? { ending } : {}),
    });
  const checkpoint = async (next: number): Promise<void> => {
    if (!options.onCheckpoint) return;
    try {
      await options.onCheckpoint(snapshot(next));
    } catch {
      // A relaunch step saves its own checkpoint first and fails without one, so a failure here
      // only costs the later resume point.
    }
  };

  let first = 0;
  const ending = resumed?.ending;
  if (resumed) {
    first = resumed.next;
    const endedIndex = ending !== undefined ? pkg.steps.findIndex((s) => s.id === ending) : -1;
    if (ending !== undefined && endedIndex < 0) throw new Error(`The checkpoint ends at a step this package doesn’t have: ${ending}`);
    const endedStep = endedIndex >= 0 ? pkg.steps[endedIndex] : undefined;
    if (endedStep && options.resume) {
      const { ended } = options.resume;
      const entry: StepReport = {
        id: endedStep.id,
        role: endedStep.role,
        kind: stepKind(endedStep),
        status: ended.status,
        start: ended.relaunch?.backAt ?? clock.now(),
        duration: 0,
        ...(ended.observed !== undefined ? { observed: ended.observed } : {}),
        ...(ended.error !== undefined ? { error: ended.error } : {}),
      };
      report.steps.push(entry);
      options.onStep?.(entry);
      if (ended.relaunch) (report.relaunches ??= []).push(ended.relaunch);
      ran.add(endedStep.id);
      if (halts(endedStep, ended.status)) halted = true;
      first = endedIndex + 1;
      if (options.onCheckpoint) await checkpoint(first);
    }
  }
  for (let i = first; i < pkg.steps.length; i++) {
    const step = pkg.steps[i];
    if (signal.aborted) break;
    // Always steps, trailing log steps and, after a halt, the other log steps run in the cleanup pass below.
    if (halted || step.always === true || trailing.has(step.id)) continue;
    if (skippingFrom !== null) {
      if (stepKind(step) === 'ready') skippingFrom = null;
      else if (!isLogs(step)) {
        ran.add(step.id);
        const entry = unreachedStep(step, clock.now(), partSkippedText(skippingFrom));
        report.steps.push(entry);
        options.onStep?.(entry);
        if (options.onCheckpoint) await checkpoint(i + 1);
        continue;
      }
    }
    ran.add(step.id);
    const relaunching = options.onCheckpoint !== undefined && options.relaunchAction !== undefined && 'action' in step && step.action === options.relaunchAction;
    if (relaunching && options.onCheckpoint) {
      try {
        await options.onCheckpoint(snapshot(i, step.id));
      } catch (err) {
        const entry: StepReport = {
          id: step.id,
          role: step.role,
          kind: stepKind(step),
          status: 'failed',
          start: clock.now(),
          duration: 0,
          error: `Couldn’t save the run: ${errorText(err)}`,
        };
        report.steps.push(entry);
        options.onStep?.(entry);
        halted = true;
        continue;
      }
    }
    await execute(step);
    const status = report.steps[report.steps.length - 1].status;
    if (step.skipPart === true && (status === 'failed' || status === 'skipped')) skippingFrom = step.id;
    else if (halts(step, status)) halted = true;
    // A relaunch act that passed has ended the app, or is ending it: the checkpoint that names the
    // ending stays the one on file, so the next launch records the step from the end record.
    if (relaunching && status === 'passed') continue;
    if (options.onCheckpoint) await checkpoint(i + 1);
  }

  // Acts that outlived their timeout may still be changing things (a service use, an added
  // provider) that the always steps and the drivers' cleanup undo, so wait for them first, up to
  // LATE_ACT_CAP_MS. A stop doesn't shorten this wait: cleanup still runs after a stop.
  if (lateActs.length > 0) {
    const stopCap = new AbortController();
    await Promise.race([Promise.allSettled(lateActs), clock.sleep(LATE_ACT_CAP_MS, stopCap.signal)]);
    stopCap.abort();
  }

  // Cleanup pass: log steps after a halt, tester always steps, trailing log steps, endTesters, then
  // developer always steps, so testers leave before the trailing logs are collected and before the
  // developer removes what the run made. A log step marked always runs among the always steps in
  // package order instead, so it can read what an earlier always step logged (a leave, say). After
  // a stop only the developer's log steps run, in the same places: they read this machine's own logs,
  // which a stop leaves intact, while a tester's machine may be the reason the run stopped. After a
  // tester halt (a stop the developer didn't ask for) the developer's pending expect steps also run,
  // among the early log steps in package order: they read this machine's own state. Actions, cards and
  // expects that need an approval stay skipped, as does every tester step.
  const pending = pkg.steps.filter((step) => !ran.has(step.id));
  const developerRole = (role: string): boolean => pkg.roles[role]?.who === 'developer';
  const stopSignal = options.stopSignal;
  const testerHalt = signal.aborted && stopSignal !== undefined && !stopSignal.aborted;
  const isCheck = (step: TestStep): boolean =>
    testerHalt &&
    step.always !== true &&
    developerRole(step.role) &&
    stepKind(step) === 'expect' &&
    (step.approval === undefined || step.approval === 'none');
  const checks = pending.filter(isCheck);
  const skipLogs = (step: TestStep): boolean => signal.aborted && isLogs(step) && !developerRole(step.role);
  const logSteps = pending.filter((step) => isLogs(step) && step.always !== true && !skipLogs(step));
  const earlyLogSteps = logSteps.filter((step) => !trailing.has(step.id));
  const trailingLogSteps = logSteps.filter((step) => trailing.has(step.id));
  const alwaysSteps = pending.filter((step) => step.always === true && !skipLogs(step));
  const testerRole = (role: string): boolean => pkg.roles[role]?.who === 'tester';
  const isTester = (step: TestStep): boolean => testerRole(step.role);

  const skip = (step: TestStep): void => {
    const entry = unreachedStep(step, clock.now());
    report.steps.push(entry);
    options.onStep?.(entry);
  };
  for (const step of pending) {
    if (alwaysSteps.includes(step) || logSteps.includes(step) || checks.includes(step)) continue;
    skip(step);
  }
  if (testerHalt) ctx.signal = stopSignal;
  for (const step of pending.filter((s) => earlyLogSteps.includes(s) || checks.includes(s))) {
    // A stop during the checks ends them; the developer's log steps still run, as after any stop.
    if (checks.includes(step) && ctx.signal.aborted) skip(step);
    else await execute(step);
  }
  ctx.signal = signal;
  for (const step of alwaysSteps.filter(isTester)) await execute(step);
  for (const step of trailingLogSteps) await execute(step);
  // Testers' status is read before endTesters, which closes their side of the run.
  await collectStatus(ctx, 'end', testerRole);
  try {
    await options.endTesters?.();
  } catch {
    // The caller reports how ending each tester went; the developer's cleanup still has to run.
  }
  for (const step of alwaysSteps.filter((step) => !isTester(step))) await execute(step);
  await collectStatus(ctx, 'end', (role) => !testerRole(role));

  settleRunStatus(pkg, report, signal.aborted);
  report.stop = clock.now();
  written = true;
  return report;
}
