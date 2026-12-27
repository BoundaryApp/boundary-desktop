import type { RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn(), serializeError: (e: unknown) => ({ e }) }));
vi.mock('../../runs/runJournal', () => ({ getRunJournal: vi.fn() }));

import { createEngineCreateRuns, UNANSWERED_TEXT, type EngineCreateRuns } from '../engineCreateRuns';
import { ENGINE_CREATE } from '../engineCreateRunKind';
import type { CreatingService } from '../PodmanMachineService';

type Fake = CreatingService & {
  createMachine: ReturnType<typeof vi.fn>;
  isListed: ReturnType<typeof vi.fn>;
  removeMachine: ReturnType<typeof vi.fn>;
};

function fakeService(over: Partial<Record<keyof CreatingService, unknown>> = {}): Fake {
  return {
    createMachine: vi.fn(async () => ({ started: true })),
    isListed: vi.fn(async () => false),
    removeMachine: vi.fn(async () => undefined),
    createInput: () => ({ machineName: 'boundary', memoryMiB: 8192, diskGiB: 100, bundledImage: true }),
    ...over,
  } as unknown as Fake;
}

const report = vi.fn();

function host(store: RunStore, enable = true): EngineCreateRuns {
  const made = createEngineCreateRuns({ store: () => store, log: () => undefined });
  if (enable) made.enable();
  return made;
}

/** A first host whose creation never ends, so its run is left live in `store`. */
async function leaveLiveRun(store: RunStore): Promise<string> {
  const first = host(store);
  void first.create(fakeService({ createMachine: vi.fn(() => new Promise<never>(() => undefined)) }), report);
  let runId = '';
  await vi.waitFor(async () => {
    const [row] = await store.list({ live: true, kind: ENGINE_CREATE });
    expect(row).toBeDefined();
    runId = row!.id;
    expect((await store.get(runId))?.steps.length).toBeGreaterThan(0);
  });
  return runId;
}

describe('engine creation host', () => {
  it('creates directly, unjournaled, until enabled', async () => {
    const store = memoryStore();
    const runs = host(store, false);
    const service = fakeService();
    await runs.settle(service, report);
    expect(await runs.create(service, report)).toEqual({ started: true });
    expect(service.createMachine).toHaveBeenCalledWith(report);
    expect(await store.list({})).toEqual([]);
  });

  it('creates through a run and returns its result', async () => {
    const store = memoryStore();
    const service = fakeService({ createMachine: vi.fn(async () => ({ started: false })) });
    expect(await host(store).create(service, report)).toEqual({ started: false });
    const rows = await store.list({ kind: ENGINE_CREATE });
    expect(rows.map((r) => r.status)).toEqual(['completed']);
    expect(rows[0]?.scope).toBe('engine');
  });

  it('joins a creation already under way: one init for two resolves', async () => {
    let finish: () => void = () => undefined;
    const createMachine = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ started: true });
        })
    );
    const service = fakeService({ createMachine });
    const runs = host(memoryStore());
    const a = runs.create(service, report);
    const b = runs.create(service, report);
    await vi.waitFor(() => expect(createMachine).toHaveBeenCalled());
    finish();
    expect(await Promise.all([a, b])).toEqual([{ started: true }, { started: true }]);
    expect(createMachine).toHaveBeenCalledTimes(1);
  });

  it('starts a new run after an earlier one completed', async () => {
    const store = memoryStore();
    const runs = host(store);
    const service = fakeService();
    await runs.create(service, report);
    await runs.create(service, report);
    expect(service.createMachine).toHaveBeenCalledTimes(2);
    expect(await store.list({ kind: ENGINE_CREATE })).toHaveLength(2);
  });

  it('rejects with init’s error when the run fails', async () => {
    const service = fakeService({
      createMachine: vi.fn(async () => {
        throw new Error('podman machine init failed: no space');
      }),
    });
    await expect(host(memoryStore()).create(service, report)).rejects.toThrow('no space');
  });

  it('settle waits for a run the last launch left, which removes a listed machine and creates it again', async () => {
    const store = memoryStore();
    await leaveLiveRun(store);
    const service = fakeService({ isListed: vi.fn(async () => true) });
    await host(store).settle(service, report);
    expect(service.removeMachine).toHaveBeenCalledTimes(1);
    expect(service.createMachine).toHaveBeenCalledWith(report, expect.objectContaining({ restarted: true }));
    expect((await store.list({ live: true, kind: ENGINE_CREATE })).length).toBe(0);
  });

  it('settle rejects while the list can’t be read, and the next settle asks again', async () => {
    const store = memoryStore();
    await leaveLiveRun(store);
    const isListed = vi
      .fn()
      .mockRejectedValueOnce(new Error('list failed'))
      .mockResolvedValue(false);
    const service = fakeService({ isListed });
    const runs = host(store);
    await expect(runs.settle(service, report)).rejects.toThrow(UNANSWERED_TEXT);
    await runs.settle(service, report);
    expect(service.createMachine).toHaveBeenCalledTimes(1);
    expect((await store.list({ live: true, kind: ENGINE_CREATE })).length).toBe(0);
  });

  it('a quit aborts the running init, rejects the waiting resolve and leaves the run live', async () => {
    const store = memoryStore();
    let seen: AbortSignal | null = null;
    const service = fakeService({
      createMachine: vi.fn(
        (_report: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            seen = options.signal;
            options.signal.addEventListener('abort', () => reject(new Error('aborted')));
          })
      ),
    });
    const runs = host(store);
    const creating = runs.create(service, report);
    await vi.waitFor(() => expect(seen).not.toBeNull());
    runs.suspendForQuit();
    expect(seen!.aborted).toBe(true);
    // Quit's compose stop waits on the same resolve, so it must not hang.
    await expect(creating).rejects.toThrow('Boundary is quitting.');
    const [row] = await store.list({ kind: ENGINE_CREATE });
    expect(row?.status).toBe('running');
  });

  it('after quit, neither settle nor create starts anything', async () => {
    const service = fakeService();
    const runs = host(memoryStore());
    runs.suspendForQuit();
    await expect(runs.settle(service, report)).rejects.toThrow('Boundary is quitting.');
    await expect(runs.create(service, report)).rejects.toThrow('Boundary is quitting.');
    expect(service.createMachine).not.toHaveBeenCalled();
  });

  it('a quit while settling a resumed run rejects the settle', async () => {
    const store = memoryStore();
    await leaveLiveRun(store);
    const runs = host(store);
    const settling = runs.settle(fakeService({ createMachine: vi.fn(() => new Promise<never>(() => undefined)) }), report);
    await vi.waitFor(async () => expect((await store.list({ live: true, kind: ENGINE_CREATE }))[0]?.claim).toBeGreaterThan(1));
    runs.suspendForQuit();
    await expect(settling).rejects.toThrow('Boundary is quitting.');
  });
});
