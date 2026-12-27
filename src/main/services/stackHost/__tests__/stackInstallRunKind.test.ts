import { createLockTable, createRuns, type Runs, type RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { crashMatrix, type EffectLedger } from 'durable-runs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import type { SshStackHostLocation } from '../../../../shared/types/stackHostLocation';
import type { RunProgressView } from '../../../../shared/types/runs';
import { createRunProgress, type RunProgress } from '../../runs/runProgress';
import type { SshConnection } from '../sshConnection';
import { StackInstallError, type StackInstallResult } from '../sshStackInstall';
import type { StackRelease } from '../stackRelease';
import type { SshResource } from '../stackInstallConnector';
import {
  STACK_INSTALL,
  STACK_INSTALL_DEDUPE,
  stackInstallDefinition,
  stackInstallProgress,
  type StackInstallRunDeps,
  type StackInstallRunInput,
} from '../stackInstallRunKind';

const location = { kind: 'ssh', user: 'me', host: 'box.example.com', stackFolder: '/srv/stack', key: { kind: 'agent' } } as unknown as SshStackHostLocation;
const HOST = 'me@box.example.com';
const RUN_FOLDER = '/tmp/boundary-stack-install.abc';
const STARTED = 1_000;
const VERSION = SOVEREIGN_AGENT_STACK_VERSION;

const input = (over: Partial<StackInstallRunInput> = {}): StackInstallRunInput => ({
  location,
  kind: 'install',
  leaveOutModels: false,
  ...over,
});

const release = { version: VERSION, name: `sovereign-agent-stack-${VERSION}` } as unknown as StackRelease;
const doneResult: StackInstallResult = { version: VERSION, previousVersion: null, fresh: true, backup: null, needsUser: [], notices: [] };

type Conn = SshConnection & { close: ReturnType<typeof vi.fn>; tag: string };
const conn = (tag = 'c1'): Conn => ({ close: vi.fn(), tag }) as unknown as Conn;

/** Deps whose host effects all succeed; each test overrides what it exercises. */
function fakeDeps(over: Partial<StackInstallRunDeps> = {}): StackInstallRunDeps & { removed: string[]; reports: unknown[] } {
  const removed: string[] = [];
  const reports: unknown[] = [];
  return {
    removed,
    reports,
    fetchRelease: async () => release,
    launch: async (d) => {
      await d.onRunFolder?.(RUN_FOLDER);
      return { runFolder: RUN_FOLDER, startedAt: STARTED };
    },
    follow: async (d) => {
      d.onStep?.({ step: 'check', status: 'running' });
      return doneResult;
    },
    hasInstallLog: async () => true,
    runFolderExists: async () => true,
    removeRunFolder: async (_c, folder) => {
      removed.push(folder);
    },
    readInstalled: async () => ({ kind: 'none' }),
    reconnect: async () => null,
    report: (_id, _scope, r) => {
      reports.push(r);
    },
    suspended: () => false,
    now: () => STARTED,
    ...over,
  };
}

interface Host {
  runs: Runs;
  progress: RunProgress;
  settle(): Promise<void>;
  view(runId: string): RunProgressView | null;
}
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.progress.close();
});

function host(store: RunStore, deps: StackInstallRunDeps, ssh: () => SshResource | null): Host {
  let progress: RunProgress | null = null;
  const runs = createRuns({
    store,
    definitions: [stackInstallDefinition({ ...deps, report: (id, scope, r) => { deps.report(id, scope, r); progress?.report(id, scope, r); } })],
    resources: { ssh },
    onEvent: (event) => progress?.onEvent(event),
    locks: createLockTable().locksFor('main'),
    bus: null,
  });
  progress = createRunProgress({ runs, types: [stackInstallProgress] });
  const made: Host = {
    runs,
    progress,
    settle: async () => {
      for (let i = 0; i < 3; i += 1) {
        await runs.settled();
        await progress!.settled();
      }
    },
    view: (id) => progress!.view(id),
  };
  hosts.push(made);
  return made;
}

