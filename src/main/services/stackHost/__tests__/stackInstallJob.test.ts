import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshStackHostLocation } from '../../../../shared/types/stackHostLocation';
import type { StackInstallJobState } from '../../../../shared/types/stackLocation';
import type { SshConnection } from '../sshConnection';
import {
  StackInstallError,
  type FollowStackInstallDeps,
  type StackInstallDeps,
  type StackInstallResult,
} from '../sshStackInstall';
import type { SshStackSelectionDeps } from '../stackHostSelection';
import type { StackRelease } from '../stackRelease';
import type { StoredInstallRun } from '../../assistant/AssistantStackStore';

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
const stored = vi.hoisted(() => ({ run: null as StoredInstallRun | null }));
vi.mock('../../assistant/AssistantStackStore', () => ({
  getStoredStackHostLocation: (): unknown => undefined,
  getStoredInstallRun: () => stored.run,
  setStoredInstallRun: (run: StoredInstallRun | null) => {
    stored.run = run;
  },
}));

import {
  NO_PROGRESS_STOP_MS,
  clearFinishedStackInstallJob,
  followStoredInstall,
  forgetStoredInstall,
  StackConnectError,
  connectConfirmed,
  getStackInstallJob,
  resetStackInstallJobForTests,
  startStackInstall,
  stopStackInstall,
  type StackInstallJobDeps,
} from '../stackInstallJob';

const location: SshStackHostLocation = {
  kind: 'ssh',
  host: 'homeserver.local',
  port: 22,
  user: 'sam',
  key: { kind: 'agent' },
  stackFolder: '/home/sam/agent-stack',
  hostKeyFingerprint: 'SHA256:abc',
};

const release = { version: 'v0.3.17', name: 'sovereign-agent-stack-v0.3.17' } as StackRelease;
const result: StackInstallResult = {
  version: 'v0.3.17',
  previousVersion: 'v0.3.15',
  fresh: false,
  backup: '/home/sam/agent-stack/backups/1',
  needsUser: [{ id: 'email', message: 'Sign in to the email add-on again', version: 'v0.3.16' }],
  notices: [{ message: 'Twenty turns on from its own setting', version: 'v0.3.16' }],
};

/**
 * An install the test drives: `step()` sends a step, `finish()` and `fail()` end it. Like
 * `installStackOverSsh`, it sees the abort only once `install.sh` runs (after its first step);
 * before that it is uploading over SFTP, and closing the connection fails it as `not_started`.
 */
function setup() {
  let stepsSeen = 0;
  let fail: ((e: unknown) => void) | null = null;
  const close = vi.fn(() => {
    if (stepsSeen === 0) {
      fail?.(new StackInstallError('not_started', 'Couldn’t start the agent stack install on sam@homeserver.local: Not connected'));
    }
  });
  const states: StackInstallJobState[] = [];
  let installDeps!: StackInstallDeps;
  let finish!: (r: StackInstallResult) => void;
  const deps: StackInstallJobDeps = {
    connect: vi.fn(async () => ({ close }) as unknown as SshConnection),
    fetchRelease: vi.fn(async () => release),
    install: vi.fn(
      (d: StackInstallDeps) =>
        new Promise<StackInstallResult>((resolve, reject) => {
          installDeps = d;
          finish = resolve;
          fail = reject;
          d.signal?.addEventListener('abort', () => {
            if (stepsSeen > 0) reject(new StackInstallError('cancelled', 'The install was stopped.'));
          });
        })
    ),
    follow: vi.fn(async (): Promise<StackInstallResult> => {
      throw new Error('follow not expected');
    }),
    onChange: (state) => states.push(structuredClone(state)),
  };
  return {
    deps,
    close,
    states,
    last: () => states.at(-1)!,
    step: (step: string, status: 'running' | 'done' = 'running') => {
      stepsSeen += 1;
      installDeps.onStep?.({ step, status });
    },
    finish: (r = result) => finish(r),
    fail: (e: unknown) => fail?.(e),
    installDeps: () => installDeps,
  };
}

