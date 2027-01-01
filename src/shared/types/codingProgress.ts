/** The step a coding task is on: OpenCode's tool name and a short form of what it works on. */
export interface CodingProgressStep {
  tool: string;
  detail: string;
}

export type CodingProgressState =
  | 'working'
  | 'waiting-permission'
  | 'waiting-answer'
  | 'retrying'
  | 'done'
  | 'failed'
  | 'stopped';

/** What a coding task is doing, followed in its OpenCode session (coding task progress plan). */
export interface CodingProgressEvent {
  requestId: string;
  sessionId: string;
  taskId: string;
  /** The latest tool call that names the task; the panel sits under its card. */
  toolId: string;
  startedAt: number;
  /** When OpenCode last sent an event for the task. */
  lastActivityAt: number;
  endedAt?: number;
  state: CodingProgressState;
  /** The provider's error, while `retrying`. */
  retryMessage?: string;
  /** The running step, or the last one when none runs. */
  step?: CodingProgressStep;
  stepRunning: boolean;
  /** The end of the text the coding agent has written. */
  output: string;
  /** What **Open in OpenCode** opens. */
  openCodeSessionId: string;
}
