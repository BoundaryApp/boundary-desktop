import type { RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import type { SshStackHostLocation } from '../../../../shared/types/stackHostLocation';
import type { StackInstallJobState } from '../../../../shared/types/stackLocation';
import type { StoredInstallRun } from '../../assistant/AssistantStackStore';
import type { SshConnection } from '../sshConnection';
import { StackInstallError, type StackInstallResult } from '../sshStackInstall';
import { StackConnectError } from '../stackConnect';
import { createStackInstallRuns, NO_PROGRESS_STOP_MS, type StackInstallRuns } from '../stackInstallRuns';
import { STACK_INSTALL, type StackInstallRunDeps } from '../stackInstallRunKind';
import type { StackRelease } from '../stackRelease';

const beginModes = vi.hoisted(() => [] as string[]);
vi.mock('../stackInstallConnector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../stackInstallConnector')>();
  return {
    ...actual,
    createStackInstallConnector: (...args: Parameters<typeof actual.createStackInstallConnector>) => {
      const connector = actual.createStackInstallConnector(...args);
      const begin = connector.begin.bind(connector);
      connector.begin = (host, mode, deadline) => {
        beginModes.push(mode);
        begin(host, mode, deadline);
      };
      return connector;
    },
  };
});
vi.mock('../../runs/runJournal', () => ({ getRunJournal: vi.fn() }));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const location: SshStackHostLocation = {
  kind: 'ssh',
  user: 'me',
  host: 'box.example.com',
  key: { kind: 'agent' },
  stackFolder: '/srv/stack',
  hostKeyFingerprint: 'SHA256:abc',
};
const KEY = JSON.stringify(location);
const HOST = 'me@box.example.com';
const RUN_FOLDER = '/tmp/boundary-stack-install.abc';
const VERSION = SOVEREIGN_AGENT_STACK_VERSION;
const OPTIONS = { kind: 'install', leaveOutModels: false } as const;

const release = { version: VERSION, name: `sovereign-agent-stack-${VERSION}` } as unknown as StackRelease;
const doneResult: StackInstallResult = { version: VERSION, previousVersion: null, fresh: true, backup: null, needsUser: [], notices: [] };
const connection = () => ({ close: vi.fn() }) as unknown as SshConnection;
const never = () => new Promise<never>(() => undefined);

type Deps = StackInstallRunDeps & { removed: string[]; launches: number };

/** Deps whose host effects succeed at once; each test overrides what it exercises. */
function fakeDeps(over: Partial<StackInstallRunDeps> = {}): Deps {
  const state = { removed: [] as string[], launches: 0 };
  const deps: StackInstallRunDeps = {
    fetchRelease: async () => release,
    launch: async (d) => {
      state.launches += 1;
      await d.onRunFolder?.(RUN_FOLDER);
      return { runFolder: RUN_FOLDER, startedAt: Date.now() };
    },
    follow: async (d) => {
      d.onStep?.({ step: 'check', status: 'running' });
      return doneResult;
    },
    hasInstallLog: async () => true,
    runFolderExists: async () => true,
    removeRunFolder: async (_c, folder) => {
      state.removed.push(folder);
    },
    readInstalled: async () => ({ kind: 'none' }),
    ...over,
  } as StackInstallRunDeps;
  return Object.defineProperties(deps, {
    removed: { get: () => state.removed },
    launches: { get: () => state.launches },
  }) as Deps;
}

interface Setup {
  host: StackInstallRuns;
  store: RunStore;
  connect: ReturnType<typeof vi.fn>;
  jobs: StackInstallJobState[];
  log: ReturnType<typeof vi.fn>;
  stored: { run: StoredInstallRun | null; cleared: number };
}
const hosts: StackInstallRuns[] = [];