describe('the stack install job', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStackInstallJobForTests();
    stored.run = null;
  });
  afterEach(() => vi.useRealTimers());

  it("reports download, copy and install.sh's steps in order, then the result", async () => {
    const t = setup();
    const started = startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
    expect(started).toMatchObject({ success: true, job: { kind: 'upgrade', phase: 'running', hostLabel: 'sam@homeserver.local' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.last().steps.slice(0, 3)).toEqual([
      { id: 'download', label: 'Download and check v0.3.17', status: 'done' },
      { id: 'copy', label: 'Copy to sam@homeserver.local', status: 'running' },
      { id: 'check', label: 'Check that computer', status: 'waiting' },
    ]);
    // check and verify only ever say done; skipped ones before a later step count as done.
    t.step('check', 'done');
    t.step('backup');
    t.step('backup', 'done');
    t.step('setup');
    expect(t.last().steps.map((s) => [s.id, s.status])).toEqual([
      ['download', 'done'],
      ['copy', 'done'],
      ['check', 'done'],
      ['verify', 'done'],
      ['stop', 'done'],
      ['backup', 'done'],
      ['files', 'done'],
      ['setup', 'running'],
      ['upgrade', 'waiting'],
      ['doctor', 'waiting'],
    ]);
    // A step the plan doesn't name goes after the last one seen.
    t.step('migrate');
    expect(t.last().steps.map((s) => s.id).slice(7, 9)).toEqual(['setup', 'migrate']);
    expect(t.last().steps.find((s) => s.id === 'upgrade')?.status).toBe('waiting');
    t.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.last()).toMatchObject({
      phase: 'done',
      result: {
        version: 'v0.3.17',
        needsUser: [{ message: 'Sign in to the email add-on again', version: 'v0.3.16' }],
        notices: [{ message: 'Twenty turns on from its own setting', version: 'v0.3.16' }],
      },
    });
    expect(t.last().steps.every((s) => s.status === 'done')).toBe(true);
    expect(t.close).toHaveBeenCalled();
    expect(getStackInstallJob()).toEqual(t.last());
  });

  it('passes the location and leaveOutModels to the install', async () => {
    const t = setup();
    startStackInstall(location, { kind: 'upgrade', leaveOutModels: true }, t.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.installDeps()).toMatchObject({
      stackRoot: '/home/sam/agent-stack',
      hostLabel: 'sam@homeserver.local',
      release,
      leaveOutModels: true,
    });
    expect(t.deps.connect).toHaveBeenCalledWith(location);
  });

  it('refuses a second start while one runs', async () => {
    const t = setup();
    startStackInstall(location, { kind: 'install', leaveOutModels: false }, t.deps);
    expect(startStackInstall(location, { kind: 'install', leaveOutModels: false }, t.deps)).toEqual({
      success: false,
      error: 'An install is already running on sam@homeserver.local.',
    });
  });

  it('becomes stoppable only after ten minutes with no new step', async () => {
    const t = setup();
    startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopStackInstall()).toBe(false);
    await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS - 1_000);
    expect(t.last().stoppable).toBe(false);
    t.step('pull');
    await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS - 1_000);
    expect(t.last().stoppable).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.last().stoppable).toBe(true);
    t.step('start');
    expect(t.last().stoppable).toBe(false);
  });

  it('stops a running install.sh once stoppable, ending as failed with the cancelled code', async () => {
    const t = setup();
    startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
    await vi.advanceTimersByTimeAsync(0);
    t.step('backup');
    await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS);
    expect(stopStackInstall()).toBe(true);
    expect(t.installDeps().signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.last()).toMatchObject({ phase: 'failed', stoppable: false, error: { code: 'cancelled' } });
  });

  it('stops a stalled copy by closing the connection', async () => {
    const t = setup();
    startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
    await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS);
    expect(stopStackInstall()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.close).toHaveBeenCalled();
    expect(t.last()).toMatchObject({
      phase: 'failed',
      error: { code: 'cancelled', step: 'copy', message: 'Stopped before the install started on sam@homeserver.local. Nothing was installed.' },
    });
  });

  it("keeps a failed install's step, log tail, rollback, backup and run folder", async () => {
    const t = setup();
    startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
    await vi.advanceTimersByTimeAsync(0);
    t.step('setup');
    t.fail(
      new StackInstallError('command_failed', 'setup.sh failed', {
        step: 'setup',
        logTail: ['line 1', 'line 2'],
        rolledBack: true,
        backup: '/b',
        runFolder: '/tmp/run',
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(t.last()).toMatchObject({
      phase: 'failed',
      error: {
        code: 'command_failed',
        message: 'setup.sh failed',
        step: 'setup',
        logTail: ['line 1', 'line 2'],
        rolledBack: true,
        backup: '/b',
        runFolder: '/tmp/run',
      },
    });
    expect(t.close).toHaveBeenCalled();
  });

  it('reports a download or connection failure as failed', async () => {
    const t = setup();
    t.deps.fetchRelease = vi.fn(async () => {
      throw new Error('Couldn’t download the agent stack release (404)');
    });
    startStackInstall(location, { kind: 'install', leaveOutModels: false }, t.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.last()).toMatchObject({
      phase: 'failed',
      error: { code: 'failed', message: 'Couldn’t download the agent stack release (404)', step: 'download' },
    });
  });

  it('clears a finished job but not a running one', async () => {
    const t = setup();
    startStackInstall(location, { kind: 'install', leaveOutModels: false }, t.deps);
    clearFinishedStackInstallJob();
    expect(getStackInstallJob()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    t.finish();
    await vi.advanceTimersByTimeAsync(0);
    clearFinishedStackInstallJob();
    expect(getStackInstallJob()).toBeNull();
  });

  it('destroys the link when SSH fails for a listener location', async () => {
    const link = new PassThrough();
    const deps = {
      agentSocket: () => '/tmp/agent.sock',
      readKeyFile: async () => 'KEY',
      homeDir: '/home/test',
      openLink: async () => link,
      connect: async () => {
        throw new Error('Host denied');
      },
    } as unknown as SshStackSelectionDeps;
    const via = { ...location, via: { kind: 'listener' as const, listenerKey: 'ab'.repeat(32) } };
    await expect(connectConfirmed(via, deps)).rejects.toThrow('Host denied');
    expect(link.destroyed).toBe(true);
  });

  describe('when the connection drops while install.sh runs', () => {
    const lost = (seenLines = 4, startedAt = Date.now()) =>
      new StackInstallError('connection_lost', 'Lost track of the agent stack install on sam@homeserver.local (No SFTP connection).', {
        runFolder: '/tmp/run',
        seenLines,
        startedAt,
      });

    /** Starts a job and drops its connection after install.sh's `backup` step. */
    const dropped = async (t: ReturnType<typeof setup>, startedAt = Date.now()) => {
      startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
      await vi.advanceTimersByTimeAsync(0);
      t.step('stop', 'done');
      t.step('backup');
      t.fail(lost(4, startedAt));
      await vi.advanceTimersByTimeAsync(0);
    };

    it('a connection_lost reconnects after 1 s and finishes the job', async () => {
      const t = setup();
      let follow!: FollowStackInstallDeps;
      let finish!: (r: StackInstallResult) => void;
      t.deps.follow = vi.fn((d: FollowStackInstallDeps) => {
        follow = d;
        return new Promise<StackInstallResult>((resolve) => (finish = resolve));
      });
      const startedAt = Date.now();
      await dropped(t, startedAt);
      expect(t.last()).toMatchObject({ phase: 'running', reconnecting: { since: Date.now(), attempts: 0 } });
      expect(t.close).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(999);
      expect(t.deps.connect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.deps.connect).toHaveBeenCalledTimes(2);
      expect(follow).toMatchObject({ runFolder: '/tmp/run', hostLabel: 'sam@homeserver.local', seenLines: 4, startedAt });
      expect(t.last().reconnecting).toBeUndefined();
      finish(result);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.last()).toMatchObject({ phase: 'done', result: { version: 'v0.3.17' } });
    });

    it("a step seen before the drop isn't reported twice", async () => {
      const t = setup();
      t.deps.follow = vi.fn(async (d: FollowStackInstallDeps) => {
        // followStackInstall starts after `seenLines`, so it reports only later lines.
        d.onStep?.({ step: 'backup', status: 'done' });
        d.onStep?.({ step: 'start', status: 'running' });
        return new Promise<StackInstallResult>(() => undefined);
      });
      await dropped(t);
      await vi.advanceTimersByTimeAsync(1000);
      const steps = t.last().steps;
      expect(steps.filter((s) => s.id === 'backup')).toEqual([expect.objectContaining({ status: 'done' })]);
      expect(steps.find((s) => s.id === 'start')?.status).toBe('running');
    });

    it('retries a connection that fails for a reason waiting can fix', async () => {
      const t = setup();
      t.deps.follow = vi.fn(() => new Promise<StackInstallResult>(() => undefined));
      await dropped(t);
      vi.mocked(t.deps.connect).mockRejectedValueOnce(new StackConnectError('connect_failed', 'connect ETIMEDOUT'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.last()).toMatchObject({ phase: 'running', reconnecting: { attempts: 1 } });
      await vi.advanceTimersByTimeAsync(2000);
      expect(t.deps.connect).toHaveBeenCalledTimes(3);
      expect(t.deps.follow).toHaveBeenCalledTimes(1);
    });

    it('a stop reason during reconnect fails the job with connection_lost', async () => {
      const t = setup();
      await dropped(t);
      vi.mocked(t.deps.connect).mockRejectedValue(new StackConnectError('auth_failed', 'All configured authentication methods failed'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.last()).toMatchObject({
        phase: 'failed',
        error: { code: 'connection_lost', runFolder: '/tmp/run', message: expect.stringMatching(/Lost track/) },
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(t.deps.connect).toHaveBeenCalledTimes(2);
      expect(t.deps.follow).not.toHaveBeenCalled();
    });

    it('gives up once the four-hour limit has passed', async () => {
      const t = setup();
      await dropped(t, Date.now() - 4 * 60 * 60_000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.last()).toMatchObject({ phase: 'failed', error: { code: 'connection_lost' } });
      expect(t.deps.connect).toHaveBeenCalledTimes(1);
    });

    it('Stop during reconnect ends as cancelled and runs nothing on the host', async () => {
      const t = setup();
      await dropped(t);
      vi.mocked(t.deps.connect).mockRejectedValue(new StackConnectError('connect_failed', 'connect ETIMEDOUT'));
      await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS);
      const tries = vi.mocked(t.deps.connect).mock.calls.length;
      expect(stopStackInstall()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.last()).toMatchObject({
        phase: 'failed',
        error: { code: 'cancelled', runFolder: '/tmp/run', message: expect.stringMatching(/may still be running there/) },
      });
      expect(t.last().reconnecting).toBeUndefined();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(t.deps.connect).toHaveBeenCalledTimes(tries);
      expect(t.deps.follow).not.toHaveBeenCalled();
    });
  });

  describe('a run that outlives Boundary', () => {
    const key = JSON.stringify(location);

    it('the run is stored once install.sh starts and cleared when the job ends', async () => {
      for (const end of ['done', 'failed', 'cancelled'] as const) {
        resetStackInstallJobForTests();
        const t = setup();
        startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
        await vi.advanceTimersByTimeAsync(0);
        expect(stored.run).toBeNull();
        t.installDeps().onStarted?.({ runFolder: '/tmp/run', startedAt: 1234 });
        expect(stored.run).toEqual({ key, runFolder: '/tmp/run', kind: 'upgrade', version: 'v0.3.17', startedAt: 1234 });
        t.step('check', 'done');
        if (end === 'done') t.finish();
        else if (end === 'failed') t.fail(new StackInstallError('command_failed', 'setup failed'));
        else {
          await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS);
          expect(stopStackInstall()).toBe(true);
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(t.last().phase).toBe(end === 'done' ? 'done' : 'failed');
        expect(stored.run).toBeNull();
      }
    });

    it('a stored run shows as interrupted', () => {
      stored.run = { key, runFolder: '/tmp/run', kind: 'install', version: 'v0.3.17', startedAt: 1234 };
      expect(getStackInstallJob()).toMatchObject({
        phase: 'interrupted',
        hostLabel: 'sam@homeserver.local',
        host: 'homeserver.local',
        kind: 'install',
        version: 'v0.3.17',
      });
    });

    /** A connection whose SFTP `stat` finds the run folder, or fails as SFTP does for a missing one. */
    const connectionWith = (folderThere: boolean) =>
      ({
        close: vi.fn(),
        sftp: {
          stat: vi.fn(async () => {
            if (!folderThere) throw Object.assign(new Error('No such file'), { code: 2 });
            return {};
          }),
        },
      }) as unknown as SshConnection;

    it('followStoredInstall follows from line 0 and clears the store at the end', async () => {
      stored.run = { key, runFolder: '/tmp/run', kind: 'install', version: 'v0.3.17', startedAt: 1234 };
      const t = setup();
      vi.mocked(t.deps.connect).mockResolvedValue(connectionWith(true));
      let follow!: FollowStackInstallDeps;
      let finish!: (r: StackInstallResult) => void;
      t.deps.follow = vi.fn((d: FollowStackInstallDeps) => {
        follow = d;
        return new Promise<StackInstallResult>((resolve) => (finish = resolve));
      });
      const started = followStoredInstall(t.deps);
      expect(started).toMatchObject({ success: true, job: { phase: 'running', kind: 'install', hostLabel: 'sam@homeserver.local' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.deps.connect).toHaveBeenCalledWith(location);
      expect(follow).toMatchObject({ runFolder: '/tmp/run', seenLines: 0, startedAt: 1234 });
      expect(t.deps.install).not.toHaveBeenCalled();
      follow.onStep?.({ step: 'setup', status: 'running' });
      expect(t.last().steps.find((s) => s.id === 'setup')?.status).toBe('running');
      expect(stored.run).not.toBeNull();
      finish(result);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.last()).toMatchObject({ phase: 'done', result: { version: 'v0.3.17' } });
      expect(stored.run).toBeNull();
    });

    it('a followed run keeps following across a drop', async () => {
      stored.run = { key, runFolder: '/tmp/run', kind: 'install', version: 'v0.3.17', startedAt: Date.now() };
      const t = setup();
      vi.mocked(t.deps.connect).mockResolvedValue(connectionWith(true));
      t.deps.follow = vi
        .fn()
        .mockRejectedValueOnce(
          new StackInstallError('connection_lost', 'Lost track', { runFolder: '/tmp/run', seenLines: 3, startedAt: Date.now() })
        )
        .mockResolvedValueOnce(result);
      followStoredInstall(t.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.last().reconnecting).toEqual({ since: Date.now(), attempts: 0 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.mocked(t.deps.follow).mock.calls[1][0]).toMatchObject({ seenLines: 3 });
      expect(t.last().phase).toBe('done');
      expect(stored.run).toBeNull();
    });

    it('a missing run folder clears the store and fails with a message to check the connection', async () => {
      stored.run = { key, runFolder: '/tmp/run', kind: 'upgrade', version: 'v0.3.17', startedAt: 1234 };
      const t = setup();
      vi.mocked(t.deps.connect).mockResolvedValue(connectionWith(false));
      followStoredInstall(t.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.deps.follow).not.toHaveBeenCalled();
      expect(t.last()).toMatchObject({ phase: 'failed', error: { message: expect.stringMatching(/check the connection/i) } });
      expect(stored.run).toBeNull();
    });

    it('Stop after install.sh started but before its first step goes to install.sh', async () => {
      const t = setup();
      startStackInstall(location, { kind: 'upgrade', leaveOutModels: false }, t.deps);
      await vi.advanceTimersByTimeAsync(0);
      t.installDeps().onStarted?.({ runFolder: '/tmp/run', startedAt: Date.now() });
      await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS);
      expect(stopStackInstall()).toBe(true);
      // Closing the connection would leave install.sh running; the stop goes through the signal.
      expect(t.close).not.toHaveBeenCalled();
      expect(t.installDeps().signal?.aborted).toBe(true);
      t.fail(new StackInstallError('cancelled', 'Stopped the agent stack install on sam@homeserver.local.', { runFolder: '/tmp/run' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(t.last().error).toMatchObject({ code: 'cancelled', message: expect.not.stringMatching(/Nothing was installed/) });
    });

    it('a new install is refused while a stored run waits', async () => {
      stored.run = { key: JSON.stringify({ ...location, host: 'other.local' }), runFolder: '/tmp/run', kind: 'install', version: 'v0.3.17', startedAt: 1234 };
      const t = setup();
      expect(startStackInstall(location, { kind: 'install', leaveOutModels: false }, t.deps)).toEqual({
        success: false,
        error: expect.stringMatching(/sam@other\.local when Boundary closed/),
      });
      expect(t.deps.fetchRelease).not.toHaveBeenCalled();
      expect(stored.run?.runFolder).toBe('/tmp/run');
    });

    it('forgetStoredInstall clears a stored run, but not while a job runs', async () => {
      stored.run = { key, runFolder: '/tmp/run', kind: 'install', version: 'v0.3.17', startedAt: 1234 };
      expect(forgetStoredInstall()).toBe(true);
      expect(stored.run).toBeNull();
      expect(getStackInstallJob()).toBeNull();
      const t = setup();
      startStackInstall(location, { kind: 'install', leaveOutModels: false }, t.deps);
      await vi.advanceTimersByTimeAsync(0);
      t.installDeps().onStarted?.({ runFolder: '/tmp/run2', startedAt: 1 });
      expect(forgetStoredInstall()).toBe(false);
      expect(stored.run?.runFolder).toBe('/tmp/run2');
    });

    it('followStoredInstall without a stored run starts nothing', () => {
      const t = setup();
      expect(followStoredInstall(t.deps)).toEqual({ success: false, error: expect.stringMatching(/No install/) });
      expect(t.deps.connect).not.toHaveBeenCalled();
    });
  });

  it('connectConfirmed names a refused sign-in and a changed host key', async () => {
    const base = {
      agentSocket: () => '/tmp/agent.sock',
      readKeyFile: async () => 'KEY',
      homeDir: '/home/test',
      openLink: async (): Promise<PassThrough> => new PassThrough(),
    };
    const refused = {
      ...base,
      connect: async () => {
        throw Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' });
      },
    } as unknown as SshStackSelectionDeps;
    await expect(connectConfirmed(location, refused)).rejects.toMatchObject({ reason: 'auth_failed' });
    const otherKey = {
      ...base,
      connect: async (_target: unknown, check: (fp: string) => boolean | Promise<boolean>) => {
        if (!(await check('SHA256:other'))) throw new Error('Host denied (verification failed)');
      },
    } as unknown as SshStackSelectionDeps;
    await expect(connectConfirmed(location, otherKey)).rejects.toMatchObject({ reason: 'host_key_changed' });
    const noAgent = { ...base, agentSocket: (): undefined => undefined } as unknown as SshStackSelectionDeps;
    await expect(connectConfirmed(location, noAgent)).rejects.toMatchObject({ reason: 'key_unavailable' });
  });
});
