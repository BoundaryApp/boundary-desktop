import { memoryStore } from 'durable-runs/memory';
import { crashMatrix, type EffectLedger } from 'durable-runs/testing';
import { describe, expect, it } from 'vitest';
import { type AddonInstallSnapshot, type AddonStepId, removalStepIds } from '../../../../shared/types/addons';
import {
  actualInstallDefinition,
  actualRemoveDefinition,
  twentyInstallDefinition,
  twentyRemoveDefinition,
  type ActualRunner,
  type TwentyRunner,
} from '../addonRunKinds';
import { REDACTED_KEYS } from '../addonRuns';
import { Cancelled, StepFailed } from '../addonRunState';
import { createTestAddonRuns, fakeActualRunner, fakeTwentyRunner, gate } from './addonRunsFake';
import { THIS_HOST } from '../../../thisHost';

const statuses = (s: AddonInstallSnapshot | null) => s?.steps.map((step) => `${step.id}:${step.status}`);

/** Twenty's steps, each recording its effect in the ledger under its idempotency key. */
function ledgerTwenty(ledger: EffectLedger): TwentyRunner {
  return {
    exclusive: (work) => work(),
    check: async () => undefined,
    enable: async () => {
      ledger.hit('enable', 'twenty');
      return { download: { bytes: { done: 1, total: 1 } } };
    },
    getEnded: () => undefined,
    planRemoval: async (input) => ({ steps: removalStepIds('twenty', input), images: { images: ['img'], error: null } }),
    removalStep: async (id) => {
      ledger.hit(id, 'twenty');
    },
    refresh: () => undefined,
  };
}

/** Actual's steps; the ledger's `connect` entries stand in for the add-on's store of connected budgets. */
function ledgerActual(ledger: EffectLedger): ActualRunner {
  return {
    exclusive: (work) => work(),
    check: async () => undefined,
    enable: async () => {
      ledger.hit('enable', 'actual');
    },
    connect: async (_input, _signal, _report) => {
      ledger.hit('connect', 'budget');
      return { connect: { detail: 'Agents see it as budget-budget' } };
    },
    connected: async () => (ledger.happened('connect') ? { happened: true, detail: 'Agents see it as budget-budget' } : { happened: false }),
    getEnded: () => undefined,
    planRemoval: async (input) => ({
      steps: removalStepIds('actual', { deleteImages: input.deleteImages, disconnect: true }),
      remote: true,
      images: { images: [], error: null },
    }),
    removalStep: async (id) => {
      ledger.hit(id, 'actual');
    },
    refresh: () => undefined,
  };
}

const stack = { stack: () => true };

/** Lets promise chains that don't wait on time run out, while a run is still blocked. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('crash matrix', () => {
  it('addon.twenty.install', async () => {
    const cases = await crashMatrix({
      definition: (ledger) => twentyInstallDefinition(() => ledgerTwenty(ledger)),
      input: { addon: 'twenty' as const },
      resources: stack,
    });
    expect(cases.length).toBeGreaterThan(0);
  });

  it('addon.twenty.remove', async () => {
    const cases = await crashMatrix({
      definition: (ledger) => twentyRemoveDefinition(() => ledgerTwenty(ledger)),
      input: { addon: 'twenty' as const, installed: true, deleteImages: true },
      resources: stack,
    });
    expect(cases.length).toBeGreaterThan(0);
  });

  it('addon.actual.install connects once, local and remote', async () => {
    for (const input of [
      { addon: 'actual' as const, access: 'read' as const },
      {
        addon: 'actual' as const,
        access: 'read' as const,
        remote: { server: 'https://budget.example.com', slug: 'home', syncId: 's1', access: 'read' as const, replace: false, secretRef: 'r1' },
      },
    ]) {
      const cases = await crashMatrix({
        definition: (ledger) => actualInstallDefinition(() => ledgerActual(ledger)),
        input,
        resources: stack,
        exactlyOnce: ['connect'],
        redactKeys: REDACTED_KEYS,
      });
      expect(cases.length).toBeGreaterThan(0);
    }
  });

  it('addon.actual.remove', async () => {
    const cases = await crashMatrix({
      definition: (ledger) => actualRemoveDefinition(() => ledgerActual(ledger)),
      input: { addon: 'actual' as const, deleteImages: true },
      resources: stack,
    });
    expect(cases.length).toBeGreaterThan(0);
  });
});

/** Starts Actual's Get, quits the host while `connect` runs, and returns a fresh host over the same store. */
async function cutOffInConnect(runner: ReturnType<typeof fakeActualRunner>, next: ReturnType<typeof fakeActualRunner>) {
  const store = memoryStore();
  const first = createTestAddonRuns(store);
  const held = gate();
  const blocked = { ...runner, connect: async (...args: Parameters<ActualRunner['connect']>) => {
    held.arrive();
    await held.wait;
    return runner.connect(...args);
  } };
  first.runs.register('actual', blocked);
  void first.runs.install('actual', { access: 'read' });
  await held.reached;
  first.runs.suspendForQuit();
  held.open();
  await flush();
  const host = createTestAddonRuns(store);
  host.runs.register('actual', next);
  host.runs.open();
  await host.runs.settled();
  return host;
}