function setup(
  options: {
    store?: RunStore;
    connect?: (l: SshStackHostLocation) => Promise<SshConnection>;
    deps?: Partial<StackInstallRunDeps>;
    stored?: StoredInstallRun | null;
  } = {}
): Setup {
  const store = options.store ?? memoryStore();
  const connect = vi.fn(options.connect ?? (async () => connection()));
  const stored = { run: options.stored ?? null, cleared: 0 };
  const log = vi.fn();
  const host = createStackInstallRuns({
    store,
    connect,
    deps: options.deps,
    readStoredRun: () => stored.run,
    clearStoredRun: () => {
      stored.run = null;
      stored.cleared += 1;
    },
    log,
  });
  hosts.push(host);
  const jobs: StackInstallJobState[] = [];
  host.onJob((state) => jobs.push(state));
  return { host, store, connect, jobs, log, stored };
}

/** Lets promise chains and zero-delay timers run out, without moving the clock far. */
async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}
/** `host.settled()` would wait for a body that never returns, so the tests only flush. */
async function settle(_host: StackInstallRuns): Promise<void> {
  await flush();
}

/** A live run left in `store` by a host that never finishes `follow`; the launch completed. */
async function liveRunAfterLaunch(store: RunStore, extra: Partial<StackInstallRunDeps> = {}): Promise<string> {
  const first = setup({ store, deps: fakeDeps({ follow: never, ...extra }) });
  const started = await first.host.start(location, OPTIONS);
  expect(started.success).toBe(true);
  await settle(first.host);
  first.host.suspendForQuit();
  const rows = await store.list({ live: true });
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

const phases = (jobs: StackInstallJobState[]) => jobs.map((j) => j.phase);

beforeEach(() => {
  beginModes.length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.progress()?.close();
  vi.useRealTimers();
});

describe('a run from start to done', () => {
  it('emits running then done, launches once and cleans up the run folder', async () => {
    const deps = fakeDeps();
    const t = setup({ deps });
    const started = await t.host.start(location, OPTIONS);
    expect(started).toMatchObject({ success: true, job: { phase: 'running', host: expect.any(String) } });
    if (started.success) {
      expect(started.job.steps[0]).toMatchObject({ id: 'download', status: 'running' });
      expect(started.job.steps[1]).toMatchObject({ id: 'copy', status: 'waiting' });
    }
    await settle(t.host);
    expect(deps.launches).toBe(1);
    expect(deps.removed).toEqual([RUN_FOLDER]);
    expect(phases(t.jobs)[0]).toBe('running');
    expect(t.jobs.at(-1)).toMatchObject({ phase: 'done', result: { version: VERSION } });
    expect(t.host.job()?.phase).toBe('done');
    expect(t.host.installRunning()).toBe(false);
    expect(t.connect).toHaveBeenCalledTimes(1);
  });

  it('shows the run in runs:list through progress()', async () => {
    const t = setup({ deps: fakeDeps() });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    expect(t.host.progress()?.list().map((v) => v.kind)).toEqual([STACK_INSTALL]);
  });

  it('clearFinished dismisses the ended run', async () => {
    const t = setup({ deps: fakeDeps() });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    t.host.clearFinished();
    await settle(t.host);
    expect(t.host.job()).toBeNull();
  });

  it('logs run events as run event', async () => {
    const t = setup({ deps: fakeDeps() });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    expect(t.log.mock.calls.some(([message]) => message === 'run event')).toBe(true);
  });
});

describe('the first connect', () => {
  it('fails at once with the connect message, in one attempt', async () => {
    const deps = fakeDeps();
    const t = setup({ deps, connect: async () => Promise.reject(new StackConnectError('connect_failed', 'connect ETIMEDOUT')) });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.connect).toHaveBeenCalledTimes(1);
    expect(deps.launches).toBe(0);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'connect_failed', message: 'connect ETIMEDOUT' } });
  });

  it('Give up while it is in flight ends the run and shows the given-up message', async () => {
    const deps = fakeDeps();
    const t = setup({ deps, connect: never });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({ phase: 'running', waiting: 'connection' });
    expect(await t.host.giveUp()).toBe(true);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'given_up', message: `Gave up on the install on ${HOST}.` } });
    expect(t.host.installRunning()).toBe(false);
    expect(deps.launches).toBe(0);
  });
});

