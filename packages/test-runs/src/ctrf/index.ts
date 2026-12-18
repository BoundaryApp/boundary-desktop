/**
 * A run report in the Common Test Report Format, so CTRF dashboards and summaries read runs.
 * Written by hand to CTRF spec 0.3.0 (github.com/ctrf-io/ctrf, schema/ctrf.schema.json at tag
 * v0.3.0): each step is one test, and a test-runs status CTRF has no word for is `other`, with the
 * test-runs word in `rawStatus`.
 */
import type { RunReport, StepStatus } from '../core';

export type CtrfStatus = 'passed' | 'failed' | 'skipped' | 'pending' | 'other';

export interface CtrfTest {
  name: string;
  status: CtrfStatus;
  /** Milliseconds. */
  duration: number;
  rawStatus?: string;
  message?: string;
  suite?: string[];
  start?: number;
  stop?: number;
  extra?: Record<string, unknown>;
}

export interface CtrfReport {
  reportFormat: 'CTRF';
  specVersion: '0.3.0';
  runId?: string;
  results: {
    tool: { name: string; version?: string };
    summary: { tests: number; passed: number; failed: number; skipped: number; pending: number; other: number; start: number; stop: number };
    tests: CtrfTest[];
    extra?: Record<string, unknown>;
  };
}

const CTRF_STATUS: Record<StepStatus, CtrfStatus> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  declined: 'other',
  'no-answer': 'other',
  'not-observed': 'other',
};

export function toCtrf(report: RunReport, tool: { name: string; version?: string }): CtrfReport {
  const tests = report.steps.map((step): CtrfTest => {
    const status = CTRF_STATUS[step.status];
    const extra = {
      ...(step.answer !== undefined ? { answer: step.answer } : {}),
      ...(step.note !== undefined ? { note: step.note } : {}),
    };
    return {
      name: `${step.role}: ${step.id}`,
      status,
      duration: Math.round(step.duration),
      start: Math.round(step.start),
      stop: Math.round(step.start + step.duration),
      suite: [step.role],
      ...(status === 'other' ? { rawStatus: step.status } : {}),
      ...(step.error !== undefined ? { message: step.error } : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
  });
  const count = (status: CtrfStatus): number => tests.filter((t) => t.status === status).length;
  return {
    reportFormat: 'CTRF',
    specVersion: '0.3.0',
    runId: report.run,
    results: {
      tool: { name: tool.name, ...(tool.version !== undefined ? { version: tool.version } : {}) },
      summary: {
        tests: tests.length,
        passed: count('passed'),
        failed: count('failed'),
        skipped: count('skipped'),
        pending: count('pending'),
        other: count('other'),
        start: report.start,
        stop: report.stop,
      },
      tests,
      extra: { package: report.package, status: report.status, format: report.format },
    },
  };
}