async function startRun(h: Host, runInput: StackInstallRunInput = input()): Promise<string> {
  await h.runs.ready;
  const run = await h.runs.start(STACK_INSTALL, runInput, { dedupeKey: STACK_INSTALL_DEDUPE, subjects: [JSON.stringify(location)] });
  await h.settle();
  return run.id;
}

const statuses = (v: RunProgressView | null) => v?.steps.map((s) => `${s.id}:${s.status}`);

describe('crash matrix', () => {
  it('stack.ssh-install launches once whatever the crash', async () => {
    const cases = await crashMatrix({
      definition: (ledger: EffectLedger) =>
        stackInstallDefinition(
          fakeDeps({
            launch: async (d) => {
              await d.onRunFolder?.(RUN_FOLDER);
              ledger.hit('launch', RUN_FOLDER);
              return { runFolder: RUN_FOLDER, startedAt: STARTED };
            },
            hasInstallLog: async () => ledger.happened('launch'),
            removeRunFolder: async (_c, folder) => {
              ledger.hit('removeRunFolder', folder);
            },
          })
        ),
      input: input(),
      resources: { ssh: () => ({ connection: conn() }) },
      exactlyOnce: ['launch'],
    });
    expect(cases.length).toBeGreaterThan(0);
  });
});

describe('launch reconcile', () => {
  /** Runs a first host whose launch checkpoints `checkpoints` then never finishes, quits it, and resumes on a new host. */
  async function resumeAfter(
    checkpoints: unknown[],
    deps: StackInstallRunDeps,
    ssh: () => SshResource | null = () => ({ connection: conn() }),
    settle = true
  ) {
    const store = memoryStore();
    const first = host(
      store,
      fakeDeps({
        launch: async (d) => {
          if (checkpoints.length) await d.onRunFolder?.((checkpoints[0] as { runFolder: string }).runFolder);
          return new Promise<never>(() => undefined);
        },
      }),
      () => ({ connection: conn() })
    );
    await first.runs.ready;
    const run = await first.runs.start(STACK_INSTALL, input(), { dedupeKey: STACK_INSTALL_DEDUPE, subjects: ['x'] });
    await vi.waitFor(async () => expect((await store.get(run.id))?.steps.length).toBeGreaterThan(0));
    const next = host(store, deps, ssh);
    if (settle) await next.settle();
    return { next, runId: run.id, store };
  }

  it('with no checkpoint the body runs again', async () => {
    const deps = fakeDeps();
    const launch = vi.spyOn(deps, 'launch');
    const { next, runId } = await resumeAfter([], deps);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(next.view(runId)?.status).toBe('completed');
  });

  it('a folder with an install log counts as launched, with startedAt from now', async () => {
    const deps = fakeDeps({ hasInstallLog: async () => true, now: () => 5_000 });
    const launch = vi.spyOn(deps, 'launch');
    const { next, runId } = await resumeAfter([{ runFolder: RUN_FOLDER }], deps);
    expect(launch).not.toHaveBeenCalled();
    const copy = next.view(runId)?.steps.find((s) => s.id === 'copy');
    expect(copy?.extra).toEqual({ version: VERSION, runFolder: RUN_FOLDER, startedAt: 5_000 });
  });

  it('a folder with no install log is removed and the body runs again', async () => {
    const deps = fakeDeps({ hasInstallLog: async () => false });
    const launch = vi.spyOn(deps, 'launch');
    const { next, runId } = await resumeAfter([{ runFolder: RUN_FOLDER }], deps);
    expect(deps.removed).toContain(RUN_FOLDER);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(next.view(runId)?.status).toBe('completed');
  });

  it('both checkpoints count as launched without reading the host', async () => {
    const store = memoryStore();
    let quit = false;
    const first = host(
      store,
      fakeDeps({
        suspended: () => quit,
        launch: async (d) => {
          await d.onRunFolder?.(RUN_FOLDER);
          quit = true;
          return { runFolder: RUN_FOLDER, startedAt: STARTED };
        },
      }),
      () => ({ connection: conn() })
    );
    await first.runs.ready;
    const run = await first.runs.start(STACK_INSTALL, input(), { dedupeKey: STACK_INSTALL_DEDUPE, subjects: ['x'] });
    await vi.waitFor(async () => expect((await store.get(run.id))?.steps[0]?.checkpoints.length).toBe(2));
    const deps = fakeDeps({
      hasInstallLog: async () => {
        throw new Error('the host must not be read');
      },
    });
    const launch = vi.spyOn(deps, 'launch');
    const next = host(store, deps, () => ({ connection: conn() }));
    await next.settle();
    expect(launch).not.toHaveBeenCalled();
    expect(next.view(run.id)?.steps.find((s) => s.id === 'copy')?.extra).toEqual({ version: VERSION, runFolder: RUN_FOLDER, startedAt: STARTED });
    expect(next.view(run.id)?.status).toBe('completed');
  });

  it('a read that throws, then a reconnect, reads again over the new connection', async () => {
    const fresh = conn('c2');
    const reads: string[] = [];
    const deps = fakeDeps({
      hasInstallLog: async (c) => {
        reads.push((c as Conn).tag);
        if ((c as Conn).tag === 'c1') throw new Error('dropped');
        return true;
      },
      reconnect: async () => fresh,
    });
    const launch = vi.spyOn(deps, 'launch');
    const { next, runId } = await resumeAfter([{ runFolder: RUN_FOLDER }], deps);
    expect(reads).toEqual(['c1', 'c2']);
    expect(launch).not.toHaveBeenCalled();
    expect(next.view(runId)?.status).toBe('completed');
  });

  it('a reconnect that gives up leaves the run waiting for an answer', async () => {
    const deps = fakeDeps({
      hasInstallLog: async () => {
        throw new Error('dropped');
      },
      reconnect: async () => null,
    });
    const { next, runId } = await resumeAfter([{ runFolder: RUN_FOLDER }], deps);
    const view = next.view(runId);
    expect(view?.status).toBe('waiting');
    expect(view?.waitingFor).toBe('answer');
    expect(view?.error?.message).toBe(`Couldn’t reach ${HOST} to see whether the install started there.`);
    expect(view?.error?.step).toBe('copy');
  });

  it('a quit during the reconcile never parks the run for an answer', async () => {
    let suspended = false;
    const deps = fakeDeps({
      suspended: () => suspended,
      hasInstallLog: async () => {
        suspended = true;
        throw new Error('the quit dropped it');
      },
      reconnect: async () => null,
    });
    const { runId, store } = await resumeAfter([{ runFolder: RUN_FOLDER }], deps, undefined, false);
    await vi.waitFor(() => expect(suspended).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stored = await store.get(runId);
    expect(stored?.run.status).not.toBe('waiting');
    expect(stored?.run.waitingFor ?? null).not.toBe('answer');
  });
});

describe('follow', () => {
  it('reports planned steps as steps and unplanned ones as details, in order', async () => {
    const deps = fakeDeps({
      follow: async (d) => {
        d.onStep?.({ step: 'check', status: 'running' });
        d.onStep?.({ step: 'mystery', status: 'running' });
        d.onStep?.({ step: 'doctor', status: 'done' });
        return doneResult;
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    await startRun(h);
    expect(deps.reports).toEqual([
      { step: 'download' },
      { step: 'copy' },
      { step: 'check' },
      { detail: 'mystery' },
      { step: 'doctor' },
    ]);
  });

  it('follows from line 0 with the run folder kept, then cleans up', async () => {
    const deps = fakeDeps();
    const follow = vi.spyOn(deps, 'follow');
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    expect(follow.mock.calls[0]![0]).toMatchObject({ runFolder: RUN_FOLDER, seenLines: 0, startedAt: STARTED, keepRunFolder: true, hostLabel: HOST });
    expect(deps.removed).toEqual([RUN_FOLDER]);
    const view = h.view(runId);
    expect(view?.status).toBe('completed');
    expect(statuses(view)?.every((s) => s.endsWith(':done'))).toBe(true);
    expect(view?.steps.at(-1)?.extra).toEqual({ result: doneResult });
  });

  it('a gone folder at the launch version is done with the note', async () => {
    const deps = fakeDeps({
      runFolderExists: async () => false,
      readInstalled: async () => ({ kind: 'release', version: VERSION }),
    });
    const follow = vi.spyOn(deps, 'follow');
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    expect(follow).not.toHaveBeenCalled();
    const last = h.view(runId)?.steps.at(-1);
    expect(last?.extra).toMatchObject({ note: 'Finished, but its report is gone.', result: { version: VERSION, fresh: false } });
  });

  it('a gone folder at another version fails with no_result and cleans up', async () => {
    const deps = fakeDeps({
      runFolderExists: async () => false,
      readInstalled: async () => ({ kind: 'release', version: '0.0.0' }),
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    const view = h.view(runId);
    expect(view?.error?.message).toBe(
      `The install on ${HOST} isn’t running any more: its run folder is gone, so it ended. Check the connection to see what that computer has now.`
    );
    expect(view?.error?.extra).toMatchObject({ code: 'no_result' });
    expect(deps.removed).toEqual([RUN_FOLDER]);
  });

  it('a connection_lost then a reconnect follows on from the lines already read', async () => {
    const fresh = conn('c2');
    const calls: { tag: string; seenLines: number }[] = [];
    const deps = fakeDeps({
      follow: async (d) => {
        calls.push({ tag: (d.connection as Conn).tag, seenLines: d.seenLines });
        if (calls.length === 1) {
          d.onLines?.(7);
          throw new StackInstallError('connection_lost', 'lost', { runFolder: RUN_FOLDER, seenLines: 7, startedAt: STARTED });
        }
        return doneResult;
      },
      reconnect: async () => fresh,
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    expect(calls).toEqual([
      { tag: 'c1', seenLines: 0 },
      { tag: 'c2', seenLines: 7 },
    ]);
    expect(h.view(runId)?.status).toBe('completed');
    // cleanup uses the replaced connection
    expect(deps.removed).toEqual([RUN_FOLDER]);
  });

  it('a stop that lands while reconnecting never follows again, so install.sh gets no TERM', async () => {
    let reached!: () => void;
    const at = new Promise<void>((resolve) => (reached = resolve));
    let follows = 0;
    let release!: (c: Conn) => void;
    const deps = fakeDeps({
      follow: async () => {
        follows += 1;
        throw new StackInstallError('connection_lost', 'lost', { runFolder: RUN_FOLDER, seenLines: 3, startedAt: STARTED });
      },
      reconnect: () => {
        reached();
        return new Promise<Conn>((resolve) => (release = resolve));
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    await h.runs.ready;
    const run = await h.runs.start(STACK_INSTALL, input(), { dedupeKey: STACK_INSTALL_DEDUPE, subjects: ['x'] });
    await at;
    const stopping = h.progress.stop(run.id);
    release(conn('c2'));
    await stopping;
    await h.settle();
    expect(follows).toBe(1);
    expect(h.view(run.id)?.status).toBe('stopped');
    expect(deps.removed).toEqual([]);
  });

  it('a reconnect that gives up fails with the lost message and keeps the run folder', async () => {
    const deps = fakeDeps({
      follow: async () => {
        throw new StackInstallError('connection_lost', 'Lost track of it.', { runFolder: RUN_FOLDER, seenLines: 2, startedAt: STARTED });
      },
      reconnect: async () => null,
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    const view = h.view(runId);
    expect(view?.error?.message).toBe('Lost track of it.');
    expect(view?.error?.extra).toMatchObject({ code: 'connection_lost', runFolder: RUN_FOLDER });
    expect(deps.removed).toEqual([]);
  });

  it('an install.sh failure carries rolledBack and backup and cleans up', async () => {
    const deps = fakeDeps({
      follow: async () => {
        throw new StackInstallError('doctor_failed', 'doctor said no', { step: 'doctor', logTail: ['l'], rolledBack: true, backup: '/b' });
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    const view = h.view(runId);
    expect(view?.error).toMatchObject({ step: 'doctor', message: 'doctor said no', logTail: ['l'] });
    expect(view?.error?.extra).toEqual({ code: 'doctor_failed', rolledBack: true, backup: '/b', runFolder: null });
    expect(deps.removed).toEqual([RUN_FOLDER]);
  });

  it('a timeout leaves the run folder in place', async () => {
    const deps = fakeDeps({
      follow: async () => {
        throw new StackInstallError('timed_out', 'too long', { runFolder: RUN_FOLDER });
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    await startRun(h);
    expect(deps.removed).toEqual([]);
  });

  it('a stop during follow is journaled as stopped, not failed', async () => {
    let reached!: () => void;
    const at = new Promise<void>((resolve) => (reached = resolve));
    const deps = fakeDeps({
      follow: async (d) => {
        reached();
        await new Promise<void>((resolve) => d.signal?.addEventListener('abort', () => resolve(), { once: true }));
        throw new StackInstallError('cancelled', 'Stopped.', { runFolder: RUN_FOLDER });
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    await h.runs.ready;
    const run = await h.runs.start(STACK_INSTALL, input(), { dedupeKey: STACK_INSTALL_DEDUPE, subjects: ['x'] });
    await at;
    await h.progress.stop(run.id);
    await h.settle();
    expect(h.view(run.id)?.status).toBe('stopped');
    expect(deps.removed).toEqual([]);
  });

  it('once suspended, a dropped connection is never journaled', async () => {
    let suspended = false;
    const deps = fakeDeps({
      suspended: () => suspended,
      follow: async () => {
        suspended = true;
        throw new StackInstallError('connection_lost', 'the quit dropped it', { runFolder: RUN_FOLDER, startedAt: STARTED });
      },
      reconnect: async () => null,
    });
    const store = memoryStore();
    const h = host(store, deps, () => ({ connection: conn() }));
    await h.runs.ready;
    const run = await h.runs.start(STACK_INSTALL, input(), { dedupeKey: STACK_INSTALL_DEDUPE, subjects: ['x'] });
    await vi.waitFor(() => expect(suspended).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stored = await store.get(run.id);
    expect(stored?.run.status).toBe('running');
    expect(stored?.steps.find((s) => s.key === 'follow')?.status).toBe('started');
  });
});

describe('launch', () => {
  it('passes the stack folder, host label, release and leaveOutModels to the launch', async () => {
    const deps = fakeDeps();
    const launch = vi.spyOn(deps, 'launch');
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    await startRun(h, input({ leaveOutModels: true }));
    expect(launch.mock.calls[0]![0]).toMatchObject({
      stackRoot: '/srv/stack',
      hostLabel: HOST,
      release,
      leaveOutModels: true,
    });
  });

  it('a download error fails the download step with its message', async () => {
    const deps = fakeDeps({
      fetchRelease: async () => {
        throw new Error('Checksum of the release did not match.');
      },
    });
    const launch = vi.spyOn(deps, 'launch');
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    const view = h.view(runId);
    expect(launch).not.toHaveBeenCalled();
    expect(view?.error).toMatchObject({ step: 'download', message: 'Checksum of the release did not match.' });
    expect(view?.error?.extra).toMatchObject({ code: 'failed' });
    expect(deps.removed).toEqual([]);
  });

  it('a launch error fails the copy step with its code and message', async () => {
    const deps = fakeDeps({
      launch: async () => {
        throw new StackInstallError('not_started', `Couldn’t start the agent stack install on ${HOST}: no space`);
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h);
    const view = h.view(runId);
    expect(view?.error).toMatchObject({ step: 'copy', message: `Couldn’t start the agent stack install on ${HOST}: no space` });
    expect(view?.error?.extra).toMatchObject({ code: 'not_started' });
  });

  it('a Stop closes the connection and the run ends stopped', async () => {
    const c = conn();
    let reached!: () => void;
    const at = new Promise<void>((resolve) => (reached = resolve));
    const deps = fakeDeps({
      launch: async () => {
        reached();
        await vi.waitFor(() => expect(c.close).toHaveBeenCalled());
        throw new StackInstallError('not_started', 'connection closed');
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: c }));
    await h.runs.ready;
    const run = await h.runs.start(STACK_INSTALL, input(), { dedupeKey: STACK_INSTALL_DEDUPE, subjects: ['x'] });
    await at;
    await h.progress.stop(run.id);
    await h.settle();
    expect(c.close).toHaveBeenCalled();
    expect(h.view(run.id)?.status).toBe('stopped');
  });

  it('an adopted run never fetches or launches, and follows the adopted folder', async () => {
    const deps = fakeDeps();
    const fetch = vi.spyOn(deps, 'fetchRelease');
    const launch = vi.spyOn(deps, 'launch');
    const follow = vi.spyOn(deps, 'follow');
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    const runId = await startRun(h, input({ adopted: { runFolder: '/tmp/old', startedAt: 42, version: '0.3.20' } }));
    expect(fetch).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(follow.mock.calls[0]![0]).toMatchObject({ runFolder: '/tmp/old', startedAt: 42 });
    expect(h.view(runId)?.steps.find((s) => s.id === 'copy')?.extra).toEqual({ version: '0.3.20', runFolder: '/tmp/old', startedAt: 42 });
  });
});

describe('the ssh resource', () => {
  it('a failed answer ends the run with the reason as the code', async () => {
    const deps = fakeDeps();
    const h = host(memoryStore(), deps, () => ({ failed: { reason: 'auth_failed', message: 'Permission denied.' } }));
    const runId = await startRun(h);
    const view = h.view(runId);
    expect(view?.status).toBe('completed');
    expect(view?.error).toMatchObject({ message: 'Permission denied.' });
    expect(view?.error?.extra).toMatchObject({ code: 'auth_failed' });
    expect(deps.removed).toEqual([]);
  });

  it('waits while the resource is null', async () => {
    const h = host(memoryStore(), fakeDeps(), () => null);
    const runId = await startRun(h);
    expect(h.view(runId)?.status).toBe('waiting');
    expect(h.view(runId)?.waitingFor).toBe('ssh');
  });
});

describe('progress type', () => {
  const plan = (kind: 'install' | 'upgrade') => stackInstallProgress.plan(input({ kind }), new Map());

  it('plans download and copy in launch, the rest in follow', () => {
    expect(plan('install').map((p) => `${p.id}@${p.journal}`)).toEqual([
      'download@launch',
      'copy@launch',
      'check@follow',
      'verify@follow',
      'files@follow',
      'setup@follow',
      'start@follow',
      'doctor@follow',
    ]);
    expect(plan('upgrade').map((p) => p.id)).toEqual(['download', 'copy', 'check', 'verify', 'stop', 'backup', 'files', 'setup', 'upgrade', 'doctor']);
  });

  it('an unplanned step shows as the running step’s detail', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const at = new Promise<void>((resolve) => (reached = resolve));
    const deps = fakeDeps({
      follow: async (d) => {
        d.onStep?.({ step: 'check', status: 'running' });
        d.onStep?.({ step: 'pull-images', status: 'running' });
        reached();
        await hold;
        return doneResult;
      },
    });
    const h = host(memoryStore(), deps, () => ({ connection: conn() }));
    await h.runs.ready;
    const run = await h.runs.start(STACK_INSTALL, input(), { dedupeKey: STACK_INSTALL_DEDUPE, subjects: ['x'] });
    await at;
    await vi.waitFor(async () => {
      await h.progress.settled();
      expect(h.view(run.id)?.steps.find((s) => s.status === 'running')).toEqual({ id: 'check', status: 'running', detail: 'pull-images' });
    });
    release();
    await h.settle();
  });

  it('waitingFailure answers only for an answer wait', () => {
    expect(stackInstallProgress.waitingFailure?.(input({ kind: 'upgrade' }), 'ssh', null)).toBeNull();
    expect(stackInstallProgress.waitingFailure?.(input({ kind: 'upgrade' }), 'answer', 'launch')).toEqual({
      step: 'copy',
      message: `Couldn’t reach ${HOST} to see whether the upgrade started there.`,
      logTail: [],
    });
  });
});