describe('a resume', () => {
  it('backs off until connected, shows reconnecting, then finishes', async () => {
    const store = memoryStore();
    await liveRunAfterLaunch(store);
    const deps = fakeDeps();
    let attempts = 0;
    const t = setup({
      store,
      deps,
      connect: async () => {
        attempts += 1;
        if (attempts <= 2) throw new StackConnectError('connect_failed', 'connect ETIMEDOUT');
        return connection();
      },
    });
    t.host.open();
    await settle(t.host);
    expect(attempts).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(attempts).toBe(1);
    expect(t.host.job()).toMatchObject({ phase: 'running', waiting: 'connection', reconnecting: { attempts: 1 } });
    await vi.advanceTimersByTimeAsync(2_000);
    await settle(t.host);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle(t.host);
    expect(attempts).toBe(3);
    expect(t.host.job()).toMatchObject({ phase: 'done' });
    expect(t.jobs.some((j) => j.reconnecting)).toBe(true);
    expect(deps.launches).toBe(0);
    expect(deps.removed).toEqual([RUN_FOLDER]);
  });

  it('Give up while backing off ends the run, with no further attempt', async () => {
    const store = memoryStore();
    await liveRunAfterLaunch(store);
    const t = setup({ store, deps: fakeDeps(), connect: async () => Promise.reject(new StackConnectError('connect_failed', 'down')) });
    t.host.open();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    const before = t.connect.mock.calls.length;
    expect(t.host.job()).toMatchObject({ waiting: 'connection' });
    expect(await t.host.giveUp()).toBe(true);
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.connect.mock.calls.length).toBe(before);
    expect(t.host.job()).toMatchObject({
      phase: 'failed',
      error: { code: 'given_up', message: `Gave up on the install on ${HOST}. It may still be running there; its output is in ${RUN_FOLDER}/install.log.` },
    });
    expect(t.log.mock.calls.some(([message]) => message === 'run given up')).toBe(true);
  });

  it('stops backing off on a reason waiting won’t fix', async () => {
    const store = memoryStore();
    await liveRunAfterLaunch(store);
    const t = setup({ store, deps: fakeDeps(), connect: async () => Promise.reject(new StackConnectError('auth_failed', 'Sign-in refused.')) });
    t.host.open();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'auth_failed', message: 'Sign-in refused.' } });
  });
});

describe('a run left waiting for its connection', () => {
  it('is resumed on the backoff after a relaunch, and finishes', async () => {
    const store = memoryStore();
    const first = setup({ store, deps: fakeDeps(), connect: never });
    await first.host.start(location, OPTIONS);
    await settle(first.host);
    first.host.suspendForQuit();
    expect(await store.list({ live: true })).toMatchObject([{ status: 'waiting', waitingFor: 'ssh' }]);

    const deps = fakeDeps();
    const t = setup({ store, deps });
    t.host.open();
    await settle(t.host);
    expect(t.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(t.connect).toHaveBeenCalledTimes(1);
    expect(t.host.job()).toMatchObject({ phase: 'done' });
  });

  it('is not resumed by a Give up that lands first', async () => {
    const store = memoryStore();
    const first = setup({ store, deps: fakeDeps(), connect: never });
    await first.host.start(location, OPTIONS);
    await settle(first.host);
    first.host.suspendForQuit();
    const t = setup({ store, deps: fakeDeps() });
    t.host.open();
    await settle(t.host);
    expect(await t.host.giveUp()).toBe(true);
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.connect).not.toHaveBeenCalled();
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'given_up' } });
  });

  it('a run started here that parks a second time uses the backoff', async () => {
    const t = setup({ deps: fakeDeps(), connect: never });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    expect(beginModes).toEqual(['once']);
    const [row] = await t.store.list({ live: true });
    // Try again re-enters the run, which parks for the connection again.
    await t.host.progress()!.retry(row!.id);
    await settle(t.host);
    expect(beginModes).toEqual(['once', 'backoff']);
  });

  it('Give up that finds the run already running leaves its connection open', async () => {
    const conn = connection();
    let answer: (c: SshConnection) => void = () => undefined;
    const t = setup({ deps: fakeDeps({ follow: never }), connect: () => new Promise<SshConnection>((resolve) => (answer = resolve)) });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    // The connection answers between Give up reading a waiting row and giving it up.
    const progress = t.host.progress()!;
    vi.spyOn(progress, 'giveUp').mockImplementation(async () => {
      answer(conn);
      await flush();
      return false;
    });
    expect(await t.host.giveUp()).toBe(false);
    await settle(t.host);
    expect(conn.close).not.toHaveBeenCalled();
    expect(t.host.job()).toMatchObject({ phase: 'running' });
  });
});

