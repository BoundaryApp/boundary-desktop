/**
 * Steps of a project made from a folder on this Mac, shown in the new project sheet while
 * the create runs. Main sends the whole list on each change, keyed by the run id the
 * renderer passed in.
 */
import type { IpcOutcome } from '../ipc/result';

export type ProjectCreateStepId =
  /** A coding task is running and the user chose to wait for it. */
  | 'task'
  /** Another folder change is restarting the containers. */
  | 'queue'
  /** Recreating Hermes (and the coding agent) with the folder mounted. */
  | 'mount'
  /** Waiting for the restarted containers to answer. */
  | 'health'
  /** Checking the coding agent can open the folder. */
  | 'check'
  /** Making it the active project on the gateway. */
  | 'open';

export type ProjectCreateStepStatus = 'pending' | 'running' | 'waiting' | 'done' | 'error';

export interface ProjectCreateStep {
  id: ProjectCreateStepId;
  status: ProjectCreateStepStatus;
}

/**
 * How a create ended: the project, or the message the sheet shows. `gaveUp` marks a create the
 * person gave up (or that another stack location's start stopped): the sheet closes on it.
 */
export type ProjectCreateOutcome =
  | Extract<IpcOutcome<{ projectId: string; codingError?: string }>, { success: true }>
  | { success: false; error: string; gaveUp?: true };

export interface ProjectCreateProgressEvent {
  runId: string;
  steps: ProjectCreateStep[];
  /** The run waits for the agent stack to start. */
  waiting?: 'stack';
  /** Set once the run has ended. */
  ended?: ProjectCreateOutcome;
}

/** What the sheet reopens on after a relaunch. `runId` is the progress key (`input.requestId`, else the engine run id). */
export interface ProjectCreateRunning {
  runId: string;
  name: string;
  hostPath: string;
  coding: boolean;
  event: ProjectCreateProgressEvent;
}

/** What to do when a coding task is running: stop it, or wait for it to finish. */
export type ProjectCreateWhenBusy = 'stop' | 'wait';
