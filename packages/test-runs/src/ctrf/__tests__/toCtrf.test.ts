import { describe, expect, it } from 'vitest';
import type { RunReport, StepReport, StepStatus } from '../../core';
import { toCtrf } from '..';

const step = (id: string, role: string, status: StepStatus, over: Partial<StepReport> = {}): StepReport => ({
  id,
  role,
  kind: 'action',
  status,
  start: 1_000,
  duration: 250,
  ...over,
});

const REPORT: RunReport = {
  format: 'fixture-report/1',
  package: { id: 'echo', title: 'Echo', hash: 'h'.repeat(64) },
  run: '0123456789abcdef',
  start: 1_000,
  stop: 9_000,
  status: 'failed',
  roles: { lead: { identity: 'a', name: 'Dana' }, peer: { identity: 'b', name: 'Sam' } },
  steps: [
    step('do', 'lead', 'passed'),
    step('check', 'peer', 'failed', { error: 'Timed out' }),
    step('later', 'peer', 'skipped', { error: 'Not run' }),
    step('approve', 'peer', 'declined'),
    step('ask', 'peer', 'no-answer', { kind: 'human' }),
    step('watch', 'peer', 'not-observed', { kind: 'human', answer: 'Missed it', note: 'Looked away' }),
  ],
  appStatus: {},
  logs: {},
};

describe('toCtrf', () => {
  const ctrf = toCtrf(REPORT, { name: 'test-runs', version: '1.2.3' });

  it('is a CTRF 0.3.0 report for the run', () => {
    expect(ctrf).toMatchObject({ reportFormat: 'CTRF', specVersion: '0.3.0', runId: REPORT.run });
    expect(ctrf.results.tool).toEqual({ name: 'test-runs', version: '1.2.3' });
  });

  it('counts each CTRF status, with the run’s start and stop', () => {
    expect(ctrf.results.summary).toEqual({ tests: 6, passed: 1, failed: 1, skipped: 1, pending: 0, other: 3, start: 1_000, stop: 9_000 });
  });

  it('makes one test per step, named by role and step, with the role as suite', () => {
    expect(ctrf.results.tests.map((t) => t.name)).toEqual(['lead: do', 'peer: check', 'peer: later', 'peer: approve', 'peer: ask', 'peer: watch']);
    expect(ctrf.results.tests[1]).toEqual({ name: 'peer: check', status: 'failed', duration: 250, start: 1_000, stop: 1_250, suite: ['peer'], message: 'Timed out' });
  });

  it('maps declined, no-answer and not-observed to other, keeping the test-runs word in rawStatus', () => {
    expect(ctrf.results.tests.slice(3).map((t) => [t.status, t.rawStatus])).toEqual([
      ['other', 'declined'],
      ['other', 'no-answer'],
      ['other', 'not-observed'],
    ]);
    expect(ctrf.results.tests[0].rawStatus).toBeUndefined();
  });

  it('puts a human step’s answer and note in extra', () => {
    expect(ctrf.results.tests[5].extra).toEqual({ answer: 'Missed it', note: 'Looked away' });
    expect(ctrf.results.tests[0].extra).toBeUndefined();
  });
});