describe('an in-step reconnect', () => {
  const lost = () => new StackInstallError('connection_lost', 'lost', { runFolder: RUN_FOLDER, seenLines: 2, startedAt: Date.now() });

  it('Give up stops the run and the callout shows the given-up message', async () => {
    let calls = 0;
    const deps = fakeDeps({
      follow: async () => {
        calls += 1;
        throw lost();
      },
    });
    let first = true;
    const t = setup({
      deps,
      connect: async () => {
        if (first) {
          first = false;
          return connection();
        }
        throw new StackConnectError('connect_failed', 'down');
      },
    });
    await t.host.start(location, OPTIONS);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({ phase: 'running', waiting: 'connection', reconnecting: { attempts: expect.any(Number) } });
    expect(await t.host.giveUp()).toBe(true);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'given_up' } });
    expect(t.host.installRunning()).toBe(false);
    expect(calls).toBe(1);
  });

  it('Stop while reconnecting gives up the run and shows the given-up message', async () => {
    const deps = fakeDeps({
      follow: async () => {
        throw lost();
      },
    });
    let first = true;
    const t = setup({
      deps,
      connect: async () => {
        if (first) {
          first = false;
          return connection();
        }
        throw new StackConnectError('connect_failed', 'down');
      },
    });
    await t.host.start(location, OPTIONS);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({ waiting: 'connection', stoppable: false });
    expect(t.host.stop()).toBe(true);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({
      phase: 'failed',
      error: { code: 'given_up', message: expect.stringContaining('It may still be running there') },
    });
    expect(t.host.installRunning()).toBe(false);
  });

  it('reconnects and follows on from where it was', async () => {
    let calls = 0;
    const deps = fakeDeps({
      follow: async (d) => {
        calls += 1;
        if (calls === 1) throw lost();
        expect(d.seenLines).toBe(2);
        return doneResult;
      },
    });
    const t = setup({ deps });
    await t.host.start(location, OPTIONS);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(t.host.job()?.phase).toBe('done');
    expect(calls).toBe(2);
  });
});

describe('Give up during the launch reconcile’s reconnect', () => {
  it('ends the run instead of parking it for an answer, and a new start is accepted', async () => {
    const store = memoryStore();
    const first = setup({ store, deps: fakeDeps({ launch: async (d) => { await d.onRunFolder?.(RUN_FOLDER); return never(); } }) });
    await first.host.start(location, OPTIONS);
    await settle(first.host);
    first.host.suspendForQuit();
    let connects = 0;
    const t = setup({
      store,
      deps: fakeDeps({
        hasInstallLog: async () => {
          throw new Error('no route to host');
        },
      }),
      connect: () => {
        connects += 1;
        return connects === 1 ? Promise.resolve(connection()) : never();
      },
    });
    t.host.open();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(connects).toBe(2);
    expect(await store.list({ live: true })).toMatchObject([{ status: 'running' }]);
    const gave = t.host.giveUp();
    await settle(t.host);
    expect(await gave).toBe(true);
    expect(await store.list({ live: true })).toHaveLength(0);
    expect(await store.list({})).toMatchObject([{ status: 'interrupted' }]);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'given_up' } });
    expect(t.host.installRunning()).toBe(false);
    t.host.clearFinished();
    expect(await t.host.start(location, OPTIONS)).toMatchObject({ success: true });
  });
});

