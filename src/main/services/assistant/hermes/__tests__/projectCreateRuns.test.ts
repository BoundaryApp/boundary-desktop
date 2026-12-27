import type { Encoded, RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcOutcome } from '../../../../../shared/ipc/result';
import type { ProjectCreateProgressEvent } from '../../../../../shared/types/projectCreate';
import { createProjectCreateRuns, GAVE_UP, type ProjectCreateRuns } from '../projectCreateRuns';
import { PROJECT_CREATE, projectCreateDedupe, type ProjectCreateRunDeps, type ProjectCreateRunInput } from '../projectCreateRunKind';
import { enqueueFolderRemount, holdFolderRemounts, resetFolderRemountQueueForTests } from '../projectMountState';

const HERE = 'projects:local:/stack';
const THERE = 'projects:ssh:box';

const input = (over: Partial<ProjectCreateRunInput> = {}): ProjectCreateRunInput => ({
  projectId: 'p1',
  hostPath: '/Users/me/work',
  coding: false,
  codingAgent: false,
  previousActiveId: 'before',
  requestId: 'req-1',
  ...over,
});

const never = <T,>() => new Promise<T>(() => undefined);
const mounted = async (): Promise<IpcOutcome<{ slug: string }>> => ({ success: true, slug: 'work' });

function fakeDeps(over: Partial<Omit<ProjectCreateRunDeps, 'report' | 'suspended'>> = {}): Omit<ProjectCreateRunDeps, 'report' | 'suspended'> {
  return {
    codingBusy: async () => false,
    queueBusy: () => false,
    sleep: async () => undefined,
    mount: mounted,
    checkCoding: async () => null,
    open: async () => undefined,
    ...over,
  };
}

interface Setup {
  host: ProjectCreateRuns;
  store: RunStore;
  state: { ready: boolean; scope: string };
  /** Tells the host the stack changed, as the lifecycle would. */
  change(): void;
  dropped: Array<[string, string | null]>;
  events: ProjectCreateProgressEvent[];
  enqueue: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}
const made: ProjectCreateRuns[] = [];

function setup(
  o: { store?: RunStore; ready?: boolean; scope?: string; deps?: Partial<Omit<ProjectCreateRunDeps, 'report' | 'suspended'>>; refuseDrop?: string } = {}
): Setup {
  const store = o.store ?? memoryStore();
  const state = { ready: o.ready ?? true, scope: o.scope ?? HERE };
  const listeners = new Set<() => void>();
  const dropped: Array<[string, string | null]> = [];
  const events: ProjectCreateProgressEvent[] = [];
  const enqueue = vi.fn(enqueueFolderRemount);
  const log = vi.fn();
  const host = createProjectCreateRuns({
    store,
    deps: fakeDeps(o.deps),
    scope: () => state.scope,
    stackReady: () => state.ready,
    onStackChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dropRecord: (projectId, previousActiveId) => {
      if (projectId === o.refuseDrop) throw new Error('store write failed');
      dropped.push([projectId, previousActiveId]);
    },
    enqueueRemount: enqueue,
    emit: (event) => events.push(event),
    log,
  });
  made.push(host);
  return { host, store, state, change: () => listeners.forEach((l) => l()), dropped, events, enqueue, log };
}

/** Lets promise chains and zero-delay timers run out. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0);
}

/**
 * A live create a quit left in `store`, as an earlier process wrote it: `mount` started, or
 * completed when `mounted` is set, and nothing executing it now.
 */
async function leftLive(
  store: RunStore,
  o: { scope?: string; status?: 'running' | 'waiting'; mounted?: boolean; input?: ProjectCreateRunInput } = {}
): Promise<string> {
  const id = `run-${(nextRun += 1)}`;
  const runInput = o.input ?? input();
  const at = Date.now();
  await store.open();
  await store.create({
    format: 1,
    id,
    kind: PROJECT_CREATE,
    version: 1,
    status: o.status ?? 'running',
    claim: 0,
    scope: o.scope ?? HERE,
    subjects: [runInput.projectId],
    dedupeKey: projectCreateDedupe(runInput.hostPath),
    input: { ...runInput } as unknown as Encoded,
    ...(o.status === 'waiting' ? { waitingFor: 'stack' } : {}),
    createdAt: at,
    updatedAt: at,
  });
  if (o.status !== 'waiting') {
    const step = o.mounted
      ? { key: 'mount', status: 'completed' as const, attempt: 1, result: { slug: 'work' }, checkpoints: [] as Encoded[], startedAt: at, finishedAt: at }
      : { key: 'mount', status: 'started' as const, attempt: 1, checkpoints: [] as Encoded[], startedAt: at };
    await store.write(id, 0, { step });
  }
  return id;
}
let nextRun = 0;

