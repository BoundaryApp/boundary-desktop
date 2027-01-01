import { describe, expect, it } from 'vitest';
import {
  answerHold,
  changedStep,
  endRun,
  FINISH_STEP_HERMES_NAME,
  HOLD_CHOICES,
  newStoredPlan,
  proposalOf,
  PROPOSE_PLAN_HERMES_NAME,
  readProposal,
  readStepReport,
  reportOf,
  type HoldChoice,
  type HoldKind,
  type PlanRunState,
  type PlanStep,
} from '../stepPlans';

const ARGS = {
  title: ' Newsletter ',
  steps: [{ title: 'Read notes', detail: 'Six files, read only' }, { title: ' Draft it ' }],
};
const PROPOSAL = {
  title: 'Newsletter',
  steps: [
    { title: 'Read notes', detail: 'Six files, read only' },
    { title: 'Draft it', detail: '' },
  ],
};

describe('readProposal', () => {
  it('trims a plan and gives a missing detail as empty', () => {
    expect(readProposal(ARGS)).toEqual({ value: PROPOSAL });
  });

  it('reads steps sent as JSON text', () => {
    expect(readProposal({ ...ARGS, steps: JSON.stringify(ARGS.steps) })).toEqual({ value: PROPOSAL });
  });

  it.each([
    [{ title: 'T', steps: [] }, /1 to 30/],
    [{ title: 'T', steps: Array.from({ length: 31 }, () => ({ title: 'x' })) }, /1 to 30/],
    [{ title: 'T', steps: '1. Read' }, /1 to 30/],
    [{ title: ' ', steps: [{ title: 'x' }] }, /^title/],
    [{ title: 'T', steps: [{ title: ' ' }] }, /steps\[0\]\.title/],
    [{ title: 'T', steps: [{ title: 'x', detail: 3 }] }, /steps\[0\]\.detail/],
    [{ title: 'T', steps: [{ title: 'x', detail: 'd'.repeat(1001) }] }, /over 1000/],
    [{ title: 'T', steps: [{ title: 'x', tool: 'y' }] }, /steps\[0\]\.tool/],
    [{ title: 'T', steps: [{ title: 'x' }], run: 1 }, /run/],
    [null, /required/],
  ])('refuses %j', (args, message) => {
    expect(readProposal(args)).toEqual({ error: expect.stringMatching(message) });
  });
});

describe('proposalOf', () => {
  const wrapped = (args: unknown, name = PROPOSE_PLAN_HERMES_NAME) => ({ calls: [{ name, arguments: args }] });

  it('reads a direct call and a deferred one', () => {
    expect(proposalOf(PROPOSE_PLAN_HERMES_NAME, ARGS)).toEqual(PROPOSAL);
    expect(proposalOf('tool_call', wrapped(ARGS))).toEqual(PROPOSAL);
    expect(proposalOf('tool_call', wrapped(JSON.stringify(ARGS)))).toEqual(PROPOSAL);
    expect(proposalOf('tool_call', { calls: JSON.stringify(wrapped(ARGS).calls) })).toEqual(PROPOSAL);
  });

  it('ignores other calls', () => {
    expect(proposalOf('tool_call', wrapped(ARGS, 'mcp__other__propose_plan'))).toBeNull();
    expect(proposalOf('tool_call', { calls: [...wrapped(ARGS).calls, ...wrapped(ARGS).calls] })).toBeNull();
    expect(proposalOf('mcp__other__propose_plan', ARGS)).toBeNull();
    expect(proposalOf('todo_list', ARGS)).toBeNull();
    expect(proposalOf(PROPOSE_PLAN_HERMES_NAME, { title: 'T' })).toBeNull();
    expect(proposalOf(PROPOSE_PLAN_HERMES_NAME, null)).toBeNull();
  });
});

const WIRE = { run_id: ' k3j9x2ab ', step_id: ' s2 ', summary: ' Drafted it ', outcome: 'done' };
const REPORT = { runId: 'k3j9x2ab', stepId: 's2', summary: 'Drafted it', outcome: 'done' };