describe('a store write failure', () => {
  it('ends the view as stopped unexpectedly and closes the connection', async () => {
    const inner = memoryStore();
    let writes = 0;
    let failing = false;
    const store: RunStore = {
      ...inner,
      write: async (...args) => {
        writes += 1;
        if (failing) throw new Error('disk full');
        return inner.write(...args);
      },
    };
    const conn = connection();
    // The step outcome the engine can't journal: every write fails once `follow` has answered.
    const follow = async () => {
      failing = true;
      return doneResult;
    };
    const t = setup({ store, deps: fakeDeps({ follow }), connect: async () => conn });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.host);
    expect(writes).toBeGreaterThan(0);
    expect(t.log.mock.calls.some(([m, d]) => m === 'run event' && (d as { type?: string }).type === 'store.write_failed')).toBe(true);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { message: 'The install stopped unexpectedly.' } });
    expect(conn.close).toHaveBeenCalled();
  });
});

describe('run actions name the live run', () => {
  it('stopRun, retryRun and giveUpRun refuse another run id and act on the live one', async () => {
    const deps = fakeDeps({
      follow: (d) =>
        new Promise((_resolve, reject) => {
          d.onStep?.({ step: 'check', status: 'running' });
          d.signal?.addEventListener('abort', () => reject(new StackInstallError('cancelled', 'stopped')));
        }),
    });
    const t = setup({ deps });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS);
    const [row] = await t.store.list({ live: true });
    expect(() => t.host.stopRun('other')).toThrow('Nothing here can be stopped now.');
    expect(t.host.job()?.phase).toBe('running');
    await expect(t.host.giveUpRun('other')).rejects.toThrow('That run can’t be given up now.');
    await expect(t.host.retryRun('other')).rejects.toThrow('Start the install again from Settings.');
    expect(() => t.host.stopRun(row!.id)).not.toThrow();
    await settle(t.host);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'cancelled' } });
  });

  it('giveUpRun with another id leaves a waiting run alone', async () => {
    const t = setup({ deps: fakeDeps(), connect: never });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    const [row] = await t.store.list({ live: true });
    await expect(t.host.giveUpRun('other')).rejects.toThrow('That run can’t be given up now.');
    expect(await t.store.list({ live: true })).toHaveLength(1);
    await t.host.giveUpRun(row!.id);
    await settle(t.host);
    expect(await t.store.list({ live: true })).toHaveLength(0);
  });
});

describe('Stop', () => {
  it('is refused before the no-progress time and accepted after, restarting on a new step', async () => {
    let step: ((id: string) => void) | undefined;
    let abort: (() => void) | undefined;
    const deps = fakeDeps({
      follow: (d) =>
        new Promise((_resolve, reject) => {
          step = (id) => d.onStep?.({ step: id, status: 'running' });
          d.onStep?.({ step: 'check', status: 'running' });
          d.signal?.addEventListener('abort', () => reject(new StackInstallError('cancelled', 'stopped')));
          abort = () => undefined;
        }),
    });
    const t = setup({ deps });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    expect(t.host.stop()).toBe(false);
    await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS - 60_000);
    expect(t.host.stop()).toBe(false);
    expect(t.host.job()?.stoppable).toBe(false);
    step?.('verify');
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(NO_PROGRESS_STOP_MS - 1_000);
    expect(t.host.job()?.stoppable).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.host.job()?.stoppable).toBe(true);
    expect(t.host.stop()).toBe(true);
    await settle(t.host);
    expect(t.host.job()).toMatchObject({
      phase: 'failed',
      error: { code: 'cancelled', message: `Stopped the agent stack install on ${HOST}. Its output is in ${RUN_FOLDER}/install.log.` },
    });
    expect(abort).toBeDefined();
  });

  it('stopRun throws when nothing can be stopped', () => {
    const t = setup();
    expect(() => t.host.stopRun('x')).toThrow('Nothing here can be stopped now.');
  });
});