const last = (events: ProjectCreateProgressEvent[]) => events.at(-1);

beforeEach(() => {
  vi.useFakeTimers();
  resetFolderRemountQueueForTests();
});
afterEach(() => {
  for (const host of made.splice(0)) host.suspendForQuit();
  vi.useRealTimers();
});

describe('the launch drop', () => {
  it('queues its remount turn inside open, ahead of the stack start’s hold', async () => {
    const store = memoryStore();
    await leftLive(store);
    const s = setup({ store, ready: false });

    s.host.open();
    // Before anything awaits: the stack start opens after the run hosts and holds the queue next.
    expect(s.enqueue).toHaveBeenCalledTimes(1);
    let droppedAtHold: number | null = null;
    const held = holdFolderRemounts().then((release) => {
      droppedAtHold = s.dropped.length;
      release();
    });
    await flush();
    await held;

    expect(droppedAtHold).toBe(1);
    expect(s.dropped).toEqual([['p1', 'before']]);
    expect(s.log).toHaveBeenCalledWith('create record held back', expect.objectContaining({ status: 'running' }));
  });

  it('drops only creates whose mount hadn’t finished, in any scope, with the active project before them', async () => {
    const store = memoryStore();
    await leftLive(store, { input: input({ projectId: 'cut-mount', hostPath: '/a', previousActiveId: 'x' }) });
    await leftLive(store, { mounted: true, input: input({ projectId: 'cut-open', hostPath: '/b' }) });
    await leftLive(store, { scope: THERE, input: input({ projectId: 'elsewhere', hostPath: '/c', previousActiveId: null }) });
    await leftLive(store, { scope: THERE, mounted: true, input: input({ projectId: 'elsewhere-open', hostPath: '/d' }) });
    const s = setup({ store, ready: false });

    s.host.open();
    await flush();

    const ids = s.dropped.map(([id]) => id);
    expect(ids).toContain('cut-mount');
    expect(ids).toContain('elsewhere');
    expect(ids).not.toContain('cut-open');
    expect(ids).not.toContain('elsewhere-open');
    expect(s.dropped).toContainEqual(['cut-mount', 'x']);
    expect(s.dropped).toContainEqual(['elsewhere', null]);
  });
});

describe('the launch drop, one record failing', () => {
  it('still drops the other creates’ records', async () => {
    const store = memoryStore();
    await leftLive(store, { input: input({ projectId: 'bad', hostPath: '/a' }) });
    await leftLive(store, { input: input({ projectId: 'good', hostPath: '/b' }) });
    const s = setup({ store, ready: false, refuseDrop: 'bad' });

    s.host.open();
    await flush();

    expect(s.dropped).toEqual([['good', 'before']]);
    expect(s.log).toHaveBeenCalledWith('run host error', expect.objectContaining({ what: 'hold back', error: 'store write failed' }));
  });
});

describe('waiting for the stack', () => {
  it('waits, says so, resumes on the stack and ends with the project', async () => {
    const mount = vi.fn(mounted);
    const s = setup({ ready: false, deps: { mount } });

    const created = s.host.create(input());
    await flush();
    expect(mount).not.toHaveBeenCalled();
    expect(last(s.events)).toMatchObject({ runId: 'req-1', waiting: 'stack' });
    expect(last(s.events)?.steps.find((step) => step.id === 'queue')?.status).toBe('waiting');

    s.state.ready = true;
    s.change();
    await expect(created).resolves.toEqual({ success: true, projectId: 'p1' });
    await flush();

    expect(mount).toHaveBeenCalledTimes(1);
    const ended = last(s.events)!;
    expect(ended.waiting).toBeUndefined();
    expect(ended.ended).toEqual({ success: true, projectId: 'p1' });
    expect(ended.steps.every((step) => step.status === 'done')).toBe(true);
  });

  it('ends with the mount’s message when the mount fails', async () => {
    const s = setup({ deps: { mount: async () => ({ success: false, error: 'Docker refused the folder.' }) } });
    await expect(s.host.create(input())).resolves.toEqual({ success: false, error: 'Docker refused the folder.' });
    await flush();
    expect(last(s.events)?.ended).toEqual({ success: false, error: 'Docker refused the folder.' });
    expect(last(s.events)?.steps.find((step) => step.id === 'mount')?.status).toBe('error');
  });
});

