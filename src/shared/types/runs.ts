/**
 * A durable run's progress view, as main's progress bridge builds it from the run journal and the
 * run's live reports (ADR 0085 §3 and §8). The renderer reads these over `runs:list` and
 * `runs:changed`, and sends Stop, Try again and Give up back.
 */

export type RunProgressStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'stopped';

export type ProgressStepStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled';

export interface ProgressStep {
  id: string;
  status: ProgressStepStatus;
  /** The live detail line of a running step, or a done step's note. */
  detail?: string;
  /** Bytes moved so far on this step, such as a download. */
  bytes?: { done: number; total: number };
  /** Facts a step's result carries for the screen, such as images kept on removal. */
  extra?: Record<string, unknown>;
}

export interface ProgressFailure {
  /** The view step that failed. */
  step: string;
  message: string;
  logTail: string[];
  /** Facts a failure value carries for the screen, such as a rollback flag. */
  extra?: Record<string, unknown>;
}

export interface RunProgressView {
  runId: string;
  kind: string;
  subjects: string[];
  status: RunProgressStatus;
  /** The resource a waiting run needs, or `answer` when a reconcile couldn't tell. */
  waitingFor: string | null;
  steps: ProgressStep[];
  error?: ProgressFailure;
  /** Facts from the run's input the screen reads, such as an update's version. */
  facts?: Record<string, unknown>;
  /** Stop was asked and the run hasn't ended yet. */
  stopping: boolean;
  /** How a run this process ended on request ended: Stop on a waiting run, or Give up. */
  endedBy: 'stop' | 'give-up' | null;
  /**
   * The journal stopped taking this run's writes: the row stays live and resumes on the next
   * launch, but nothing runs it now.
   */
  lost: boolean;
  /** The run has ended, or is lost. */
  ended: boolean;
  /**
   * A stop asked on an earlier launch was cut off: Boundary closed before the stopped step
   * returned, so its cleanup may not have finished. The engine ended the run stopped on this
   * launch without running it again.
   */
  stopCutOff?: true;
  /** Set when Try again can't redo the run, because its input held something only the person can give again. */
  retryable?: false;
  createdAt: number;
}

/** What a step body passes to `report`: the view step it is on, and its detail line. */
export interface ProgressReport {
  step?: string;
  detail?: string;
  /** Bytes moved so far on `step`, or on the running step when `step` is left out. */
  bytes?: { done: number; total: number };
}
