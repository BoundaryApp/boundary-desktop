import type { RelaunchRecord, RunReport } from './report';

/** What a run needs to continue after the app ended: the runner's state between two steps. */
export interface RunCheckpoint {
  format: 1;
  /** Index into `pkg.steps` of the next step the main loop reaches. */
  next: number;
  vars: Record<string, string>;
  /** Steps, `appStatus.start`, logs and relaunches so far. */
  report: RunReport;
  ran: string[];
  halted: boolean;
  skippingFrom: string | null;
  cursors: Record<string, number>;
  notReady: string[];
  /** Id of the relaunch step about to run; its result comes from the next process. */
  ending?: string;
}

/** How a relaunch step ended, as the next process reports it. */
export interface ResumeEnded {
  status: 'passed' | 'failed';
  observed?: unknown;
  error?: string;
  relaunch?: RelaunchRecord;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** The checkpoint a stored value holds, or null when its shape is wrong. Checks shape, not contents. */
export function readCheckpoint(value: unknown): RunCheckpoint | null {
  if (!isRecord(value) || value.format !== 1) return null;
  const { next, vars, report, ran, halted, skippingFrom, cursors, notReady, ending } = value;
  if (typeof next !== 'number' || !Number.isInteger(next) || next < 0) return null;
  if (!isRecord(vars) || !Object.values(vars).every((v) => typeof v === 'string')) return null;
  if (!isRecord(report) || !Array.isArray(report.steps) || !isRecord(report.appStatus) || !isRecord(report.logs)) return null;
  if (!isStrings(ran) || typeof halted !== 'boolean') return null;
  if (skippingFrom !== null && typeof skippingFrom !== 'string') return null;
  if (!isRecord(cursors) || !Object.values(cursors).every((v) => typeof v === 'number')) return null;
  if (!isStrings(notReady)) return null;
  if (ending !== undefined && typeof ending !== 'string') return null;
  return value as unknown as RunCheckpoint;
}
