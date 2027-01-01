import { describe, expect, it } from 'vitest';
import { FINISH_STEP_HERMES_NAME, type PlanStep, type StoredPlan } from '../../../../../shared/stepPlans';
import type { TranscriptRow } from '../hermesTranscriptMap';
import { promptMark, stepFate, stepPrompt } from '../planRunTurn';

const step = (id: string, title: string, extra: Partial<PlanStep> = {}): PlanStep => ({
  type: 'step',
  id,
  title,
  detail: `Detail of ${title}`,
  rules: [
    { point: 'before_start', kind: 'check_with_me' },
    { point: 'after_finish', kind: 'success_criteria', settings: { text: 'CRITERIA-TEXT' } },
  ],
  ...extra,
});

const plan: StoredPlan = {
  format: 2,
  title: 'Spring clean',
  nodes: [step('s1', 'Sweep'), step('s2', 'Mop'), step('s3', 'Dust')],
};

describe('stepPrompt', () => {
  const first = stepPrompt({
    runId: 'run12345',
    step: plan.nodes[0],
    attempt: 1,
    notes: [],
    first: { plan, chatSummary: 'The user wants a tidy shed.' },
  });
  const later = stepPrompt({ runId: 'run12345', step: plan.nodes[1], attempt: 1, notes: [] });

  it('gives the plan’s step titles, the chat summary and step 1 first', () => {
    for (const text of ['Spring clean', 'Sweep', 'Mop', 'Dust', 'The user wants a tidy shed.', 'Detail of Sweep']) {
      expect(first).toContain(text);
    }
    expect(first).not.toContain('Detail of Mop');
  });

  it('gives one step after that', () => {
    expect(later).toContain('Detail of Mop');
    for (const text of ['Spring clean', 'Sweep', 'Dust', 'tidy shed']) expect(later).not.toContain(text);
  });

  it('says a note once', () => {
    const text = stepPrompt({
      runId: 'run12345',
      step: step('s2', 'Mop', { note: 'Use the blue bucket.' }),
      attempt: 1,
      notes: ['Use the blue bucket.', 'Skip the porch.'],
    });
    expect(text.split('Use the blue bucket.')).toHaveLength(2);
    expect(text.split('Skip the porch.')).toHaveLength(2);
  });

  it('names no rule', () => {
    for (const text of [first, later]) {
      expect(text).not.toMatch(/check_with_me|success_criteria|CRITERIA-TEXT|Check with me|Success criteria/i);
    }
  });

  it('asks for finish_step with both ids and ends with the mark', () => {
    for (const [text, id] of [
      [first, 's1'],
      [later, 's2'],
    ]) {
      expect(text).toContain('finish_step');
      expect(text).toContain('run_id "run12345"');
      expect(text).toContain(`step_id "${id}"`);
      expect(text.endsWith(promptMark('run12345', id, 1))).toBe(true);
    }
    expect(promptMark('run12345', 's2', 3)).toBe('run run12345, step s2, try 3');
  });

  it('says a cut-off step was interrupted', () => {
    const text = stepPrompt({ runId: 'run12345', step: plan.nodes[1], attempt: 2, notes: [], interrupted: true });
    expect(text).toContain(
      'This step was interrupted. Some of it may already be done. Check before repeating anything, then finish it.'
    );
    expect(later).not.toContain('interrupted');
  });
});