describe('quit', () => {
  it('a connection drop after suspendForQuit is never journaled; the run stays live', async () => {
    let fail: ((error: unknown) => void) | undefined;
    const store = memoryStore();
    const deps = fakeDeps({ follow: () => new Promise((_resolve, reject) => (fail = reject)) });
    const t = setup({ store, deps });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    t.host.suspendForQuit();
    fail?.(new StackInstallError('connection_lost', 'the link dropped', { runFolder: RUN_FOLDER, seenLines: 1, startedAt: 1 }));
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.host);
    const rows = await store.list({ live: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('running');
    expect(t.log.mock.calls.some(([message]) => message === 'run failed')).toBe(false);
    // A new launch resumes it.
    const next = setup({ store, deps: fakeDeps() });
    next.host.open();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(next.host);
    expect(next.host.job()?.phase).toBe('done');
  });
});

describe('start refusals', () => {
  it('refuses while a run executes', async () => {
    const t = setup({ deps: fakeDeps({ follow: never }) });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    expect(await t.host.start(location, OPTIONS)).toEqual({ success: false, error: `An install is already running on ${HOST}.` });
  });

  it('installRunning counts an executing run, not one waiting for its connection', async () => {
    const waiting = setup({ deps: fakeDeps(), connect: never });
    await waiting.host.start(location, OPTIONS);
    await settle(waiting.host);
    expect(waiting.host.installRunning()).toBe(false);
    const running = setup({ deps: fakeDeps({ follow: never }) });
    await running.host.start(location, OPTIONS);
    expect(running.host.installRunning()).toBe(true);
    await settle(running.host);
    expect(running.host.installRunning()).toBe(true);
  });

  it('refuses with the give-up text while a run waits for its connection', async () => {
    const t = setup({ deps: fakeDeps(), connect: never });
    await t.host.start(location, OPTIONS);
    await settle(t.host);
    expect(await t.host.start(location, OPTIONS)).toEqual({
      success: false,
      error: `An install on ${HOST} is waiting to reconnect. Give it up first.`,
    });
  });

  describe('a run waiting for an answer', () => {
    /** A run whose launch journaled its folder and then lost its way, so its reconcile can't tell. */
    async function waitingForAnswer(): Promise<Setup & { answer: { logged: boolean } }> {
      const store = memoryStore();
      const first = setup({ store, deps: fakeDeps({ launch: async (d) => { await d.onRunFolder?.(RUN_FOLDER); return never(); } }) });
      await first.host.start(location, OPTIONS);
      await settle(first.host);
      first.host.suspendForQuit();
      const answer = { logged: false };
      const t = setup({
        store,
        deps: fakeDeps({
          hasInstallLog: async () => {
            if (!answer.logged) throw new Error('no route to host');
            return true;
          },
          reconnect: async () => null,
        }),
      });
      t.host.open();
      await vi.advanceTimersByTimeAsync(1_000);
      await settle(t.host);
      return Object.assign(t, { answer });
    }

    it('shows failed with Try again, refuses a start with the give-up text, and retries to done', async () => {
      const t = await waitingForAnswer();
      expect(t.host.job()).toMatchObject({ phase: 'failed', waiting: 'answer', error: { message: expect.stringContaining('Couldn’t reach') } });
      expect(t.host.installRunning()).toBe(false);
      expect(await t.host.start(location, OPTIONS)).toEqual({
        success: false,
        error: `An install on ${HOST} is waiting to reconnect. Give it up first.`,
      });
      t.answer.logged = true;
      expect(await t.host.retry()).toBe(true);
      await settle(t.host);
      expect(t.host.job()?.phase).toBe('done');
      expect(await t.host.retry()).toBe(false);
    });

    it('Give up ends it', async () => {
      const t = await waitingForAnswer();
      expect(await t.host.giveUp()).toBe(true);
      await settle(t.host);
      expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'given_up' } });
      expect(t.host.installRunning()).toBe(false);
    });

    it('retryRun and giveUpRun throw their texts when there is nothing to do', async () => {
      const t = setup();
      await expect(t.host.retryRun('x')).rejects.toThrow('Start the install again from Settings.');
      await expect(t.host.giveUpRun('x')).rejects.toThrow('That run can’t be given up now.');
    });
  });
});

