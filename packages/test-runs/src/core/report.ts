/**
 * `not-observed`: the tester wasn't watching when it happened. It never fails the run.
 * `no-answer`: an approval card timed out unanswered; `declined` is an explicit Decline.
 */
export type StepStatus = 'passed' | 'failed' | 'skipped' | 'declined' | 'no-answer' | 'not-observed';

/** Most characters a note on an answer keeps. */
export const MAX_NOTE_CHARS = 500;

export interface StepReport {
  id: string;
  role: string;
  kind: 'action' | 'expect' | 'human' | 'agent' | 'ready';
  status: StepStatus;
  /** From the runner's clock, in milliseconds. */
  start: number;
  duration: number;
  /** The timeout the runner gave an action step, or an expect step's `within`, in milliseconds. */
  timeoutMs?: number;
  observed?: unknown;
  error?: string;
  answer?: string;
  /** `allowed-at-start`: allowed on the role's start card, with no card of its own. */
  approvals?: Record<string, 'allowed' | 'allowed-at-start' | 'declined' | 'no-answer'>;
  agentJudged?: boolean;
  /** The tester's note on their answer, scrubbed on their machine, at most MAX_NOTE_CHARS characters. */
  note?: string;
  /** Set when the answer was changed after the step ended: the answer it replaced and when. */
  corrected?: { from: string; at: number };
  /**
   * Set on a step whose act timed out and then settled before the report was written: whether the
   * act succeeded, and how long after the timeout it settled, in milliseconds.
   */
  late?: { ok: boolean; afterMs: number };
}

/** A run's backup of what it keeps. `error` is set when putting it back failed. */
export interface RunReportBackup {
  kind: string;
  scopes: string[];
  bytes: number;
  takeSeconds: number;
  restoreSeconds?: number;
  restored: boolean;
  error?: string;
}

/** One end and restart of the app during a run. Times are from the runner's clock, in milliseconds. */
export interface RelaunchRecord {
  step: string;
  end: 'quit' | 'kill';
  /** Where a cut-off hook ended the process, as the host described it. */
  cut?: Record<string, string>;
  endedAt: number;
  backAt: number;
  downMs: number;
}

export interface RunReport {
  format: string;
  package: { id: string; title: string; hash: string };
  run: string;
  start: number;
  stop: number;
  status: 'passed' | 'failed' | 'declined' | 'no-answer' | 'stopped';
  roles: Record<string, { identity: string; name: string }>;
  steps: StepReport[];
  appStatus: Record<string, { start?: unknown; end?: unknown }>;
  logs: Record<string, unknown[]>;
  /** Set when the app ended and restarted during the run, one record per restart. */
  relaunches?: RelaunchRecord[];
  /** How many steps ended `not-observed`; set only when there are any. */
  notObserved?: number;
  /** Set when the run's destroys warning was confirmed, with the time of the answer. */
  destructive?: { confirmed: true; at: number };
  /** Set when the run backed up what it keeps: what, how big and how long, never where. */
  backup?: RunReportBackup;
  /** Cleanup counts per role, for roles whose cleanup the caller ran and reported; `left` names what the role's cleanup couldn't remove. */
  cleanup?: Record<string, { removed: number; failed: number; ended?: string; left?: { circle: string; name: string }[] }>;
}
