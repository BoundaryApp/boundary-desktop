import { describe, expect, it } from 'vitest';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import type { SshStackHostLocation } from '../../../../shared/types/stackHostLocation';
import type { ProgressStep, RunProgressView } from '../../../../shared/types/runs';
import { INSTALL_STEP_PLAN } from '../../../../shared/types/stackLocation';
import { jobStateOf, type StackInstallLive } from '../stackInstallJobView';
import type { StackInstallRunInput } from '../stackInstallRunKind';

const location = { kind: 'ssh', user: 'me', host: 'box.example.com', stackFolder: '/srv/stack', key: { kind: 'agent' } } as unknown as SshStackHostLocation;
const HOST = 'me@box.example.com';
const KEY = JSON.stringify(location);
const FOLDER = '/tmp/boundary-stack-install.abc';
const input = (over: Partial<StackInstallRunInput> = {}): StackInstallRunInput => ({ location, kind: 'install', leaveOutModels: false, ...over });
const idle: StackInstallLive = { reconnecting: null, stoppable: false };

const COPY_EXTRA = { version: 'v9.9.9', runFolder: FOLDER, startedAt: 1_000 };

/** Steps of the install plan: the first `done` ones done, then `running`, the rest pending. */
function steps(done: number, running: string | null = null, extras: Record<string, Record<string, unknown>> = {}): ProgressStep[] {
  return INSTALL_STEP_PLAN.install.map((id, i): ProgressStep => {
    const status: ProgressStep['status'] = i < done ? 'done' : id === running ? 'running' : 'pending';
    return { id, status, ...(extras[id] ? { extra: extras[id] } : {}) };
  });
}

function view(over: Partial<RunProgressView> = {}): RunProgressView {
  return {
    runId: 'r1',
    kind: 'stack.ssh-install',
    subjects: [KEY],
    status: 'running',
    waitingFor: null,
    steps: steps(2, 'check', { copy: COPY_EXTRA }),
    stopping: false,
    endedBy: null,
    lost: false,
    ended: false,
    createdAt: 1,
    ...over,
  };
}

const doneResult: Record<string, unknown> = {
  version: 'v9.9.9',
  previousVersion: null,
  fresh: true,
  backup: null,
  needsUser: [{ message: 'Sign in', version: 'v9.9.9', extra: 1 }],
  notices: [{ message: 'Heads up', version: 'v9.9.9' }],
};