describe('the queue step', () => {
  const queueOf = (event: ProjectCreateProgressEvent | undefined) => event?.steps.find((step) => step.id === 'queue')?.status;

  it('never shows when the remount queue is idle', async () => {
    const s = setup();
    await s.host.create(input());
    await flush();
    expect(s.events.length).toBeGreaterThan(0);
    expect(s.events.every((event) => event.steps.every((step) => step.id !== 'queue'))).toBe(true);
    // The bridge runs a started `mount` on `queue`; without it, the sheet shows `mount` running.
    expect(s.events.some((event) => event.steps.some((step) => step.id === 'mount' && step.status === 'running'))).toBe(true);
  });

  it('shows waiting while another folder change holds the queue, then done', async () => {
    let turn!: () => void;
    const s = setup({
      deps: {
        queueBusy: () => true,
        mount: (_i, hooks) =>
          new Promise((resolve) => {
            turn = () => {
              hooks.onTurn();
              resolve({ success: true, slug: 'work' });
            };
          }),
      },
    });
    const created = s.host.create(input());
    await flush();
    expect(queueOf(last(s.events))).toBe('waiting');
    turn();
    await created;
    await flush();
    expect(queueOf(last(s.events))).toBe('done');
  });
});

describe('Give up', () => {
  it('ends a waiting create, drops its record and says so', async () => {
    const s = setup({ ready: false });
    const created = s.host.create(input());
    await flush();

    await expect(s.host.giveUp('req-1')).resolves.toBe(true);
    await expect(created).resolves.toEqual({ success: false, error: GAVE_UP, gaveUp: true });
    await flush();
    expect(s.dropped).toEqual([['p1', 'before']]);
    expect(last(s.events)?.ended).toEqual({ success: false, error: GAVE_UP, gaveUp: true });
  });

  it('refuses a create that is running', async () => {
    const s = setup({ deps: { mount: never } });
    void s.host.create(input());
    await flush();

    await expect(s.host.giveUp('req-1')).resolves.toBe(false);
    expect(s.dropped).toEqual([]);
    await expect(s.host.giveUpRun('nope')).rejects.toThrow('can’t be given up');
  });
});

describe('other stack locations', () => {
  it('gives up another location’s creates at open, with their records', async () => {
    const store = memoryStore();
    const waiting = await leftLive(store, { scope: THERE, status: 'waiting', input: input({ projectId: 'w', hostPath: '/w' }) });
    const cut = await leftLive(store, { scope: THERE, input: input({ projectId: 'c', hostPath: '/c' }) });
    const s = setup({ store, ready: false });

    s.host.open();
    await flush();

    expect((await store.get(waiting))?.run.status).toBe('interrupted');
    expect((await store.get(cut))?.run.status).toBe('stopped');
    expect(s.dropped).toContainEqual(['w', 'before']);
    expect(s.dropped).toContainEqual(['c', 'before']);
    expect(s.log).toHaveBeenCalledWith('run given up', expect.objectContaining({ runId: waiting, by: 'other location' }));
  });

  it('gives up the old location’s waiting create on a switch', async () => {
    const s = setup({ ready: false });
    const created = s.host.create(input());
    await flush();

    s.state.scope = THERE;
    s.change();
    await flush();

    await expect(created).resolves.toEqual({ success: false, error: GAVE_UP, gaveUp: true });
    expect(s.dropped).toEqual([['p1', 'before']]);
  });
});

describe('an unreadable stack location', () => {
  it('gives up no create at open or on a stack change', async () => {
    const store = memoryStore();
    const there = await leftLive(store, { scope: THERE, status: 'waiting', input: input({ projectId: 'w', hostPath: '/w' }) });
    const s = setup({ store, ready: false, scope: 'projects:none' });

    s.host.open();
    await flush();
    s.state.scope = 'projects:none';
    s.change();
    await flush();

    expect((await store.get(there))?.run.status).toBe('waiting');
    expect(s.log).not.toHaveBeenCalledWith('run given up', expect.anything());
  });
});

describe('the same folder twice', () => {
  it('joins the live create, and both callers get its outcome', async () => {
    let finish!: (outcome: IpcOutcome<{ slug: string }>) => void;
    const mount = vi.fn(() => new Promise<IpcOutcome<{ slug: string }>>((resolve) => (finish = resolve)));
    const s = setup({ deps: { mount } });

    const first = s.host.create(input());
    await flush();
    const second = s.host.create(input({ projectId: 'p2', requestId: 'req-2' }));
    await flush();
    finish({ success: true, slug: 'work' });

    const outcomes = await Promise.all([first, second]);
    expect(outcomes).toEqual([
      { success: true, projectId: 'p1' },
      { success: true, projectId: 'p1' },
    ]);
    expect(mount).toHaveBeenCalledTimes(1);
    expect((await s.store.list({ kind: PROJECT_CREATE })).length).toBe(1);
  });
});