describe("Actual's connect on resume", () => {
  it('happened: completes connect with its detail and doesn’t connect again', async () => {
    const runner = fakeActualRunner();
    const next = fakeActualRunner();
    next.rows.add('budget');
    const host = await cutOffInConnect(runner, next);
    expect(next.calls).not.toContain('connect');
    const s = host.runs.snapshot('actual');
    expect(s?.done).toBe(true);
    expect(s?.steps.find((step) => step.id === 'connect')?.detail).toBe('Agents see it as budget-budget');
  });

  it('didn’t happen: runs connect', async () => {
    const next = fakeActualRunner();
    const host = await cutOffInConnect(fakeActualRunner(), next);
    expect(next.calls.filter((c) => c === 'connect')).toHaveLength(1);
    expect(host.runs.snapshot('actual')?.done).toBe(true);
  });

  it('unknown: waits for an answer and shows the failure card, and Try again asks again', async () => {
    let answer: 'unknown' | 'yes' = 'unknown';
    const next = fakeActualRunner({
      connected: async () => (answer === 'unknown' ? { happened: 'unknown' } : { happened: true, detail: 'Agents see it as budget-budget' }),
    });
    const host = await cutOffInConnect(fakeActualRunner(), next);
    const waiting = host.runs.snapshot('actual');
    expect(waiting?.error).toEqual({
      step: 'connect',
      message: `Boundary closed while connecting ${THIS_HOST}’s budget and can’t tell whether it finished.`,
      logTail: [],
    });
    expect(statuses(waiting)).toContain('connect:error');
    expect(() => host.runs.cancel('actual')).toThrow('Nothing here can be cancelled now.');

    answer = 'yes';
    expect(await host.runs.retryAnswer('actual')).toBe(true);
    expect(next.calls).not.toContain('connect');
    expect(host.runs.snapshot('actual')?.done).toBe(true);
    expect(await host.runs.retryAnswer('actual')).toBe(false);
  });

  it('a reconcile that throws can’t tell', async () => {
    const next = fakeActualRunner({
      connected: async () => {
        throw new Error('store unreadable');
      },
    });
    const host = await cutOffInConnect(fakeActualRunner(), next);
    expect((await host.store.list({ live: true }))[0]?.waitingFor).toBe('answer');
    expect(next.calls).not.toContain('connect');
  });
});