describe('readStepReport', () => {
  it.each(['done', 'blocked', 'failed'])('reads a %s report with its ids and summary trimmed', (outcome) => {
    expect(readStepReport({ ...WIRE, outcome })).toEqual({ value: { ...REPORT, outcome } });
  });

  it('keeps a question only on a blocked step', () => {
    const asked = { ...WIRE, question: ' Which list? ' };
    expect(readStepReport({ ...asked, outcome: 'blocked' })).toEqual({
      value: { ...REPORT, outcome: 'blocked', question: 'Which list?' },
    });
    expect(readStepReport(asked)).toEqual({ value: REPORT });
    expect(readStepReport({ ...asked, outcome: 'failed' })).toEqual({ value: { ...REPORT, outcome: 'failed' } });
    expect(readStepReport({ ...WIRE, outcome: 'blocked', question: ' ' })).toEqual({
      value: { ...REPORT, outcome: 'blocked' },
    });
  });

  it('reads arguments sent as JSON text', () => {
    expect(readStepReport(JSON.stringify(WIRE))).toEqual({ value: REPORT });
  });

  it.each([
    [{ ...WIRE, run_id: ' ' }, /run_id/],
    [{ ...WIRE, step_id: 2 }, /step_id/],
    [{ ...WIRE, summary: undefined }, /summary/],
    [{ ...WIRE, summary: 'x'.repeat(4001) }, /summary/],
    [{ ...WIRE, outcome: 'skipped' }, /outcome/],
    [{ ...WIRE, outcome: 'blocked', question: 3 }, /question/],
    [{ ...WIRE, outcome: 'blocked', question: 'x'.repeat(1001) }, /question/],
    [{ ...WIRE, note: 'y' }, /note/],
    [null, /required/],
  ])('refuses %j', (args, message) => {
    expect(readStepReport(args)).toEqual({ error: expect.stringMatching(message) });
  });
});

describe('reportOf', () => {
  const wrapped = (args: unknown, name = FINISH_STEP_HERMES_NAME) => ({ calls: [{ name, arguments: args }] });

  it('reads a direct call and a deferred one', () => {
    expect(reportOf(FINISH_STEP_HERMES_NAME, WIRE)).toEqual(REPORT);
    expect(reportOf(FINISH_STEP_HERMES_NAME, JSON.stringify(WIRE))).toEqual(REPORT);
    expect(reportOf('tool_call', wrapped(WIRE))).toEqual(REPORT);
    expect(reportOf('tool_call', wrapped(JSON.stringify(WIRE)))).toEqual(REPORT);
    expect(reportOf('tool_call', { calls: JSON.stringify(wrapped(WIRE).calls) })).toEqual(REPORT);
  });

  it('ignores other calls', () => {
    expect(reportOf('tool_call', wrapped(WIRE, 'mcp__other__finish_step'))).toBeNull();
    expect(reportOf('tool_call', { calls: [...wrapped(WIRE).calls, ...wrapped(WIRE).calls] })).toBeNull();
    expect(reportOf('mcp__other__finish_step', WIRE)).toBeNull();
    expect(reportOf(PROPOSE_PLAN_HERMES_NAME, WIRE)).toBeNull();
    expect(reportOf(FINISH_STEP_HERMES_NAME, { run_id: 'a' })).toBeNull();
    expect(reportOf(null, null)).toBeNull();
  });
});

