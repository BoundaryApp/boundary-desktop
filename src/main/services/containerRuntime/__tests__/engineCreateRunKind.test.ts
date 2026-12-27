import { createLockTable, createRuns, type RunStore, type Runs } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { crashMatrix, type EffectLedger } from 'durable-runs/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  ENGINE_CREATE,
  ENGINE_CREATE_DEDUPE,
  engineCreateDefinition,
  type EngineCreateDeps,
  type EngineCreateInput,
} from '../engineCreateRunKind';

const input: EngineCreateInput = { machineName: 'boundary', memoryMiB: 8192, diskGiB: 100, bundledImage: true };

function fakeDeps(over: Partial<EngineCreateDeps> = {}): EngineCreateDeps {
  return {
    listed: async () => false,
    remove: async () => undefined,
    create: async () => ({ started: true }),
    suspended: () => false,
    log: () => undefined,
    ...over,
  };
}

function engine(store: RunStore, deps: EngineCreateDeps): Runs {
  return createRuns({
    store,
    definitions: [engineCreateDefinition(deps)],
    scope: () => 'engine',
    locks: createLockTable().locksFor('main'),
    bus: null,
  });
}

async function start(runs: Runs): Promise<string> {
  await runs.ready;
  const row = await runs.start(ENGINE_CREATE, input, { dedupeKey: ENGINE_CREATE_DEDUPE, subjects: [input.machineName] });
  return row.id;
}

/** A first engine whose `create` never settles, then a second engine over the same store that resumes it. */
async function resumeWith(deps: EngineCreateDeps) {
  const store = memoryStore();
  const first = engine(store, fakeDeps({ create: () => new Promise<never>(() => undefined) }));
  const runId = await start(first);
  await vi.waitFor(async () => expect((await store.get(runId))?.steps.length).toBeGreaterThan(0));
  const next = engine(store, deps);
  await next.ready;
  const ended = await next.wait(runId);
  return { next, runId, ended };
}

describe('crash matrix', () => {
  it('engine.create ends every cut-off as a clean run does, never initing over a machine', async () => {
    const cases = await crashMatrix({
      definition: (ledger: EffectLedger) => {
        const exists = () => ledger.count('init') > ledger.count('remove');
        return engineCreateDefinition(
          fakeDeps({
            listed: async () => exists(),
            remove: async () => {
              ledger.hit('remove', input.machineName);
            },
            // A real init over an existing machine reports "already exists" and doesn't start it.
            create: async () => {
              const existed = exists();
              ledger.hit('init', input.machineName);
              return { started: !existed };
            },
          })
        );
      },
      input,
    });
    expect(cases.length).toBeGreaterThan(0);
  });
});

describe('init reconcile', () => {
  it('runs the body again when the machine isn’t listed', async () => {
    const create = vi.fn(async () => ({ started: true }));
    const remove = vi.fn(async () => undefined);
    const { ended, next, runId } = await resumeWith(fakeDeps({ create, remove }));
    expect(ended.status).toBe('completed');
    expect(remove).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ restarted: false }));
    expect(await next.output(runId)).toEqual({ started: true });
  });

  it('removes a listed machine and creates it again, saying it restarted', async () => {
    const create = vi.fn(async () => ({ started: true }));
    const remove = vi.fn(async () => undefined);
    const { ended } = await resumeWith(fakeDeps({ listed: async () => true, create, remove }));
    expect(ended.status).toBe('completed');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ restarted: true }));
  });

  it('waits for an answer when the machine can’t be removed', async () => {
    const create = vi.fn(async () => ({ started: true }));
    const { ended } = await resumeWith(
      fakeDeps({
        listed: async () => true,
        remove: async () => {
          throw new Error('rm failed');
        },
        create,
      })
    );
    expect(ended.status).toBe('waiting');
    expect(ended.waitingFor).toBe('answer');
    expect(create).not.toHaveBeenCalled();
  });

  it('waits for an answer when the machine list can’t be read', async () => {
    const { ended } = await resumeWith(
      fakeDeps({
        listed: async () => {
          throw new Error('list failed');
        },
      })
    );
    expect(ended.status).toBe('waiting');
    expect(ended.waitingFor).toBe('answer');
  });
});

describe('init body', () => {
  it('fails the run with init’s error', async () => {
    const runs = engine(
      memoryStore(),
      fakeDeps({
        create: async () => {
          throw new Error('podman machine init failed: no space');
        },
      })
    );
    const runId = await start(runs);
    const ended = await runs.wait(runId);
    expect(ended.status).toBe('failed');
    expect(ended.error?.message).toContain('no space');
  });

  it('journals nothing once suspended for quit', async () => {
    let quit = false;
    let release: () => void = () => undefined;
    const store = memoryStore();
    const runs = engine(
      store,
      fakeDeps({
        suspended: () => quit,
        create: () =>
          new Promise((resolve) => {
            release = () => resolve({ started: true });
          }),
      })
    );
    const runId = await start(runs);
    await vi.waitFor(async () => expect((await store.get(runId))?.steps.length).toBeGreaterThan(0));
    quit = true;
    release();
    // No timer: flush the microtasks a journal write would need.
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
    const found = await store.get(runId);
    expect(found?.run.status).toBe('running');
    expect(found?.steps[0]?.status).toBe('started');
  });

  it('passes an abort signal that a stop aborts', async () => {
    let seen: AbortSignal | null = null;
    const runs = engine(
      memoryStore(),
      fakeDeps({
        create: ({ signal }) =>
          new Promise((_resolve, reject) => {
            seen = signal;
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      })
    );
    const runId = await start(runs);
    await vi.waitFor(() => expect(seen).not.toBeNull());
    await runs.stop(runId);
    expect(seen!.aborted).toBe(true);
  });
});
