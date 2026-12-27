/**
 * The SSH install run's progress view as the page's `StackInstallJobState` (the `stack-location:job`
 * channel). The view comes from the progress bridge; what the bridge can't know (the connector's
 * reconnect attempts, the no-progress timer) comes in as `live`.
 */
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../shared/assistantStackConstants';
import { sshLocationLabel } from '../../../shared/types/stackHostLocation';
import type { ProgressStep, RunProgressView } from '../../../shared/types/runs';
import { installStepLabel, type StackInstallJobState } from '../../../shared/types/stackLocation';
import { isRecord } from '../../../shared/utils/isRecord';
import { textOr } from '../../../shared/utils/coerce';
import type { StackInstallRunInput } from './stackInstallRunKind';

export interface StackInstallLive {
  /** From the connector, while it backs off. */
  reconnecting: { since: number; attempts: number } | null;
  /** No new step for the no-progress time. */
  stoppable: boolean;
  /** Give up was asked on a run that was still executing (an in-step reconnect), which the bridge sees as a stop. */
  gaveUp?: boolean;
}

type JobError = NonNullable<StackInstallJobState['error']>;
type JobStep = StackInstallJobState['steps'][number];

function stepOf(step: ProgressStep, label: string): JobStep {
  const status: JobStep['status'] =
    step.status === 'pending' ? 'waiting' : step.status === 'done' ? 'done' : 'running';
  return { id: step.id, label, status, ...(step.detail ? { detail: step.detail } : {}) };
}

function resultOf(extra: Record<string, unknown> | undefined): StackInstallJobState['result'] | null {
  const done = extra?.result;
  if (!isRecord(done)) return null;
  const items = (value: unknown): { message: string; version: string }[] =>
    Array.isArray(value)
      ? value.filter(isRecord).map(({ message, version }) => ({ message: String(message), version: String(version) }))
      : [];
  const note = textOr(extra?.note, null);
  return {
    version: String(done.version ?? ''),
    needsUser: items(done.needsUser),
    notices: items(done.notices),
    ...(note ? { note } : {}),
  };
}

/** `null` when the view carries no location to name. */
export function jobStateOf(
  view: RunProgressView,
  input: StackInstallRunInput,
  live: StackInstallLive
): StackInstallJobState | null {
  const key = view.subjects[0];
  if (!key) return null;
  const hostLabel = sshLocationLabel(input.location);
  const copy = view.steps.find((step) => step.id === 'copy');
  const copyDone = copy?.status === 'done';
  const version = textOr(copy?.extra?.version, null) ?? input.adopted?.version ?? SOVEREIGN_AGENT_STACK_VERSION;
  const runFolder = textOr(copy?.extra?.runFolder, null) ?? input.adopted?.runFolder ?? null;
  const logAt = runFolder ? ` its output is in ${runFolder}/install.log.` : '';
  // Stop reaches install.sh only through a running step; a waiting run has nothing to stop.
  const canStop = !view.ended && view.status === 'running';

  let steps = view.steps.map((step) => stepOf(step, installStepLabel(step.id, hostLabel, version)));
  const base = {
    key,
    host: input.location.host,
    kind: input.kind,
    version,
  };
  const failed = (error: JobError, extra: Partial<StackInstallJobState> = {}): StackInstallJobState => ({
    ...base,
    phase: 'failed',
    steps,
    stoppable: false,
    ...extra,
    error,
  });
  const plain = (code: string, message: string, step: string | null = null): JobError => ({
    code,
    message,
    step,
    logTail: [],
    rolledBack: false,
    backup: null,
    runFolder,
  });

  if (view.endedBy === 'give-up' || live.gaveUp) {
    const what = `Gave up on the ${input.kind} on ${hostLabel}.`;
    return failed(plain('given_up', copyDone ? `${what} It may still be running there;${logAt}` : what));
  }

  if (view.status === 'stopped' || view.endedBy === 'stop') {
    const before = !copyDone;
    return failed(
      plain(
        'cancelled',
        before
          ? `Stopped before the install started on ${hostLabel}. Nothing was installed.`
          : `Stopped the agent stack install on ${hostLabel}.${logAt ? ` Its output is in ${runFolder}/install.log.` : ''}`,
        steps.find((s) => s.status === 'running')?.id ?? null
      )
    );
  }

  if (view.status === 'waiting' && view.waitingFor === 'answer' && !view.lost) {
    const error = view.error
      ? errorOf(view.error, runFolder)
      : plain('failed', `Couldn’t reach ${hostLabel} to see whether the ${input.kind} started there.`, 'copy');
    return failed(error, { waiting: 'answer' });
  }

  if (view.error || view.lost || (view.ended && view.status !== 'completed')) {
    const error = view.error
      ? errorOf(view.error, runFolder)
      : plain('failed', 'The install stopped unexpectedly.', steps.find((s) => s.status === 'running')?.id ?? null);
    return failed(error);
  }

  if (view.status === 'completed') {
    const result = resultOf(view.steps.at(-1)?.extra);
    if (!result) return failed(plain('failed', `The ${input.kind} on ${hostLabel} ended without a report.`));
    steps = steps.map((step) => ({ ...step, status: 'done' as const }));
    return { ...base, phase: 'done', steps, stoppable: false, result };
  }

  // Live: waiting for the connection marks the first open step running.
  const connecting = view.waitingFor === 'ssh' || live.reconnecting !== null;
  if (view.status === 'waiting' && connecting) {
    const first = steps.findIndex((step) => step.status !== 'done');
    if (first >= 0) steps = steps.map((step, i) => (i === first ? { ...step, status: 'running' as const } : step));
  }
  return {
    ...base,
    phase: 'running',
    steps,
    stoppable: canStop && live.stoppable,
    ...(connecting ? { waiting: 'connection' as const } : {}),
    ...(live.reconnecting ? { reconnecting: live.reconnecting } : {}),
  };
}

function errorOf(failure: NonNullable<RunProgressView['error']>, runFolder: string | null): JobError {
  const extra = failure.extra ?? {};
  return {
    code: textOr(extra.code, 'failed'),
    message: failure.message,
    step: failure.step,
    logTail: failure.logTail,
    rolledBack: extra.rolledBack === true,
    backup: textOr(extra.backup, null),
    runFolder: textOr(extra.runFolder, null) ?? runFolder,
  };
}
