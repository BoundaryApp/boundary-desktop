import type { PackageVocabulary, RunReport, TestPackage } from './core';
import type { PeerRef } from './protocol';
import type { DescribeAction } from './tester';
import type { TesterRunSummary } from './view';

export type * from './view';

/** A cleanup failure as the host driver reports it; the host's own type may add fields. */
export interface CleanupFailure {
  key: string;
  error: string;
  code?: string;
}

/** What cleanup left on the conductor's machine, as the report lists it. */
export type CleanupLeft = NonNullable<NonNullable<RunReport['cleanup']>[string]['left']>;

/** How the host counts and words what earlier runs left on a machine. */
export interface LeftoverPolicy<L> {
  /** A role's leftovers-query answer; a field that is missing or the wrong type counts as none. */
  read(data: unknown): L;
  total(left: L): number;
  /** Numbers only, for the log. */
  counts(left: L): Record<string, number>;
  /** Why the start was refused, naming each machine that has leftovers and what they are. */
  message(stuck: { who: string; left: L }[]): string;
}

/** The host's wording for what the conductor and the tester host tell people. */
export interface HostText {
  /** The start names a package this build doesn't have. */
  packageMissing: string;
  /** A run with testers started without a channel. */
  chooseChannel: string;
  /** A run with testers started while the transport is down. */
  transportDown: string;
  /** Where a developer role's destructive steps happen, on the warning card. */
  here: string;
  /** A tester refused the start; `reason` is the wire's refusal reason. */
  refusal(name: string, reason: string, minAppVersion: string | undefined): string;
  /** Why a tester left the run: its `stopped` reason, or `offline`. */
  halt(name: string, by: string): string;
  /** Every tester reads offline because this machine's own transport is down. */
  connectionLost: string;
  /** A developer-only action or query a tester was asked to run. */
  developerOnly(name: string): string;
  /** The offline action asked of the conductor's own role. */
  testerOnly(name: string): string;
  /** A tester didn't answer `end`. */
  testerNoAnswer: string;
  /** The tester's `end` cleanup failed as a whole. */
  testerCleanupFailed: string;
  /** A call threw on the tester's machine. */
  testerCouldntRun: string;
  /** An action the tester's gate has no grant for. */
  notApproved: string;
  /** A correction from a machine that isn't in a run. */
  notInRun: string;
  /** The conductor's correction names a step that isn't one of its own roles' questions. */
  notThisRole: string;
  /** The card's name for a scope a role keeps. */
  keepScope(scope: string): string;
  /** A run that couldn't go on after the app ended: the step it ended during. */
  endedDuring(step: string): string;
  /** A package that ends the app, on a host that can't store a run between processes. */
  noCheckpoints: string;
}

export const MACHINE_TEXT: HostText = {
  packageMissing: 'That test package isn’t in this build.',
  chooseChannel: 'Choose a channel for the testers.',
  transportDown: 'The connection to testers isn’t running.',
  here: 'On this machine',
  refusal(name, reason, minAppVersion) {
    switch (reason) {
      case 'off':
        return `Test runs aren’t allowed from this channel on ${name}’s machine.`;
      case 'declined':
        return `${name} declined the run.`;
      case 'busy':
        return `${name}’s machine is already in a test run.`;
      case 'package':
        return `${name}’s machine doesn’t have this package.`;
      case 'version':
        return minAppVersion === undefined
          ? `${name}’s app is too old for this package.`
          : `${name}’s app is too old for this package, which needs ${minAppVersion} or later.`;
      case 'no answer':
        return `${name} didn’t answer.`;
      default:
        return `${name}’s machine refused the test run.`;
    }
  },
  halt: (name, by) => (by === 'offline' ? `${name}’s machine went offline.` : `${name}’s machine stopped the run (${by}).`),
  connectionLost: 'This machine lost its connection to the testers.',
  developerOnly: (name) => `${name} runs only on the developer’s machine.`,
  testerOnly: (name) => `${name} runs only on a tester’s machine.`,
  testerNoAnswer: 'The tester’s machine didn’t answer.',
  testerCleanupFailed: 'Cleanup failed on this machine.',
  testerCouldntRun: 'The tester’s machine couldn’t run that.',
  notApproved: 'Not approved on this machine.',
  notInRun: 'This machine isn’t in a test run.',
  notThisRole: 'That step isn’t one of this machine’s questions.',
  keepScope: (scope) => scope,
  endedDuring: (step) => `The app ended during ${step}.`,
  noCheckpoints: 'This build can’t carry a run across a restart.',
};

/**
 * What the host app decides for the conductor and the tester host: names, compatibility, wording,
 * leftovers and cleanup. `L` is the host's leftover counts; `F` its cleanup failure.
 */
export interface HostPolicy<L = unknown, F extends CleanupFailure = CleanupFailure> {
  vocabulary: PackageVocabulary & {
    /** Actions and queries only the conductor's own role may use; testers refuse them. */
    developerOnlyActions: readonly string[];
    developerOnlyQueries: readonly string[];
    /** The action the runner's closing status check calls. */
    statusAction: string;
    /** The query that reads a machine's leftovers, and the action that clears them. */
    leftoversQuery: string;
    clearLeftoversAction: string;
  };
  /** The report's `format`. */
  reportFormat: string;
  /** Why this build can't take a package as a tester (format, version), or null. */
  packageRefusal(pkg: TestPackage): string | null;
  /** Why this build can't start a package that names a flag in `requiresFlag`, or null. */
  flagRefusal(pkg: TestPackage): string | null;
  /** Whether cards may carry part fields for a package with this `minAppVersion`. */
  partCards(minAppVersion: string | undefined): boolean;
  /** The longest an offline action may keep a tester away. */
  maxOfflineBackMs: number;
  /** The host's wording for an action, on approval cards and in the step list. */
  describeAction: DescribeAction;
  /** One line per kind of thing a run will do on a machine, for its start card. */
  describeStart(pkg: TestPackage, roles: readonly string[]): string[];
  leftovers: LeftoverPolicy<L>;
  /**
   * What the conductor's own cleanup left, for the report, and the text the run ends with when
   * something stayed. A backup that wasn't put back takes precedence over this text.
   */
  cleanupLeft(failed: readonly F[]): { left: CleanupLeft; error?: string };
  /** Overrides for the default wording. */
  text?: Partial<HostText>;
}

/** The tester's consent settings and its run history. */
export interface TesterPolicy {
  /** Whether a run from this channel may ask to start at all. */
  allows(from: PeerRef): boolean;
  /** Calls `fn` when a channel's permission changes; a run from a channel turned off ends. */
  onChange(fn: (channel: string, on: boolean) => void): () => void;
  recordRun(summary: TesterRunSummary): void;
}

/** The host's wording with its overrides applied. */
export function hostText(policy: Pick<HostPolicy, 'text'>): HostText {
  return { ...MACHINE_TEXT, ...policy.text };
}
