import { createLockTable, createRuns, type Runs, type RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { crashMatrix, type EffectLedger } from 'durable-runs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunProgressView } from '../../../../../shared/types/runs';
import { createRunProgress, type RunProgress } from '../../../runs/runProgress';
import {
  CODING_TASK_POLL_MS,
  PROJECT_CREATE,
  projectCreateDedupe,
  projectCreateDefinition,
  projectCreateProgress,
  type ProjectCreateRunDeps,
  type ProjectCreateRunInput,
} from '../projectCreateRunKind';

const input = (over: Partial<ProjectCreateRunInput> = {}): ProjectCreateRunInput => ({
  projectId: 'p1',
  hostPath: '/Users/me/work',
  coding: false,
  codingAgent: false,
  previousActiveId: null,
  ...over,
});

function fakeDeps(over: Partial<ProjectCreateRunDeps> = {}): ProjectCreateRunDeps & { reports: unknown[] } {
  const reports: unknown[] = [];
  return {
    reports,
    suspended: () => false,
    codingBusy: async () => false,
    queueBusy: () => false,
    sleep: async () => undefined,
    mount: async () => ({ success: true, slug: 'work' }),
    checkCoding: async () => null,
    open: async () => undefined,
    report: (_id, _scope, r) => {
      reports.push(r);
    },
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
  vi.useRealTimers();
});

function host(store: RunStore, deps: ProjectCreateRunDeps, stack: () => unknown): Host {
  let progress: RunProgress | null = null;
  const runs = createRuns({
    store,
    definitions: [
      projectCreateDefinition({
        ...deps,
        report: (id, scope, r) => {
          deps.report(id, scope, r);
          progress?.report(id, scope, r);
        },
      }),
    ],
    resources: { stack },
    onEvent: (event) => progress?.onEvent(event),
    locks: createLockTable().locksFor('main'),
    bus: null,
  });
  progress = createRunProgress({ runs, types: [projectCreateProgress] });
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

async function startRun(h: Host, runInput: ProjectCreateRunInput = input()): Promise<string> {
  await h.runs.ready;
  const run = await h.runs.start(PROJECT_CREATE, runInput, { dedupeKey: projectCreateDedupe(runInput.hostPath), subjects: [runInput.hostPath] });
  await h.settle();
  return run.id;
}

const statuses = (v: RunProgressView | null) => v?.steps.map((s) => `${s.id}:${s.status}`);

describe('crash matrix', () => {
  it('creates one row and one record whatever the crash', async () => {
    const cases = await crashMatrix({
      definition: (ledger: EffectLedger) =>
        projectCreateDefinition(
          fakeDeps({
            mount: async (i) => {
              // The record is an upsert by project id, so a repeated mount leaves one.
              if (!ledger.keys('record').includes(i.projectId)) ledger.hit('record', i.projectId);
              ledger.hit('mounted', i.hostPath);
              return { success: true, slug: 'work' };
            },
            open: async (id) => {
              // Like ensureFolderProjectRows: look for the row before creating one.
              if (!ledger.happened('projects.create')) ledger.hit('projects.create', id);
            },
          })
        ),
      input: input({ coding: true, codingAgent: true, whenCodingBusy: 'stop' }),
      resources: { stack: () => true },
      exactlyOnce: ['record', 'projects.create'],
    });
    expect(cases.length).toBeGreaterThan(0);
  });
});

describe('the stack', () => {
  it('waits for the stack before mounting', async () => {
    const deps = fakeDeps();
    const mount = vi.spyOn(deps, 'mount');
    const h = host(memoryStore(), deps, () => null);
    const runId = await startRun(h);
    expect(h.view(runId)?.status).toBe('waiting');
    expect(mount).not.toHaveBeenCalled();
  });
});

describe('a coding task', () => {
  it('waits for a busy task to finish, then mounts', async () => {
    vi.useFakeTimers();
    let busy = 2;
    const deps = fakeDeps({
      codingBusy: async () => busy-- > 0,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    const mount = vi.spyOn(deps, 'mount');
    const asked = vi.spyOn(deps, 'codingBusy');
    const h = host(memoryStore(), deps, () => true);
    await h.runs.ready;
    await h.runs.start(PROJECT_CREATE, input({ codingAgent: true, whenCodingBusy: 'wait' }), { dedupeKey: 'k', subjects: ['x'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(mount).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS);
    expect(mount).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS);
    await h.settle();
    expect(asked).toHaveBeenCalledTimes(3);
    expect(mount).toHaveBeenCalledTimes(1);
  });

  it('reports the queue line when the plan has no task step', async () => {
    vi.useFakeTimers();
    let busy = 1;
    const deps = fakeDeps({ codingBusy: async () => busy-- > 0, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
    const h = host(memoryStore(), deps, () => true);
    await h.runs.ready;
    const runId = (await h.runs.start(PROJECT_CREATE, input({ codingAgent: true }), { dedupeKey: 'k', subjects: ['x'] })).id;
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.reports).toContainEqual({ step: 'queue', detail: 'Waiting for the coding task to finish' });
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS);
    await h.settle();
    expect(h.view(runId)?.status).toBe('completed');
  });

  /** A first host whose mount never finishes (the app quit), then a second host on the same store. */
  async function resumeDuringMount(runInput: ProjectCreateRunInput, deps: ProjectCreateRunDeps) {
    const store = memoryStore();
    const firstMount = vi.fn(() => new Promise<never>(() => undefined));
    const first = host(store, fakeDeps({ mount: firstMount }), () => true);
    await first.runs.ready;
    const run = await first.runs.start(PROJECT_CREATE, runInput, { dedupeKey: projectCreateDedupe(runInput.hostPath), subjects: ['x'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(firstMount).toHaveBeenCalledTimes(1);
    const next = host(store, deps, () => true);
    return { next, runId: run.id };
  }

  it('a resume without a stop choice waits for a busy coding task and never stops it', async () => {
    vi.useFakeTimers();
    let busy = true;
    const deps = fakeDeps({ codingBusy: async () => busy, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
    const mount = vi.spyOn(deps, 'mount');
    const { next, runId } = await resumeDuringMount(input({ codingAgent: true }), deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(mount).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS * 2);
    expect(mount).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS);
    await next.settle();
    expect(mount).toHaveBeenCalledTimes(1);
    expect(next.view(runId)?.status).toBe('completed');
  });

  it('a resume with stop mounts without asking whether the task is busy', async () => {
    vi.useFakeTimers();
    const deps = fakeDeps({ codingBusy: async () => true });
    const asked = vi.spyOn(deps, 'codingBusy');
    const mount = vi.spyOn(deps, 'mount');
    const { next, runId } = await resumeDuringMount(input({ codingAgent: true, whenCodingBusy: 'stop' }), deps);
    await vi.advanceTimersByTimeAsync(0);
    await next.settle();
    expect(asked).not.toHaveBeenCalled();
    expect(mount).toHaveBeenCalledTimes(1);
    expect(next.view(runId)?.status).toBe('completed');
  });

  it('with stop, mounts without asking whether it is busy', async () => {
    const deps = fakeDeps();
    const asked = vi.spyOn(deps, 'codingBusy');
    const mount = vi.spyOn(deps, 'mount');
    const h = host(memoryStore(), deps, () => true);
    await startRun(h, input({ codingAgent: true, whenCodingBusy: 'stop' }));
    expect(asked).not.toHaveBeenCalled();
    expect(mount).toHaveBeenCalledTimes(1);
  });

  it('without a coding agent, never asks', async () => {
    const deps = fakeDeps();
    const asked = vi.spyOn(deps, 'codingBusy');
    const h = host(memoryStore(), deps, () => true);
    await startRun(h);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('failure', () => {
  it('a failed mount ends the run failed on the mount step; check and open never run', async () => {
    const deps = fakeDeps({ mount: async () => ({ success: false, error: 'compose failed' }) });
    const check = vi.spyOn(deps, 'checkCoding');
    const open = vi.spyOn(deps, 'open');
    const h = host(memoryStore(), deps, () => true);
    const runId = await startRun(h, input({ coding: true }));
    const view = h.view(runId);
    expect(view?.error?.step).toBe('mount');
    expect(view?.error?.message).toBe('compose failed');
    expect(statuses(view)).toContain('mount:error');
    expect(check).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('a mount failing in the health wait marks health failed and the restart done', async () => {
    const deps = fakeDeps({
      mount: async (_i, hooks) => {
        hooks.onTurn();
        hooks.onHealthWait();
        return { success: false, error: 'Hermes did not answer' };
      },
    });
    const h = host(memoryStore(), deps, () => true);
    const runId = await startRun(h);
    const view = h.view(runId);
    expect(view?.error?.step).toBe('health');
    expect(statuses(view)).toEqual(['queue:done', 'mount:done', 'health:error', 'open:pending']);
  });
});

describe('quit', () => {
  /** Starts a run whose step never settles, so `settle` would wait forever. */
  async function startUnsettled(h: Host, runInput: ProjectCreateRunInput = input()): Promise<string> {
    await h.runs.ready;
    const run = await h.runs.start(PROJECT_CREATE, runInput, { dedupeKey: projectCreateDedupe(runInput.hostPath), subjects: ['x'] });
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    return run.id;
  }

  it('a mount that fails once suspended never settles its step', async () => {
    let suspended = false;
    const deps = fakeDeps({
      suspended: () => suspended,
      mount: async () => {
        suspended = true;
        return { success: false, error: 'compose up failed' };
      },
    });
    const h = host(memoryStore(), deps, () => true);
    const runId = await startUnsettled(h);
    const found = await h.runs.get(runId);
    expect(found?.run.status).toBe('running');
    expect(found?.steps.find((step) => step.key === 'mount')?.status).toBe('started');
  });

  it('a check that ends once suspended never settles its step', async () => {
    let suspended = false;
    const deps = fakeDeps({
      suspended: () => suspended,
      checkCoding: async () => {
        suspended = true;
        return 'not visible';
      },
    });
    const open = vi.spyOn(deps, 'open');
    const h = host(memoryStore(), deps, () => true);
    const runId = await startUnsettled(h, input({ coding: true }));
    const found = await h.runs.get(runId);
    expect(found?.steps.find((step) => step.key === 'check')?.status).toBe('started');
    expect(open).not.toHaveBeenCalled();
  });

  it('a step reached once suspended does nothing', async () => {
    const deps = fakeDeps({ suspended: () => true, queueBusy: () => true });
    const mount = vi.spyOn(deps, 'mount');
    const h = host(memoryStore(), deps, () => true);
    const runId = await startUnsettled(h);
    expect(mount).not.toHaveBeenCalled();
    expect(deps.reports).toEqual([]);
    expect((await h.runs.get(runId))?.run.status).toBe('running');
  });

  it.each(['the coding check', 'the wait'])('a quit during %s for a coding task never mounts', async (during) => {
    let suspended = false;
    const quitAt = (at: string) => {
      if (at === during) suspended = true;
    };
    let busy = 1;
    const deps = fakeDeps({
      suspended: () => suspended,
      codingBusy: async () => {
        quitAt('the coding check');
        // Free at once in the first case, so only the quit keeps the mount back.
        return during === 'the wait' && busy-- > 0;
      },
      sleep: async () => quitAt('the wait'),
    });
    const mount = vi.spyOn(deps, 'mount');
    const h = host(memoryStore(), deps, () => true);
    const runId = await startUnsettled(h, input({ codingAgent: true, whenCodingBusy: 'wait' }));
    expect(suspended).toBe(true);
    expect(mount).not.toHaveBeenCalled();
    expect((await h.runs.get(runId))?.steps.find((step) => step.key === 'mount')?.status).toBe('started');
  });

  it.each(['mount', 'check'])('a %s that throws once suspended never settles its step', async (key) => {
    let suspended = false;
    const cutOff = async (): Promise<never> => {
      suspended = true;
      throw new Error('the stack stopped');
    };
    const deps = fakeDeps({ suspended: () => suspended, ...(key === 'mount' ? { mount: cutOff } : { checkCoding: cutOff }) });
    const h = host(memoryStore(), deps, () => true);
    const runId = await startUnsettled(h, input({ coding: true }));
    const found = await h.runs.get(runId);
    expect(found?.run.status).toBe('running');
    expect(found?.steps.find((step) => step.key === key)?.status).toBe('started');
  });

  it.each(['codingBusy', 'sleep'] as const)('%s throwing once suspended never settles the mount step', async (key) => {
    let suspended = false;
    const deps = fakeDeps({
      suspended: () => suspended,
      codingBusy: async () => true,
      [key]: async () => {
        suspended = true;
        throw new Error('the stack stopped');
      },
    });
    const h = host(memoryStore(), deps, () => true);
    const runId = await startUnsettled(h, input({ codingAgent: true, whenCodingBusy: 'wait' }));
    const found = await h.runs.get(runId);
    expect(found?.run.status).toBe('running');
    expect(found?.steps.find((step) => step.key === 'mount')?.status).toBe('started');
  });

  it('an open that ends once suspended is done again on the resume', async () => {
    let suspended = false;
    const store = memoryStore();
    const first = host(
      store,
      fakeDeps({
        suspended: () => suspended,
        open: async () => {
          suspended = true;
        },
      }),
      () => true
    );
    const runId = await startUnsettled(first);
    expect((await first.runs.get(runId))?.steps.find((step) => step.key === 'open')?.status).toBe('started');

    const deps = fakeDeps();
    const open = vi.spyOn(deps, 'open');
    const mount = vi.spyOn(deps, 'mount');
    const next = host(store, deps, () => true);
    await next.runs.ready;
    await next.settle();
    expect(open).toHaveBeenCalledTimes(1);
    expect(mount).not.toHaveBeenCalled();
    expect((await next.runs.get(runId))?.run.status).toBe('completed');
  });
});

describe('steps', () => {
  it('a plain create has no check step and no task step', async () => {
    const h = host(memoryStore(), fakeDeps(), () => true);
    const runId = await startRun(h);
    expect(statuses(h.view(runId))).toEqual(['queue:done', 'mount:done', 'health:done', 'open:done']);
    expect(h.view(runId)?.status).toBe('completed');
  });

  it('a coding create adds check, and a waiting choice adds task', async () => {
    const h = host(memoryStore(), fakeDeps(), () => true);
    const runId = await startRun(h, input({ coding: true, codingAgent: true, whenCodingBusy: 'wait' }));
    expect(statuses(h.view(runId))).toEqual(['task:done', 'queue:done', 'mount:done', 'health:done', 'check:done', 'open:done']);
  });

  it('the output carries a coding error from the check', async () => {
    const h = host(memoryStore(), fakeDeps({ checkCoding: async () => 'not visible' }), () => true);
    const runId = await startRun(h, input({ coding: true }));
    const run = await h.runs.get(runId);
    expect(run?.run.output).toEqual({ projectId: 'p1', codingError: 'not visible' });
  });

  it('the mount hooks report the mount and health steps', async () => {
    const deps = fakeDeps({
      mount: async (_i, hooks) => {
        hooks.onTurn();
        hooks.onHealthWait();
        return { success: true, slug: 'work' };
      },
    });
    const h = host(memoryStore(), deps, () => true);
    await startRun(h);
    expect(deps.reports).toEqual([{ step: 'mount' }, { step: 'health' }, { step: 'open' }]);
  });

  it('reports the queue only while another folder change holds it', async () => {
    const deps = fakeDeps({ queueBusy: () => true });
    const h = host(memoryStore(), deps, () => true);
    await startRun(h);
    expect(deps.reports[0]).toEqual({ step: 'queue' });
  });

  it('reports the queue after a coding-task wait', async () => {
    vi.useFakeTimers();
    let busy = 1;
    const deps = fakeDeps({ codingBusy: async () => busy-- > 0, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
    const h = host(memoryStore(), deps, () => true);
    await h.runs.ready;
    await h.runs.start(PROJECT_CREATE, input({ codingAgent: true, whenCodingBusy: 'wait' }), { dedupeKey: 'k', subjects: ['x'] });
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS);
    await h.settle();
    expect(deps.reports.slice(0, 2)).toEqual([{ step: 'task' }, { step: 'queue' }]);
  });
});