describe('running', () => {
  it('names the live create, and forgets it once its caller has the outcome', async () => {
    const s = setup({ ready: false });
    expect(s.host.running()).toBeNull();
    const created = s.host.create(input({ coding: true }));
    await flush();

    expect(s.host.running()).toMatchObject({ runId: 'req-1', name: 'work', coding: true, event: { waiting: 'stack' } });
    // A live create can't be dismissed.
    s.host.dismiss('req-1');
    expect(s.host.running()).not.toBeNull();

    s.state.ready = true;
    s.change();
    await expect(created).resolves.toEqual({ success: true, projectId: 'p1' });
    await flush();
    // The sheet that sent it has the outcome, so a remounted chat screen doesn't reopen it.
    expect(s.host.running()).toBeNull();
    const sent = s.events.length;
    s.change();
    await flush();
    expect(s.events).toHaveLength(sent);
  });

  it('lists a resumed create once it ends, until dismissed, and the latest of several', async () => {
    const store = memoryStore();
    const older = await leftLive(store, { status: 'waiting', input: input({ projectId: 'old', hostPath: '/old', requestId: 'req-old' }) });
    vi.advanceTimersByTime(10);
    const newer = await leftLive(store, { status: 'waiting', input: input({ projectId: 'new', hostPath: '/new', requestId: 'req-new' }) });
    const s = setup({ store, ready: false });
    s.host.open();
    await flush();
    expect([older, newer]).toHaveLength(2);

    await expect(s.host.giveUp('req-old')).resolves.toBe(true);
    await expect(s.host.giveUp('req-new')).resolves.toBe(true);
    await flush();
    expect(s.host.running()).toMatchObject({ runId: 'req-new', event: { ended: { success: false, error: GAVE_UP, gaveUp: true } } });
    s.host.dismiss('req-new');
    expect(s.host.running()?.runId).toBe('req-old');
    s.host.dismiss('req-old');
    expect(s.host.running()).toBeNull();
  });

  it('uses the given name', async () => {
    const s = setup({ ready: false });
    void s.host.create(input({ name: 'Work' }));
    await flush();
    expect(s.host.running()).toMatchObject({ name: 'Work', hostPath: '/Users/me/work' });
  });

  it('skips a live create with no progress key (the shared folder sheet)', async () => {
    const s = setup({ ready: false });
    void s.host.create(input({ requestId: undefined }));
    await flush();

    expect(await s.store.list({ live: true })).toHaveLength(1);
    expect(s.host.running()).toBeNull();
  });
});

describe('quit', () => {
  it('nudges and sweeps nothing after suspendForQuit', async () => {
    const mount = vi.fn(mounted);
    const s = setup({ ready: false, deps: { mount } });
    void s.host.create(input());
    await flush();

    s.host.suspendForQuit();
    s.state.ready = true;
    s.state.scope = THERE;
    s.change();
    await flush();

    expect(mount).not.toHaveBeenCalled();
    const [row] = await s.store.list({ live: true });
    expect(row?.status).toBe('waiting');
    expect(s.dropped).toEqual([]);
  });

  it('keeps a create live when its mount fails after suspendForQuit', async () => {
    let finish!: (outcome: IpcOutcome<{ slug: string }>) => void;
    const suspendedAtEnd: boolean[] = [];
    const s = setup({
      deps: {
        mount: (_i, hooks) =>
          new Promise((resolve) => {
            finish = (outcome) => {
              suspendedAtEnd.push(hooks.suspended());
              resolve(outcome);
            };
          }),
      },
    });
    let settled = false;
    void s.host.create(input()).then(() => (settled = true));
    await flush();

    s.host.suspendForQuit();
    // The quit's stack stop breaks the restart.
    finish({ success: false, error: 'compose up failed' });
    await flush();

    expect(suspendedAtEnd).toEqual([true]);
    expect(settled).toBe(false);
    const [row] = await s.store.list({ live: true });
    expect(row?.status).toBe('running');
    expect((await s.store.get(row!.id))?.steps.find((step) => step.key === 'mount')?.status).toBe('started');
    expect(s.events.some((event) => event.ended)).toBe(false);
  });

  it('refuses a create after suspendForQuit', async () => {
    const mount = vi.fn(mounted);
    const s = setup({ deps: { mount } });
    s.host.suspendForQuit();
    await expect(s.host.create(input())).resolves.toEqual({ success: false, error: 'Boundary is quitting.' });
    expect(mount).not.toHaveBeenCalled();
    expect(await s.store.list({ kind: PROJECT_CREATE })).toEqual([]);
  });
});

describe('the run list', () => {
  it('can’t stop or retry a create', async () => {
    const s = setup();
    expect(() => s.host.stopRun('x')).toThrow("A project create can't be stopped.");
    await expect(s.host.retryRun('x')).rejects.toThrow('Create the project again.');
  });
});