describe('stepFate', () => {
  const mark = promptMark('run12345', 's1', 1);
  const asked: TranscriptRow = { role: 'user', text: `Do it.\n\n${mark}` };
  const said: TranscriptRow = { role: 'assistant', text: 'Swept.' };
  const report = (runId = 'run12345', stepId = 's1'): TranscriptRow => ({
    role: 'tool',
    name: FINISH_STEP_HERMES_NAME,
    args: { run_id: runId, step_id: stepId, summary: 'Swept the floor.', outcome: 'done' },
  });
  const fate = (rows: TranscriptRow[], over: Partial<Parameters<typeof stepFate>[0]> = {}) =>
    stepFate({
      rows,
      runId: 'run12345',
      stepId: 's1',
      promptMark: mark,
      running: false,
      autoContinue: false,
      quitDuringStep: false,
      ...over,
    });
  const done = { runId: 'run12345', stepId: 's1', summary: 'Swept the floor.', outcome: 'done' };

  it('finds the step’s report, ahead of everything else', () => {
    expect(fate([asked, report()], { running: true, quitDuringStep: true })).toEqual({
      kind: 'reported',
      report: done,
    });
  });

  it('takes the last of two reports', () => {
    const blocked: TranscriptRow = { ...report(), args: { ...report().args, outcome: 'blocked', question: 'Which mop?' } };
    expect(fate([asked, report(), blocked])).toMatchObject({ report: { outcome: 'blocked', question: 'Which mop?' } });
  });

  it('finds a report made through tool_call', () => {
    const row = report();
    const bridged: TranscriptRow = {
      role: 'tool',
      name: 'tool_call',
      args: { calls: [{ name: row.name, arguments: row.args }] },
    };
    expect(fate([asked, bridged])).toEqual({ kind: 'reported', report: done });
  });

  it('is going while a turn runs or Hermes continues it', () => {
    expect(fate([asked, said], { running: true })).toEqual({ kind: 'going' });
    expect(fate([asked], { autoContinue: true })).toEqual({ kind: 'going' });
  });

  it('is not sent with no row holding the mark', () => {
    expect(fate([])).toEqual({ kind: 'not-sent' });
    expect(fate([{ role: 'user', text: 'hello' }, said])).toEqual({ kind: 'not-sent' });
  });

  it('ended with the last reply’s text', () => {
    expect(fate([asked, { role: 'tool', name: 'terminal', args: {} }, said])).toEqual({
      kind: 'ended',
      text: 'Swept.',
    });
  });

  it('is cut off after a quit that stopped the stack', () => {
    expect(fate([asked, said], { quitDuringStep: true })).toEqual({ kind: 'cut-off' });
  });

  it('is cut off when Hermes marked the reply interrupted', () => {
    expect(fate([asked, { ...said, display_metadata: { interrupted: true } }])).toEqual({ kind: 'cut-off' });
  });

  it('is cut off when the turn has no reply', () => {
    expect(fate([asked])).toEqual({ kind: 'cut-off', noReply: true });
    expect(fate([asked, said, { role: 'tool', name: 'terminal', args: {} }])).toEqual({ kind: 'cut-off', noReply: true });
  });

  it('ignores another run’s report and another step’s', () => {
    expect(fate([asked, report('other000'), report('run12345', 's2'), said])).toEqual({
      kind: 'ended',
      text: 'Swept.',
    });
  });

  const asksMore: TranscriptRow = { role: 'user', text: 'What about the porch?' };

  it('is not ended by the reply to what the user asked after a cut-off', () => {
    const tool: TranscriptRow = { role: 'tool', name: 'terminal', args: {} };
    expect(fate([asked, tool, tool, asksMore, said])).toEqual({ kind: 'cut-off', noReply: true });
  });

  it('is not cut off by the user’s own later turn', () => {
    const theirs: TranscriptRow = { role: 'assistant', text: 'Porch…', display_metadata: { interrupted: true } };
    expect(fate([asked, said, asksMore, theirs])).toEqual({ kind: 'ended', text: 'Swept.' });
  });

  it('finds a report made after the user’s message', () => {
    expect(fate([asked, asksMore, report()])).toEqual({ kind: 'reported', report: done });
  });

  it('reads only the latest try', () => {
    const second = promptMark('run12345', 's1', 2);
    const again: TranscriptRow = { role: 'user', text: `Again.\n\n${second}` };
    expect(fate([asked, report(), again], { promptMark: second })).toEqual({ kind: 'cut-off', noReply: true });
  });

  it('reads a turn Hermes continued, whose row repeats the prompt', () => {
    const continued: TranscriptRow = {
      role: 'user',
      text: `[System note: interrupted]\n\nDo it.\n\n${mark}`,
      display_kind: 'auto_continue',
    };
    expect(fate([asked, { ...said, display_metadata: { interrupted: true } }, continued, said])).toEqual({
      kind: 'ended',
      text: 'Swept.',
    });
  });
});