describe('changedStep', () => {
  const [step] = newStoredPlan(PROPOSAL).nodes;
  const later = { point: 'before_start', kind: 'wait_until', settings: { at: '9:00' } };

  it('replaces the rule at one point and keeps one it does not know', () => {
    const had: PlanStep = { ...step, rules: [later, { point: 'before_start', kind: 'tell_me' }] };
    const check = { point: 'before_start', kind: 'check_with_me' };
    expect(changedStep(had, { point: 'before_start', rule: check })?.rules).toEqual([later, check]);
    expect(changedStep(had, { point: 'before_start', rule: null })?.rules).toEqual([later]);
  });

  it('refuses a rule it can not save', () => {
    const criteria = (text: string, retries: number) => ({
      point: 'after_finish' as const,
      rule: { point: 'after_finish', kind: 'success_criteria', settings: { text, retries } },
    });
    expect(changedStep(step, criteria('Sent', 5))).not.toBeNull();
    expect(changedStep(step, criteria(' ', 2))).toBeNull();
    expect(changedStep(step, criteria('Sent', 6))).toBeNull();
    expect(changedStep(step, { point: 'before_start', rule: later })).toBeNull();
    expect(changedStep(step, { point: 'after_finish', rule: { point: 'before_start', kind: 'tell_me' } })).toBeNull();
  });

  it('sets and clears the note, model and skip', () => {
    const set = [{ note: ' Use British spelling ' }, { model: { slot: 'local' as const } }, { skip: true }].reduce(
      (s, change) => changedStep(s, change as never)!,
      step
    );
    expect(set).toMatchObject({ note: 'Use British spelling', model: { slot: 'local' }, skip: true });
    const cleared = [{ note: '' }, { model: null }, { skip: false }].reduce((s, c) => changedStep(s, c)!, set);
    expect(cleared).toEqual(step);
  });
});

const heldRun = (kind: HoldKind, nextAttempt = 1): PlanRunState => ({
  id: 'run12345',
  status: 'held',
  sessionId: 'session-1',
  chatSummary: '',
  steps: { s1: { state: 'done' }, s2: { state: 'waiting' } },
  hold: { id: 'hold-1', stepId: 's2', kind, nextAttempt },
});

describe('answerHold', () => {
  it('records the choice and keeps the note under the try it is sent with', () => {
    const had = heldRun('failed', 3);
    had.steps.s2.notes = { 1: 'Use the blue bucket.' };
    const answered = answerHold(had, 'hold-1', { choice: 'retry', note: ' Try the shed. ' });
    expect(answered?.answer).toEqual({ holdId: 'hold-1', choice: 'retry' });
    expect(answered?.steps.s2.notes).toEqual({ 1: 'Use the blue bucket.', 3: 'Try the shed.' });
    expect(answered?.steps.s1).toEqual(had.steps.s1);
  });

  it.each<[HoldKind, HoldChoice, boolean]>([
    ['before_step', 'go', true],
    ['unknown_rule', 'go', true],
    ['criteria', 'retry', true],
    ['blocked', 'reply', true],
    ['before_step', 'skip', false],
    ['before_step', 'stop', false],
    ['after_step', 'go', false],
    ['criteria', 'go', false],
  ])('after a %s hold, %s keeps its note: %s', (kind, choice, kept) => {
    const answered = answerHold(heldRun(kind), 'hold-1', { choice, note: 'A note' });
    expect(answered?.steps.s2.notes).toEqual(kept ? { 1: 'A note' } : undefined);
  });

  it('refuses a hold that is not open or already answered, and a choice its kind does not offer', () => {
    const open = heldRun('before_step');
    const answered = answerHold(open, 'hold-1', { choice: 'go' })!;
    expect(answerHold(open, 'hold-2', { choice: 'go' })).toBeNull();
    expect(answerHold(answered, 'hold-1', { choice: 'stop' })).toBeNull();
    expect(answerHold({ ...open, hold: undefined }, 'hold-1', { choice: 'go' })).toBeNull();
    for (const kind of Object.keys(HOLD_CHOICES) as HoldKind[]) {
      const accepted = (['go', 'skip', 'retry', 'reply', 'stop'] as const).filter((choice) =>
        answerHold(heldRun(kind), 'hold-1', { choice })
      );
      expect([...accepted].sort()).toEqual([...HOLD_CHOICES[kind]].sort());
    }
  });
});

describe('endRun', () => {
  it('leaves nothing waiting and no step working', () => {
    const run: PlanRunState = {
      ...heldRun('blocked'),
      steps: { s1: { state: 'done' }, s2: { state: 'running', summary: 'Half' }, s3: { state: 'waiting' } },
      answer: { holdId: 'hold-1', choice: 'stop' },
      waitingFor: 'approval',
    };
    expect(endRun(run, 'stopped')).toEqual({
      id: 'run12345',
      status: 'stopped',
      sessionId: 'session-1',
      chatSummary: '',
      steps: { s1: { state: 'done' }, s2: { state: 'failed', summary: 'Half' }, s3: { state: 'waiting' } },
    });
  });
});
