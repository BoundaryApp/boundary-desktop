/** What a host shows of runs: the conductor's state, the tester's run, and the start input it takes back. */
import type { RunReport, StepReport } from './core';
import type { OutlineStep } from './tester';

/** The run this machine conducts, or its last one. */
export type ConductorState = {
  run: string;
  packageId: string;
  title: string;
  steps: StepReport[];
  total: number;
  status: 'starting' | 'running' | 'done';
  reportPath?: string;
  error?: string;
  /** Tester role to the name of who plays it; set once the testers have allowed the run. */
  testers?: Record<string, string>;
  /** The saved report's status, once a run that started is done. */
  outcome?: RunReport['status'];
  /** Every step of the package, in order, with the part it falls in. */
  outline: OutlineStep[];
  /** Part names; `outline[].part` indexes this. */
  parts: string[];
  /** The step running now and when it started; null between steps and once the run is done. */
  active: { id: string; since: number } | null;
  /**
   * The card open on a tester's machine that the run waits on: the oldest when several are open.
   * Null when none is, and always once the run is done. Cards on this machine don't count.
   */
  waiting: Waiting | null;
  /** Set when the run went on in this process after the app ended and started again. */
  continued?: true;
  /** Set while the backup of what the package keeps is taken or put back. */
  backup?: { doing: 'taking' | 'restoring'; since: number };
} | null;

/** A card open on a tester's machine; `action` is set for an approval. `since` is when it was sent. */
export interface Waiting {
  who: string;
  kind: 'start' | 'approval' | 'ready' | 'question';
  action?: string;
  since: number;
}

export interface StartInput {
  packageId: string;
  /** Null for a package whose roles are all the developer: it runs on this machine alone. */
  channel: string | null;
  /** Tester role name to the peer that plays it. Developer roles are this machine. */
  assignments: Record<string, string>;
  /**
   * The start card's Clear button: remove what earlier runs left on each machine before the first
   * step. Without it, leftovers fail the start with code `leftovers`.
   */
  clearLeftovers?: boolean;
  /** The start card's Start anyway button: go on although leftovers remain, after a clear that couldn't remove them. */
  ignoreLeftovers?: boolean;
  /** Ask me before my steps: approval cards for this machine's own roles. Off: Start allows them. */
  askOwnSteps?: boolean;
}

/**
 * A refused start. `code` is `leftovers` when an earlier run left state on a machine; `leftovers`
 * then holds each role's counts, for the start card to show next to its Clear button.
 */
export type StartResult<L = unknown> =
  | { ok: true; run: string }
  | {
      ok: false;
      error: string;
      code?: 'leftovers';
      leftovers?: Record<string, L>;
      /** Per role, the keys a clear couldn't remove; the screen can offer to start anyway (`ignoreLeftovers`). */
      failed?: Record<string, string[]>;
    };

/** The run this machine is a tester in. */
export interface TesterRunInfo {
  run: string;
  title: string;
  developer: string;
  channel: string;
  channelName: string;
  /** The tester allowed the run's approval steps on its start card and hasn't taken it back. */
  allowSteps: boolean;
  /** The questions this machine answered, in the order asked, for Change answer. */
  answers: TesterAnswer[];
}

/** A question this tester answered: the package's text, the answer it holds and the answers on offer. */
export interface TesterAnswer {
  step: string;
  ask: string;
  answer: string;
  offered: string[];
  /** The answer was changed after the card. */
  corrected: boolean;
}

export interface TesterRunSummary {
  run: string;
  packageId: string;
  title: string;
  developer: string;
  channel: string;
  start: number;
  stop: number;
  endedBy: string;
  /** What the tester's machine sent the developer. */
  sent: { step: string; action: string; at: number; data: unknown }[];
}

/** A report this machine saved as the conductor. */
export interface ReportEntry {
  run: string;
  packageId: string;
  title: string;
  status: string;
  path: string;
  at: number;
  /** The package hash of the run. */
  hash?: string;
}
