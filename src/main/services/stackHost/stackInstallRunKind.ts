/**
 * The SSH stack install as a durable run (ADR 0085): kind `stack.ssh-install`, whose journal steps
 * are `launch` (download, copy and start `install.sh` detached on the host), `follow` (read its
 * log until it ends) and `cleanup` (remove the run folder). The folder stays on the host until the
 * outcome is journaled, so a relaunch can read the outcome again.
 *
 * Kind, step keys and inputs are journal format: changing them needs a new definition `version`.
 */
import type { ReconcileAnswer, RunDefinition, StepScope } from 'durable-runs';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../shared/assistantStackConstants';
import { sshLocationLabel, type SshStackHostLocation } from '../../../shared/types/stackHostLocation';
import { INSTALL_STEP_PLAN, type StackInstallJobState } from '../../../shared/types/stackLocation';
import type { ProgressReport } from '../../../shared/types/runs';
import { errorText } from '../../../shared/utils/errorText';
import { isRecord } from '../../../shared/utils/isRecord';
import type { FailureValue, PlannedStep, RunProgressType, StepNote } from '../runs/runProgress';
import type { SshConnection } from './sshConnection';
import {
  STACK_INSTALL_TIMEOUT_MS,
  StackInstallError,
  type FollowStackInstallDeps,
  type hasInstallLog,
  type InstalledStack,
  type LaunchStackInstallDeps,
  type removeRunFolder,
  type runFolderExists,
  type StackInstallResult,
} from './sshStackInstall';
import type { StackRelease } from './stackRelease';
import type { SshResource } from './stackInstallConnector';

export const STACK_INSTALL = 'stack.ssh-install';
export const STACK_INSTALL_DEDUPE = 'stack-install';

export interface StackInstallRunInput {
  location: SshStackHostLocation;
  kind: 'install' | 'upgrade';
  leaveOutModels: boolean;
  /** A run started before the durable journal, taken over from the stored `installRun`. */
  adopted?: { runFolder: string; startedAt: number; version: string };
}

/** What the job state's `error` holds. */
export type InstallFailure = NonNullable<StackInstallJobState['error']>;

export interface LaunchResult {
  runFolder: string;
  startedAt: number;
  version: string;
}

export type LaunchStepResult = LaunchResult | { failed: InstallFailure };
export type FollowStepResult = { done: StackInstallResult; note?: string } | { failed: InstallFailure };
export type CleanupStepResult = { ok: true };
export type StackInstallRunOutput = { result: 'done' } | { result: 'failed' } | { failed: InstallFailure };

export interface StackInstallRunDeps {
  fetchRelease(signal: AbortSignal): Promise<StackRelease>;
  launch(d: LaunchStackInstallDeps): Promise<{ runFolder: string; startedAt: number }>;
  follow(d: FollowStackInstallDeps): Promise<StackInstallResult>;
  hasInstallLog: typeof hasInstallLog;
  runFolderExists: typeof runFolderExists;
  removeRunFolder: typeof removeRunFolder;
  readInstalled(connection: SshConnection, stackRoot: string): Promise<InstalledStack>;
  /** Null on a stopping reason, the deadline or an abort; the connector keeps the new connection. */
  reconnect(signal: AbortSignal, deadline: number): Promise<SshConnection | null>;
  report(runId: string, scope: StepScope, report: ProgressReport): void;
  suspended(): boolean;
  now(): number;
}

const REPEAT = { onResume: 'repeat' } as const;
const never = new Promise<never>(() => undefined);

/** `install.sh`'s own failures, after which its run folder holds nothing worth keeping. */
const INSTALL_SH_FAILURES = new Set([
  'bad_input',
  'command_failed',
  'unsupported_host',
  'checksum_mismatch',
  'busy',
  'doctor_failed',
  'no_result',
]);

/** A launch result's shape, so a failure value never passes for one. */
function isLaunchResult(value: unknown): value is LaunchResult {
  return isRecord(value) && typeof value.runFolder === 'string' && typeof value.startedAt === 'number';
}

function failureOf(error: unknown, step: string | null): InstallFailure {
  if (error instanceof StackInstallError) {
    return {
      code: error.code,
      message: error.message,
      step: error.step ?? step,
      logTail: error.logTail,
      rolledBack: error.rolledBack,
      backup: error.backup,
      runFolder: error.runFolder,
    };
  }
  return { code: 'failed', message: errorText(error), step, logTail: [], rolledBack: false, backup: null, runFolder: null };
}

const plainFailure = (code: string, message: string): InstallFailure => ({
  code,
  message,
  step: null,
  logTail: [],
  rolledBack: false,
  backup: null,
  runFolder: null,
});