describe('the stored installRun', () => {
  const stored = (over: Partial<StoredInstallRun> = {}): StoredInstallRun => ({
    key: KEY,
    runFolder: RUN_FOLDER,
    kind: 'upgrade',
    version: 'v0.3.17',
    startedAt: Date.now(),
    ...over,
  });

  it('a key that doesn’t parse is deleted without starting a run', async () => {
    const store = memoryStore();
    const t = setup({ store, deps: fakeDeps(), stored: stored({ key: '{"kind":"ssh"}' }) });
    t.host.open();
    await settle(t.host);
    expect(t.stored.cleared).toBe(1);
    expect(await store.list({})).toHaveLength(0);
  });

  it('a key that isn’t JSON is deleted without starting a run', async () => {
    const store = memoryStore();
    const t = setup({ store, deps: fakeDeps(), stored: stored({ key: 'not json' }) });
    t.host.open();
    await settle(t.host);
    expect(t.stored.cleared).toBe(1);
    expect(await store.list({})).toHaveLength(0);
  });

  it('one whose run is already live is deleted without a second run', async () => {
    const store = memoryStore();
    await liveRunAfterLaunch(store);
    const t = setup({ store, deps: fakeDeps({ follow: never }), stored: stored() });
    t.host.open();
    await settle(t.host);
    expect(t.stored.cleared).toBe(1);
    expect(await store.list({})).toHaveLength(1);
  });

  it('a resume past the 4 hour limit from the launch makes one attempt, then fails with timed_out', async () => {
    const t = setup({
      deps: fakeDeps(),
      connect: async () => Promise.reject(new StackConnectError('connect_failed', 'down')),
      stored: stored({ startedAt: Date.now() - 5 * 60 * 60_000 }),
    });
    t.host.open();
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.connect).toHaveBeenCalledTimes(1);
    expect(t.host.job()).toMatchObject({ phase: 'failed', error: { code: 'timed_out' } });
  });

  it('a resume whose launch was more than 4 hours ago still connects and finishes', async () => {
    const store = memoryStore();
    await liveRunAfterLaunch(store, {
      launch: async (d) => {
        await d.onRunFolder?.(RUN_FOLDER);
        return { runFolder: RUN_FOLDER, startedAt: Date.now() - 5 * 60 * 60_000 };
      },
    });
    const t = setup({ store, deps: fakeDeps() });
    t.host.open();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(t.connect).toHaveBeenCalledTimes(1);
    expect(t.host.job()).toMatchObject({ phase: 'done' });
  });

  it('a readable one becomes a run that follows its folder without launching, then is deleted', async () => {
    const deps = fakeDeps();
    const follow = vi.spyOn(deps, 'follow');
    const t = setup({ deps, stored: stored() });
    t.host.open();
    await settle(t.host);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(t.host);
    expect(deps.launches).toBe(0);
    expect(follow).toHaveBeenCalledWith(expect.objectContaining({ runFolder: RUN_FOLDER }));
    expect(t.stored.cleared).toBe(1);
    expect(t.stored.run).toBeNull();
    expect(t.host.job()).toMatchObject({ phase: 'done', kind: 'upgrade', version: 'v0.3.17' });
    expect(t.log.mock.calls.some(([message]) => message === 'install adopted')).toBe(true);
  });

  it('a start right after open waits for the adoption and is refused, leaving the adopted input alone', async () => {
    const store = memoryStore();
    const t = setup({ store, deps: fakeDeps({ follow: never }), stored: stored() });
    t.host.open();
    const result = await t.host.start(location, { kind: 'install', leaveOutModels: true });
    expect(result.success).toBe(false);
    await settle(t.host);
    const rows = await store.list({ live: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.input).toMatchObject({ kind: 'upgrade', leaveOutModels: false });
  });
});