describe('jobStateOf', () => {
  it('maps a running view with labels from the copy step’s version, and the step detail', () => {
    const v = view({ steps: steps(2, 'check', { copy: COPY_EXTRA }).map((s) => (s.id === 'check' ? { ...s, detail: 'Reading the host' } : s)) });
    const job = jobStateOf(v, input(), idle)!;
    expect(job).toMatchObject({ key: KEY, host: 'box.example.com', kind: 'install', version: 'v9.9.9', phase: 'running', stoppable: false });
    expect(job.steps[0]).toEqual({ id: 'download', label: 'Download and check v9.9.9', status: 'done' });
    expect(job.steps[1]!.label).toBe(`Copy to ${HOST}`);
    expect(job.steps[2]).toMatchObject({ id: 'check', status: 'running', detail: 'Reading the host' });
    expect(job.steps[3]!.status).toBe('waiting');
    expect(job.waiting).toBeUndefined();
  });

  it('takes the version from an adopted run, else the pin', () => {
    const bare = view({ steps: steps(0, 'download') });
    expect(jobStateOf(bare, input(), idle)!.version).toBe(SOVEREIGN_AGENT_STACK_VERSION);
    expect(jobStateOf(bare, input({ adopted: { runFolder: FOLDER, startedAt: 1, version: 'v1.2.3' } }), idle)!.version).toBe('v1.2.3');
  });

  it('maps error and cancelled steps to running', () => {
    const v = view({ steps: [{ id: 'download', status: 'error' }, { id: 'copy', status: 'cancelled' }, ...steps(0).slice(2)] });
    expect(jobStateOf(v, input(), idle)!.steps.slice(0, 2).map((s) => s.status)).toEqual(['running', 'running']);
  });

  it('offers Stop only while live and stoppable', () => {
    expect(jobStateOf(view(), input(), { ...idle, stoppable: true })!.stoppable).toBe(true);
  });

  it('does not offer Stop on a waiting run', () => {
    const v = view({ status: 'waiting', waitingFor: 'ssh', steps: steps(0) });
    expect(jobStateOf(v, input(), { ...idle, stoppable: true })!.stoppable).toBe(false);
  });

  it('shows reconnecting with waiting: connection, also for a run still executing', () => {
    const reconnecting = { since: 5, attempts: 3 };
    const job = jobStateOf(view(), input(), { ...idle, reconnecting })!;
    expect(job).toMatchObject({ phase: 'running', waiting: 'connection', reconnecting });
  });

  it('marks the first open step running while waiting for the connection', () => {
    const v = view({ status: 'waiting', waitingFor: 'ssh', steps: steps(0) });
    const job = jobStateOf(v, input(), { ...idle, reconnecting: { since: 5, attempts: 0 } })!;
    expect(job.steps.map((s) => s.status).slice(0, 2)).toEqual(['running', 'waiting']);
    expect(job.waiting).toBe('connection');
  });

  it('a first-start connect in flight (waiting for ssh, no backoff) still offers Give up', () => {
    const job = jobStateOf(view({ status: 'waiting', waitingFor: 'ssh', steps: steps(0) }), input(), idle)!;
    expect(job).toMatchObject({ phase: 'running', waiting: 'connection' });
    expect(job.reconnecting).toBeUndefined();
  });

  it('a run waiting for an answer is failed with the bridge’s error and Try again', () => {
    const v = view({
      status: 'waiting',
      waitingFor: 'answer',
      error: { step: 'copy', message: `Couldn’t reach ${HOST} to see whether the install started there.`, logTail: [] },
    });
    const job = jobStateOf(v, input(), idle)!;
    expect(job).toMatchObject({ phase: 'failed', waiting: 'answer', error: { step: 'copy', message: expect.stringContaining('Couldn’t reach') } });
  });

  it('a completed run is done with the result from the last step and the note', () => {
    const v = view({
      status: 'completed',
      ended: true,
      steps: steps(7, null, { copy: COPY_EXTRA, doctor: { result: doneResult, note: 'Finished, but its report is gone.' } }).map((s) => (s.id === 'doctor' ? { ...s, status: 'done' as const } : s)),
    });
    const job = jobStateOf(v, input(), idle)!;
    expect(job.phase).toBe('done');
    expect(job.steps.every((s) => s.status === 'done')).toBe(true);
    expect(job.result).toEqual({
      version: 'v9.9.9',
      needsUser: [{ message: 'Sign in', version: 'v9.9.9' }],
      notices: [{ message: 'Heads up', version: 'v9.9.9' }],
      note: 'Finished, but its report is gone.',
    });
  });

  it('a failure fills code, rolledBack, backup and runFolder from the extras', () => {
    const v = view({
      status: 'completed',
      ended: true,
      error: {
        step: 'setup',
        message: 'setup failed',
        logTail: ['l1'],
        extra: { code: 'command_failed', rolledBack: true, backup: '/srv/backup.tgz', runFolder: FOLDER },
      },
    });
    expect(jobStateOf(v, input(), idle)).toMatchObject({
      phase: 'failed',
      error: { code: 'command_failed', message: 'setup failed', step: 'setup', logTail: ['l1'], rolledBack: true, backup: '/srv/backup.tgz', runFolder: FOLDER },
    });
  });

  it('a failure with no code says failed', () => {
    const v = view({ status: 'failed', ended: true, error: { step: 'check', message: 'engine failed', logTail: [] } });
    expect(jobStateOf(v, input(), idle)!.error).toMatchObject({ code: 'failed', message: 'engine failed', rolledBack: false, backup: null });
  });

  it('a lost run is failed with the bridge’s message', () => {
    const v = view({ lost: true, ended: true, status: 'running', error: { step: 'check', message: 'The run stopped unexpectedly.', logTail: [] } });
    expect(jobStateOf(v, input(), idle)).toMatchObject({ phase: 'failed', error: { message: 'The run stopped unexpectedly.' } });
  });

  it('stopped before copy finished says nothing was installed', () => {
    const v = view({ status: 'stopped', ended: true, steps: steps(1, 'copy').map((s) => (s.id === 'copy' ? { ...s, status: 'cancelled' as const } : s)) });
    expect(jobStateOf(v, input(), idle)).toMatchObject({
      phase: 'failed',
      error: { code: 'cancelled', message: `Stopped before the install started on ${HOST}. Nothing was installed.` },
    });
  });

  it('stopped after copy finished points at the log', () => {
    const v = view({ status: 'stopped', ended: true });
    expect(jobStateOf(v, input(), idle)).toMatchObject({
      phase: 'failed',
      error: { code: 'cancelled', message: `Stopped the agent stack install on ${HOST}. Its output is in ${FOLDER}/install.log.` },
    });
  });

  it('gave up after copy finished says it may still run and where its log is', () => {
    const v = view({ status: 'interrupted', ended: true, endedBy: 'give-up', waitingFor: 'ssh' });
    expect(jobStateOf(v, input({ kind: 'upgrade' }), idle)).toMatchObject({
      phase: 'failed',
      error: { code: 'given_up', message: `Gave up on the upgrade on ${HOST}. It may still be running there; its output is in ${FOLDER}/install.log.` },
    });
  });

  it('gave up before copy finished says only that', () => {
    const v = view({ status: 'interrupted', ended: true, endedBy: 'give-up', steps: steps(0) });
    expect(jobStateOf(v, input(), idle)!.error).toMatchObject({ code: 'given_up', message: `Gave up on the install on ${HOST}.` });
  });

  it('a give-up on a run still executing shows as given up, not stopped', () => {
    const v = view({ status: 'stopped', ended: true });
    expect(jobStateOf(v, input(), { ...idle, gaveUp: true })!.error).toMatchObject({ code: 'given_up' });
  });

  it('is null for a view with no subject', () => {
    expect(jobStateOf(view({ subjects: [] }), input(), idle)).toBeNull();
  });
});