export function stackInstallDefinition(deps: StackInstallRunDeps): RunDefinition<StackInstallRunInput, unknown> {
  return {
    kind: STACK_INSTALL,
    version: 1,
    run: async (ctx, input): Promise<StackInstallRunOutput> => {
      const ssh = await ctx.need<SshResource>('ssh');
      if ('failed' in ssh) return { failed: plainFailure(ssh.failed.reason, ssh.failed.message) };
      // One holder for the reconcile and every step: a reconnect replaces it.
      let connection = ssh.connection;
      const hostLabel = sshLocationLabel(input.location);
      const reporter = (scope: StepScope) => (r: ProgressReport) => deps.report(ctx.runId, scope, r);
      const timeLimit = (startedAt: number) => startedAt + STACK_INSTALL_TIMEOUT_MS;

      const launched = await ctx.step<LaunchStepResult>(
        'launch',
        {
          onResume: {
            reconcile: async (checkpoints, rctx): Promise<ReconcileAnswer<LaunchStepResult>> => {
              try {
                const merged: Record<string, unknown> = Object.assign({}, ...checkpoints.filter(isRecord));
                const runFolder = typeof merged.runFolder === 'string' ? merged.runFolder : null;
                if (!runFolder) return { happened: false };
                const version = SOVEREIGN_AGENT_STACK_VERSION;
                if (typeof merged.startedAt === 'number') {
                  return { happened: true, result: { runFolder, startedAt: merged.startedAt, version } };
                }
                let logged: boolean;
                try {
                  logged = await deps.hasInstallLog(connection, runFolder);
                } catch {
                  const again = await deps.reconnect(rctx.signal, timeLimit(deps.now()));
                  // A quit drops the connection: answering now would park the run for an answer.
                  if (deps.suspended()) return never;
                  if (!again) return { happened: 'unknown' };
                  connection = again;
                  logged = await deps.hasInstallLog(connection, runFolder);
                }
                if (logged) return { happened: true, result: { runFolder, startedAt: deps.now(), version } };
                await deps.removeRunFolder(connection, runFolder);
                return { happened: false };
              } catch {
                if (deps.suspended()) return never;
                return { happened: 'unknown' };
              }
            },
          },
        },
        async (scope): Promise<LaunchStepResult> => {
          if (deps.suspended()) return never;
          if (input.adopted) return input.adopted;
          const report = reporter(scope);
          // Before install.sh runs, a Stop can only close the connection: an upload sees nothing else.
          const close = () => connection.close();
          if (scope.signal.aborted) close();
          scope.signal.addEventListener('abort', close, { once: true });
          let step: 'download' | 'copy' = 'download';
          let started: { runFolder: string; startedAt: number };
          let version: string;
          try {
            report({ step: 'download' });
            const release = await deps.fetchRelease(scope.signal);
            step = 'copy';
            report({ step: 'copy' });
            version = release.version;
            started = await deps.launch({
              connection,
              stackRoot: input.location.stackFolder,
              hostLabel,
              release,
              leaveOutModels: input.leaveOutModels,
              onRunFolder: (runFolder) => scope.checkpoint({ runFolder }),
            });
          } catch (error) {
            scope.signal.removeEventListener('abort', close);
            if (deps.suspended()) return never;
            if (scope.signal.aborted) throw error;
            return { failed: failureOf(error, step) };
          }
          scope.signal.removeEventListener('abort', close);
          // Outside the catch: install.sh runs from here, so a failed journal write must not read as a launch failure.
          await scope.checkpoint({ startedAt: started.startedAt });
          if (deps.suspended()) return never;
          return { runFolder: started.runFolder, startedAt: started.startedAt, version };
        }
      );
      if (!isLaunchResult(launched)) return { result: 'failed' };

      const followed = await ctx.step<FollowStepResult>('follow', REPEAT, async (scope): Promise<FollowStepResult> => {
        if (deps.suspended()) return never;
        const { runFolder, startedAt, version } = launched;
        const report = reporter(scope);
        const planned = new Set(INSTALL_STEP_PLAN[input.kind].slice(2));
        let seen = 0;
        let checked = false;

        /** A lost connection: reconnect, or the failure for `lost` when that gives up. Throws when stopped. */
        const recover = async (lost: StackInstallError): Promise<FollowStepResult | null> => {
          seen = Math.max(seen, lost.seenLines);
          const again = await deps.reconnect(scope.signal, timeLimit(startedAt));
          if (deps.suspended()) return never;
          if (!again) {
            if (scope.signal.aborted) throw lost;
            return { failed: failureOf(lost, null) };
          }
          connection = again;
          // Stopped while reconnecting: following now would send TERM to install.sh.
          if (scope.signal.aborted) throw lost;
          return null;
        };
        const lostError = (error: unknown) =>
          new StackInstallError(
            'connection_lost',
            `Lost track of the agent stack install on ${hostLabel} (${errorText(error)}). It goes on there; its output is in ${runFolder}/install.log.`,
            { runFolder, seenLines: seen, startedAt }
          );

        for (;;) {
          try {
            if (!checked) {
              if (!(await deps.runFolderExists(connection, runFolder))) {
                const installed = await deps.readInstalled(connection, input.location.stackFolder);
                if (deps.suspended()) return never;
                if (installed.kind === 'release' && installed.version === version) {
                  return {
                    done: { version, previousVersion: null, fresh: false, backup: null, needsUser: [], notices: [] },
                    note: 'Finished, but its report is gone.',
                  };
                }
                return {
                  failed: failureOf(
                    new StackInstallError(
                      'no_result',
                      `The ${input.kind} on ${hostLabel} isn’t running any more: its run folder is gone, so it ended. Check the connection to see what that computer has now.`
                    ),
                    null
                  ),
                };
              }
              checked = true;
            }
            const done = await deps.follow({
              connection,
              runFolder,
              hostLabel,
              seenLines: seen,
              startedAt,
              signal: scope.signal,
              keepRunFolder: true,
              onLines: (n) => {
                seen = n;
              },
              onStep: ({ step }) => report(planned.has(step) ? { step } : { detail: step }),
            });
            if (deps.suspended()) return never;
            return { done };
          } catch (error) {
            if (deps.suspended()) return never;
            if (scope.signal.aborted) throw error;
            const lost = error instanceof StackInstallError ? error : checked ? null : lostError(error);
            if (lost?.code === 'connection_lost') {
              const answer = await recover(lost);
              if (answer) return answer;
              continue;
            }
            if (error instanceof StackInstallError && error.code === 'cancelled') throw error;
            return { failed: failureOf(error, null) };
          }
        }
      });

      const ended = 'done' in followed || INSTALL_SH_FAILURES.has(followed.failed.code);
      if (ended) {
        await ctx.step<CleanupStepResult>('cleanup', REPEAT, async () => {
          if (deps.suspended()) return never;
          await deps.removeRunFolder(connection, launched.runFolder);
          if (deps.suspended()) return never;
          return { ok: true };
        });
      }
      return { result: 'done' in followed ? 'done' : 'failed' };
    },
  };
}

