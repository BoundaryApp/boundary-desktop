/**
 * Creating a project from a folder on this Mac as a durable run (ADR 0085): kind
 * `project.folder-create`, whose journal steps are `mount` (the remount that gives the stack the
 * folder), `check` (coding projects: the coding agent can open it) and `open` (the project's row on
 * the gateway, then the active project). All three repeat on a resume; each is safe to run again.
 *
 * Kind, step keys and inputs are journal format: changing them needs a new definition `version`.
 */
import type { RunDefinition, StepScope } from 'durable-runs';
import type { IpcOutcome } from '../../../../shared/ipc/result';
import type { ProjectInferencePin } from '../../../../shared/types/inference';
import type { ProjectCreateWhenBusy } from '../../../../shared/types/projectCreate';
import type { ProgressReport } from '../../../../shared/types/runs';
import { isRecord } from '../../../../shared/utils/isRecord';
import type { FailureValue, PlannedStep, RunProgressType } from '../../runs/runProgress';

export const PROJECT_CREATE = 'project.folder-create';
export const projectCreateDedupe = (hostPath: string): string => `project-create:${hostPath}`;

/** How often a create that waits on a coding task asks whether it ended. */
export const CODING_TASK_POLL_MS = 5_000;

export interface ProjectCreateRunInput {
  /** Made by the caller before the run starts. */
  projectId: string;
  /** Already `path.resolve`d. */
  hostPath: string;
  name?: string;
  inference?: ProjectInferencePin;
  coding: boolean;
  /** The coding agent restarts with the mount. */
  codingAgent: boolean;
  whenCodingBusy?: ProjectCreateWhenBusy;
  previousActiveId: string | null;
  /** The renderer's progress key. */
  requestId?: string;
}

export type ProjectCreateOutput = { projectId: string; codingError?: string } | { failed: FailureValue };

export interface ProjectCreateRunDeps {
  /**
   * True once quit has suspended the host. A step body that sees it after an await never
   * settles, so a quit's stack stop isn't journaled as a failure and the run resumes on the
   * next launch.
   */
  suspended(): boolean;
  codingBusy(): Promise<boolean>;
  /** Another folder change holds the remount queue, so the mount waits its turn. */
  queueBusy(): boolean;
  /** Resolves after `ms`, or rejects when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /**
   * The remount: queue turn, record upsert for `input.projectId` (keeping a stored record's slug),
   * active project, overlay, recreate; rollback on failure (record out, `previousActiveId` back
   * only while the active project is still this one), plus `finishProjectFolderGrant(project, error)`
   * for a coding create. `onTurn` when the queue turn starts, `onHealthWait` from the recreate.
   * Once `suspended()`, a failed recreate is left as it is: the next launch's hold-back drops the record.
   */
  mount(
    input: ProjectCreateRunInput,
    hooks: { onTurn(): void; onHealthWait(): void; suspended(): boolean }
  ): Promise<IpcOutcome<{ slug: string }>>;
  /** `finishProjectFolderGrant` for the stored record; the not-visible message or null. */
  checkCoding(projectId: string): Promise<string | null>;
  /** `ensureRowOnGateway` then `activateAndRecord` for the stored record. Never throws. */
  open(projectId: string): Promise<void>;
  report(runId: string, scope: Pick<StepScope, 'key' | 'attempt' | 'report'>, report: ProgressReport): void;
}

const REPEAT = { onResume: 'repeat' } as const;

/** What a step body returns once quit has suspended the host: nothing more is journaled. */
const never = new Promise<never>(() => undefined);

type MountStepResult = { slug: string } | { failed: FailureValue };
type CheckStepResult = { codingError: string | null };

export function projectCreateDefinition(deps: ProjectCreateRunDeps): RunDefinition<ProjectCreateRunInput, ProjectCreateOutput> {
  /** Runs `body`, and never settles when quit suspended the host before it started or by the time it returned or threw. */
  async function guarded<T>(body: () => Promise<T>): Promise<T> {
    if (deps.suspended()) return never;
    let value: T;
    try {
      value = await body();
    } catch (error) {
      if (deps.suspended()) return never;
      throw error;
    }
    if (deps.suspended()) return never;
    return value;
  }

  return {
    kind: PROJECT_CREATE,
    version: 1,
    run: async (ctx, input): Promise<ProjectCreateOutput> => {
      await ctx.need('stack');
      const reporter = (scope: StepScope) => (r: ProgressReport) => deps.report(ctx.runId, scope, r);

      const mounted = await ctx.step<MountStepResult>('mount', REPEAT, (scope) =>
        guarded(async (): Promise<MountStepResult> => {
          // The view step a failure falls on: the last one reported, else the restart.
          let onStep = 'mount';
          const report = (r: ProgressReport): void => {
            if (r.step) onStep = r.step;
            reporter(scope)(r);
          };
          // Never stop a coding task the person didn't choose to stop. Asked again on every resume.
          let waited = false;
          if (input.codingAgent && input.whenCodingBusy !== 'stop') {
            const hasTaskStep = input.whenCodingBusy === 'wait';
            // Each await has its own guard, so a quit during the wait never goes on to the mount.
            while (await guarded(() => deps.codingBusy())) {
              waited = true;
              report(hasTaskStep ? { step: 'task' } : { step: 'queue', detail: 'Waiting for the coding task to finish' });
              await guarded(() => deps.sleep(CODING_TASK_POLL_MS, scope.signal));
            }
          }
          // `queue` shows only when the mount waits its turn, as before runs.
          if (waited || deps.queueBusy()) report({ step: 'queue' });
          const result = await deps.mount(input, {
            onTurn: () => report({ step: 'mount' }),
            onHealthWait: () => report({ step: 'health' }),
            suspended: deps.suspended,
          });
          if ('error' in result) return { failed: { step: onStep, message: result.error, logTail: [] } };
          return { slug: result.slug };
        })
      );
      if ('failed' in mounted) return { failed: mounted.failed };

      let codingError: string | undefined;
      if (input.coding) {
        const checked = await ctx.step<CheckStepResult>('check', REPEAT, (scope) =>
          guarded(async () => {
            reporter(scope)({ step: 'check' });
            return { codingError: await deps.checkCoding(input.projectId) };
          })
        );
        if (checked.codingError) codingError = checked.codingError;
      }

      // A row or activation cut off by the quit is done again on the resume.
      await ctx.step<{ ok: true }>('open', REPEAT, (scope) =>
        guarded(async () => {
          reporter(scope)({ step: 'open' });
          await deps.open(input.projectId);
          return { ok: true } as const;
        })
      );

      return codingError ? { projectId: input.projectId, codingError } : { projectId: input.projectId };
    },
  };
}

const failedIn = (value: unknown): FailureValue | null =>
  isRecord(value) && isRecord(value.failed) ? (value.failed as unknown as FailureValue) : null;

export const projectCreateProgress: RunProgressType = {
  kind: PROJECT_CREATE,
  plan: (input): PlannedStep[] => {
    const { whenCodingBusy, coding } = input as ProjectCreateRunInput;
    const steps: PlannedStep[] = [];
    if (whenCodingBusy === 'wait') steps.push({ id: 'task', journal: 'mount' });
    steps.push({ id: 'queue', journal: 'mount' }, { id: 'mount', journal: 'mount' }, { id: 'health', journal: 'mount' });
    if (coding) steps.push({ id: 'check', journal: 'check' });
    steps.push({ id: 'open', journal: 'open' });
    return steps;
  },
  stepFailure: (_key, result) => failedIn(result),
  runFailure: (output) => failedIn(output),
  waitingFailure: () => null,
};