describe('Twenty on the host', () => {
  it('restart waits once enable is done, Cancel is refused, and setRestart lays the restart over it', async () => {
    const host = createTestAddonRuns();
    const runner = fakeTwentyRunner();
    host.runs.register('twenty', runner);
    await host.runs.install('twenty', {});
    const s = host.runs.snapshot('twenty');
    expect(statuses(s)).toEqual(['check:done', 'download:done', 'start:done', 'answer:done', 'setup:done', 'restart:waiting']);
    expect(s?.done).toBe(false);
    expect(s?.steps.find((step) => step.id === 'download')?.bytes).toEqual({ done: 10, total: 10 });
    expect(() => host.runs.cancel('twenty')).toThrow('Nothing here can be cancelled now.');
    expect(runner.ended).toBe(1);

    host.runs.setRestart('twenty', { status: 'running' });
    expect(statuses(host.runs.snapshot('twenty'))?.at(-1)).toBe('restart:running');
    host.runs.setRestart('twenty', { status: 'error', message: 'no restart' });
    expect(host.runs.snapshot('twenty')?.error).toEqual({ step: 'restart', message: 'no restart', logTail: [] });
    host.runs.setRestart('twenty', { status: 'done' });
    expect(statuses(host.runs.snapshot('twenty'))?.at(-1)).toBe('restart:done');
    expect(host.runs.snapshot('twenty')?.done).toBe(true);
  });

  it('a removal’s kept images reach the snapshot, and skipped steps show done without running', async () => {
    const host = createTestAddonRuns();
    const runner = fakeTwentyRunner();
    host.runs.register('twenty', runner);
    const skip: AddonStepId[] = ['stop', 'remove-containers'];
    await host.runs.remove('twenty', { installed: true, deleteImages: true, skip });
    const s = host.runs.snapshot('twenty');
    expect(runner.calls).toEqual(['plan', 'delete-data', 'delete-keys', 'delete-images']);
    expect(s?.steps.find((step) => step.id === 'delete-images')).toMatchObject({ status: 'done', kept: ['img'], detail: 'Kept img.' });
    expect(statuses(s)?.at(-1)).toBe('restart:waiting');
  });

  it('a Cancel after enable returned, before its result is written, ends with the Get done', async () => {
    const store = memoryStore();
    const held = gate();
    const write = store.write.bind(store);
    store.write = async (runId, claim, change) => {
      if (change.step?.key === 'enable' && change.step.status === 'completed') {
        held.arrive();
        await held.wait;
      }
      return write(runId, claim, change);
    };
    const host = createTestAddonRuns(store);
    host.runs.register('twenty', fakeTwentyRunner());
    const done = host.runs.install('twenty', {});
    await held.reached;
    await flush();
    host.runs.cancel('twenty');
    held.open();
    await done;
    const s = host.runs.snapshot('twenty');
    expect(s?.cancelled).toBeUndefined();
    expect(s?.error).toBeUndefined();
    expect(statuses(s)).toEqual(['check:done', 'download:done', 'start:done', 'answer:done', 'setup:done', 'restart:waiting']);
  });

  it('a stop during enable ends cancelled on the reported step', async () => {
    const block = gate();
    const host = createTestAddonRuns();
    host.runs.register('twenty', fakeTwentyRunner({ enable: { block } }));
    const done = host.runs.install('twenty', {});
    await block.reached;
    await flush();
    host.runs.cancel('twenty');
    block.open();
    await done;
    const s = host.runs.snapshot('twenty');
    expect(s?.cancelled).toBe(true);
    expect(statuses(s)).toContain('download:cancelled');
  });

  it('a Cancel cut off by a quit while enable turns Twenty off again ends stopped on the next launch, without enabling again', async () => {
    const store = memoryStore();
    const first = createTestAddonRuns(store);
    const rollback = gate();
    first.runs.register('twenty', {
      ...fakeTwentyRunner(),
      // Waits for the stop, then turns Twenty off again, which the quit cuts off.
      enable: async (_input, signal, report) => {
        report({ step: 'download', bytes: { done: 5, total: 10 } });
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        rollback.arrive();
        await rollback.wait;
        throw new Cancelled();
      },
    });
    void first.runs.install('twenty', {});
    await flush();
    first.runs.cancel('twenty');
    await rollback.reached;
    first.runs.suspendForQuit();
    rollback.open();
    await flush();
    expect(await store.list({ live: true })).toMatchObject([{ status: 'running', stopRequestedAt: expect.any(Number) }]);

    const next = createTestAddonRuns(store);
    const runner = fakeTwentyRunner();
    next.runs.register('twenty', runner);
    next.runs.open();
    await flush();
    await next.runs.settled();
    expect(runner.calls).not.toContain('enable');
    expect(await store.list({})).toMatchObject([{ status: 'stopped' }]);
    const s = next.runs.snapshot('twenty');
    expect(s?.cancelled).toBeUndefined();
    expect(s?.done).toBe(false);
    expect(s?.error).toEqual({
      step: 'download',
      message: 'Boundary closed before the cancel finished, so this add-on may be partly set up.',
      logTail: [],
      retry: false,
    });
    expect(statuses(s)).toEqual(['check:done', 'download:error', 'start:pending', 'answer:pending', 'setup:pending', 'restart:pending']);
  });
});

describe('Actual on the host', () => {
  it('a removal can’t be cancelled', async () => {
    const block = gate();
    const host = createTestAddonRuns();
    const runner = fakeActualRunner();
    host.runs.register('actual', {
      ...runner,
      removalStep: async (id) => {
        if (id === 'stop') {
          block.arrive();
          await block.wait;
        }
      },
    });
    const done = host.runs.remove('actual', { deleteImages: false });
    await block.reached;
    await flush();
    expect(() => host.runs.cancel('actual')).toThrow('Nothing here can be cancelled now.');
    block.open();
    await done;
    expect(host.runs.snapshot('actual')?.done).toBe(true);
  });

  it('a failed remote Get can’t be tried again from the add-on screen; a failed local one can', async () => {
    const remote = { server: 'https://budget.example.com', slug: 'home', syncId: 's1', access: 'read' as const, replace: false, secretRef: 'r1' };
    const fail = { fail: new StepFailed('connect', 'Actual refused the sign-in.', []) };

    const remoteHost = createTestAddonRuns();
    remoteHost.runs.register('actual', fakeActualRunner({ connect: fail }));
    await remoteHost.runs.install('actual', { access: 'read', remote });
    expect(remoteHost.runs.snapshot('actual')?.error).toEqual({ step: 'connect', message: 'Actual refused the sign-in.', logTail: [], retry: false });

    const localHost = createTestAddonRuns();
    localHost.runs.register('actual', fakeActualRunner({ connect: fail }));
    await localHost.runs.install('actual', { access: 'read' });
    expect(localHost.runs.snapshot('actual')?.error).toEqual({ step: 'connect', message: 'Actual refused the sign-in.', logTail: [] });
  });

  it('a remote Get journals none of the sign-in keys', async () => {
    const host = createTestAddonRuns();
    host.runs.register('actual', fakeActualRunner());
    const remote = { server: 'https://budget.example.com', slug: 'home', syncId: 's1', access: 'read' as const, replace: false, secretRef: 'r1' };
    // A slip that passed a secret in the input is stripped before it is written.
    await host.runs.install('actual', { access: 'read', remote: { ...remote, password: 'hunter2' } as typeof remote });
    const [row] = await host.store.list({});
    const found = await host.store.get(row!.id);
    expect(JSON.stringify(found)).not.toContain('hunter2');
    expect(host.runs.snapshot('actual')?.done).toBe(true);
  });
});