const failedIn = (value: unknown): InstallFailure | null =>
  isRecord(value) && isRecord(value.failed) ? (value.failed as unknown as InstallFailure) : null;

function asFailureValue(failure: InstallFailure): FailureValue {
  return {
    step: failure.step,
    message: failure.message,
    logTail: failure.logTail,
    extra: { code: failure.code, rolledBack: failure.rolledBack, backup: failure.backup, runFolder: failure.runFolder },
  };
}

const LAST_PLANNED_STEP = 'doctor';

export const stackInstallProgress: RunProgressType = {
  kind: STACK_INSTALL,
  plan: (input) =>
    INSTALL_STEP_PLAN[(input as StackInstallRunInput).kind].map((id, i): PlannedStep => ({ id, journal: i < 2 ? 'launch' : 'follow' })),
  notes: (key, result): Record<string, StepNote> | undefined => {
    if (key === 'launch' && isLaunchResult(result) && typeof (result as { version?: unknown }).version === 'string') {
      const { version, runFolder, startedAt } = result;
      return { copy: { extra: { version, runFolder, startedAt } } };
    }
    if (key === 'follow' && isRecord(result) && isRecord(result.done)) {
      const note = typeof result.note === 'string' ? result.note : undefined;
      return { [LAST_PLANNED_STEP]: { extra: { result: result.done, ...(note ? { note } : {}) } } };
    }
    return undefined;
  },
  stepFailure: (_key, result) => {
    const failed = failedIn(result);
    return failed ? asFailureValue(failed) : null;
  },
  runFailure: (output) => {
    const failed = failedIn(output);
    return failed ? asFailureValue(failed) : null;
  },
  waitingFailure: (input, waitingFor) => {
    if (waitingFor !== 'answer') return null;
    const { location, kind } = input as StackInstallRunInput;
    return {
      step: 'copy',
      message: `Couldn’t reach ${sshLocationLabel(location)} to see whether the ${kind} started there.`,
      logTail: [],
    };
  },
};
