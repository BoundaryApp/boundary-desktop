import { createRuns, type Encoded, type RunRow, type RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { crashMatrix } from 'durable-runs/testing';
import { describe, expect, it } from 'vitest';
import { type AddonId, type AddonInstallSnapshot, cancelledSnapshot } from '../../../../shared/types/addons';
import { StepFailed } from '../addonRunState';
import { addonInstallDefinition, addonRemoveDefinition, type AddonRemovalPlan, type AddonRunner, type AddonRuns } from '../addonRuns';
import { createTestAddonRuns, fakeActualRunner, fakeRunner, fakeTwentyRunner, gate } from './addonRunsFake';

const statuses = (s: AddonInstallSnapshot | null) => s?.steps.map((step) => `${step.id}:${step.status}`);

async function onlyRun(store: RunStore): Promise<{ run: RunRow; steps: Map<string, string> }> {
  const rows = await store.list({ subject: 'bitwarden' });
  expect(rows).toHaveLength(1);
  const found = (await store.get(rows[0]!.id))!;
  return { run: found.run, steps: new Map(found.steps.map((step) => [step.key, step.status])) };
}

/** Lets promise chains that don't wait on time run out. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function watch(runs: AddonRuns, id: AddonId): AddonInstallSnapshot[] {
  const seen: AddonInstallSnapshot[] = [];
  runs.onChange(id, (s) => seen.push(s));
  return seen;
}

describe('Get', () => {
  it('runs check then start, and the snapshot ends done', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    expect(runner.calls).toEqual(['fit', 'start']);
    expect(statuses(host.runs.snapshot('bitwarden'))).toEqual(['check:done', 'start:done', 'setup:done']);
    expect(host.runs.snapshot('bitwarden')?.done).toBe(true);
    expect((await onlyRun(host.store)).run.status).toBe('completed');
    expect(runner.refreshes).toBe(1);
  });

  it('a failed start keeps its step and log tail', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('bitwarden', { start: { fail: new StepFailed('start', 'boom', ['l1']) } });
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    expect(host.runs.snapshot('bitwarden')?.error).toEqual({ step: 'start', message: 'boom', logTail: ['l1'] });
    const { run } = await onlyRun(host.store);
    expect(run.status).toBe('completed');
    expect(run.output).toEqual({ result: 'failed' });
  });

  it('a step that throws a plain error fails the running step', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('bitwarden', { start: 'throw' });
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    expect(host.runs.snapshot('bitwarden')?.error).toEqual({ step: 'start', message: 'start threw', logTail: [] });
  });

  it('cancel stops the run and the snapshot ends cancelled', async () => {
    const host = createTestAddonRuns();
    const block = gate();
    const runner = fakeRunner('bitwarden', { start: { block } });
    host.runs.register('bitwarden', runner);
    const install = host.runs.install('bitwarden');
    await block.reached;
    // The engine's views and the bridge's read of the check step's result follow the journal.
    await flush();
    await host.runs.progress()!.settled();
    const before = host.runs.snapshot('bitwarden')!;
    host.runs.cancel('bitwarden');
    block.open();
    await install;
    expect((await onlyRun(host.store)).run.status).toBe('stopped');
    expect(host.runs.snapshot('bitwarden')).toEqual(cancelledSnapshot(before));
  });

  it('cancel gives up a run waiting for the stack', async () => {
    const host = createTestAddonRuns(memoryStore(), { ready: false });
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    host.runs.cancel('bitwarden');
    await host.runs.settled();
    expect((await onlyRun(host.store)).run.status).toBe('interrupted');
    expect(host.runs.snapshot('bitwarden')?.cancelled).toBe(true);
    host.setStackReady(true);
    await host.runs.settled();
    expect(runner.calls).toEqual([]);
  });

  it('a journal that stops taking writes ends the run instead of leaving it hanging', async () => {
    const inner = memoryStore();
    let writes = 0;
    const store: RunStore = {
      ...inner,
      write: async (...args) => {
        // From the first step's `started` write, which the engine retries once (50 ms).
        writes += 1;
        if (writes >= 2) throw new Error('disk full');
        return inner.write(...args);
      },
    };
    const host = createTestAddonRuns(store);
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    expect(host.runs.snapshot('bitwarden')?.error?.message).toBe('The add-on run stopped unexpectedly.');
  });

  it('cancel is refused while nothing runs', () => {
    const host = createTestAddonRuns();
    host.runs.register('bitwarden', fakeRunner('bitwarden'));
    expect(() => host.runs.cancel('bitwarden')).toThrow('Nothing here can be cancelled now.');
  });
});

describe('Make room', () => {
  it('asks the check to make room, and lets go of the memory it held when the Get ends', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('lightrag', { start: 'throw' });
    host.runs.register('lightrag', runner);
    await host.runs.install('lightrag', { makeRoom: true });
    expect(runner.asked).toEqual([{ makeRoom: true }]);
    expect(runner.ended).toBe(1);
  });

  it('checks nothing and holds nothing while another add-on run has the lock', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('lightrag', { exclusive: new Error('An add-on install is already running.') });
    host.runs.register('lightrag', runner);
    await expect(host.runs.install('lightrag', { makeRoom: true })).rejects.toThrow('An add-on install is already running.');
    expect(runner.asked).toEqual([]);
    expect(runner.ended).toBe(0);
  });

  it('keeps the memory through a quit during the restart, and makes room again on the next launch', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store);
    const block = gate();
    const first = fakeRunner('lightrag', { fit: { block, then: { fail: new StepFailed('check', 'the stack stopped', []) } } });
    a.runs.register('lightrag', first);
    void a.runs.install('lightrag', { makeRoom: true });
    await block.reached;
    a.runs.suspendForQuit();
    block.open();
    await flush();
    expect(first.ended).toBe(0);

    const b = createTestAddonRuns(store);
    const second = fakeRunner('lightrag');
    b.runs.register('lightrag', second);
    b.runs.open();
    await b.runs.settled();
    expect(second.asked).toEqual([{ makeRoom: true }]);
    expect(second.calls).toEqual(['fit', 'start']);
    expect(second.ended).toBe(1);
  });
});

describe('resuming', () => {
  it('resumes at the unfinished step on a new host', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store);
    const block = gate();
    const first = fakeRunner('bitwarden', { start: { block } });
    a.runs.register('bitwarden', first);
    void a.runs.install('bitwarden');
    await block.reached;

    // Host A is gone as a quit or crash leaves it: never settled.
    const b = createTestAddonRuns(store);
    const second = fakeRunner('bitwarden');
    b.runs.register('bitwarden', second);
    b.runs.open();
    await b.runs.settled();
    expect(second.calls).toEqual(['start']);
    expect(statuses(b.runs.snapshot('bitwarden'))).toEqual(['check:done', 'start:done', 'setup:done']);
    expect(b.runs.snapshot('bitwarden')?.done).toBe(true);
    expect((await onlyRun(store)).run.status).toBe('completed');
  });

  it('suspendForQuit leaves the run to resume', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store);
    const block = gate();
    const first = fakeRunner('bitwarden', {
      start: { block, then: { fail: new StepFailed('start', 'the stack stopped', []) } },
    });
    const seenOnA = watch(a.runs, 'bitwarden');
    a.runs.register('bitwarden', first);
    void a.runs.install('bitwarden');
    await block.reached;
    a.runs.suspendForQuit();
    block.open();
    await flush();

    const left = await onlyRun(store);
    expect(left.run.status).toBe('running');
    expect(left.steps.get('start')).toBe('started');

    const b = createTestAddonRuns(store);
    const second = fakeRunner('bitwarden');
    b.runs.register('bitwarden', second);
    b.runs.open();
    await b.runs.settled();
    expect((await onlyRun(store)).run.status).toBe('completed');
    expect(b.runs.snapshot('bitwarden')?.done).toBe(true);
    expect(seenOnA.some((s) => s.error)).toBe(false);
  });

  it('waits for the stack, then continues on ready', async () => {
    const host = createTestAddonRuns(memoryStore(), { ready: false });
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    const { run } = await onlyRun(host.store);
    expect(run.status).toBe('waiting');
    expect(run.waitingFor).toBe('stack');
    expect(host.runs.snapshot('bitwarden')?.steps[0]).toEqual({
      id: 'check',
      status: 'running',
      detail: 'Waiting for the agent stack to start',
    });
    expect(runner.calls).toEqual([]);

    host.setStackReady(true);
    await host.runs.settled();
    expect(runner.calls).toEqual(['fit', 'start']);
    expect((await onlyRun(host.store)).run.status).toBe('completed');
    expect(host.runs.snapshot('bitwarden')?.done).toBe(true);
  });

  it('leaves a run from another scope alone', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store, { scope: () => 'a' });
    const block = gate();
    a.runs.register('bitwarden', fakeRunner('bitwarden', { start: { block } }));
    void a.runs.install('bitwarden');
    await block.reached;
    const before = await onlyRun(store);

    const b = createTestAddonRuns(store, { scope: () => 'b' });
    const runner = fakeRunner('bitwarden');
    b.runs.register('bitwarden', runner);
    b.runs.open();
    await b.runs.settled();
    expect(runner.calls).toEqual([]);
    expect(await onlyRun(store)).toEqual(before);
  });

  it('a Get on another scope is not held up by a run left on the first', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store, { scope: () => 'a' });
    const block = gate();
    a.runs.register('bitwarden', fakeRunner('bitwarden', { start: { block } }));
    void a.runs.install('bitwarden');
    await block.reached;

    const b = createTestAddonRuns(store, { scope: () => 'b' });
    const runner = fakeRunner('bitwarden');
    b.runs.register('bitwarden', runner);
    await b.runs.install('bitwarden');
    expect(runner.calls).toEqual(['fit', 'start']);
    expect(b.runs.snapshot('bitwarden')?.done).toBe(true);
  });

  it('a resumed run that finds the lock busy fails with the busy message', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store);
    const block = gate();
    a.runs.register('bitwarden', fakeRunner('bitwarden', { start: { block } }));
    void a.runs.install('bitwarden');
    await block.reached;

    const b = createTestAddonRuns(store);
    const runner = fakeRunner('bitwarden', { exclusive: new Error('An add-on install is already running.') });
    b.runs.register('bitwarden', runner);
    b.runs.open();
    await b.runs.settled();
    expect(runner.calls).toEqual([]);
    expect(b.runs.snapshot('bitwarden')?.error?.message).toBe('An add-on install is already running.');
  });

  it('two runs waiting for the stack both finish once it is ready, under one add-on lock', async () => {
    const host = createTestAddonRuns(memoryStore(), { ready: false });
    // As runExclusive: one holder across every add-on, and a refusal rather than a queue.
    let busy = false;
    const exclusive = async <T,>(work: () => Promise<T>): Promise<T> => {
      if (busy) throw new Error('An add-on install is already running.');
      busy = true;
      try {
        return await work();
      } finally {
        busy = false;
      }
    };
    const bitwarden = { ...fakeRunner('bitwarden'), exclusive };
    const email = { ...fakeRunner('email'), exclusive };
    host.runs.register('bitwarden', bitwarden);
    host.runs.register('email', email);
    await host.runs.install('bitwarden');
    await host.runs.install('email');
    host.setStackReady(true);
    await host.runs.settled();
    expect(host.runs.snapshot('bitwarden')?.done).toBe(true);
    expect(host.runs.snapshot('bitwarden')?.error).toBeUndefined();
    expect(host.runs.snapshot('email')?.done).toBe(true);
    expect(host.runs.snapshot('email')?.error).toBeUndefined();
  });

  it('giveUpWaiting abandons a waiting run', async () => {
    const host = createTestAddonRuns(memoryStore(), { ready: false });
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    await host.runs.giveUpWaiting('bitwarden');
    expect((await onlyRun(host.store)).run.status).toBe('interrupted');
    expect(host.runs.snapshot('bitwarden')).toBeNull();

    host.setStackReady(true);
    await host.runs.settled();
    expect(runner.calls).toEqual([]);
  });
});

describe('another host in the same scope', () => {
  async function foreignWaitingRun(store: RunStore, waitingFor = 'never'): Promise<string> {
    const other = createRuns({
      store,
      scope: () => 'test',
      namespace: 'other',
      bus: null,
      resources: { [waitingFor]: () => null },
      definitions: [
        {
          kind: 'other.kind',
          version: 1,
          run: async (ctx) => {
            await ctx.need(waitingFor);
            return { result: 'ok' };
          },
        },
      ],
    });
    const run = await other.start('other.kind', {}, { subjects: ['bitwarden'] });
    await other.settled();
    other.close();
    return run.id;
  }

  it('giveUpWaiting leaves its waiting run alone, even under the same subject', async () => {
    const store = memoryStore();
    const foreignId = await foreignWaitingRun(store, 'never');
    const host = createTestAddonRuns(store, { ready: false });
    host.runs.register('bitwarden', fakeRunner('bitwarden'));
    await host.runs.install('bitwarden');
    await host.runs.giveUpWaiting('bitwarden');
    expect((await store.get(foreignId))!.run.status).toBe('waiting');
    const own = (await store.list({ subject: 'bitwarden' })).find((r) => r.id !== foreignId)!;
    expect(own.status).toBe('interrupted');
  });

  it('retryAnswer ignores its run waiting for an answer', async () => {
    const store = memoryStore();
    const foreignId = await foreignWaitingRun(store);
    // The engine parks a run for an answer itself; the row is set the way it leaves one.
    const { run } = (await store.get(foreignId))!;
    expect(await store.claim(foreignId, run.claim)).toBe(true);
    await store.write(foreignId, run.claim + 1, { run: { waitingFor: 'answer', updatedAt: run.updatedAt } });
    const host = createTestAddonRuns(store);
    host.runs.register('bitwarden', fakeRunner('bitwarden'));
    expect(await host.runs.retryAnswer('bitwarden')).toBe(false);
    expect((await store.get(foreignId))!.run.status).toBe('waiting');
  });
});

describe('host bookkeeping', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const T0 = 1_800_000_000_000;

  it('giveUpWaiting logs and clears nothing when a resume claimed the run first', async () => {
    const inner = memoryStore();
    let refuseClaims = false;
    // A refused claim is what `abandon` meets when a resume took the run at the same moment.
    const store: RunStore = { ...inner, claim: async (id, expected) => (refuseClaims ? false : inner.claim(id, expected)) };
    const host = createTestAddonRuns(store, { ready: false });
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    refuseClaims = true;
    await host.runs.giveUpWaiting('bitwarden');
    expect(host.log.map((line) => line.message)).not.toContain('run given up');
    expect((await onlyRun(store)).run.status).toBe('waiting');
    expect(host.runs.snapshot('bitwarden')).not.toBeNull();
  });

  it('logs the error of a journal write failure', async () => {
    const inner = memoryStore();
    let writes = 0;
    const store: RunStore = {
      ...inner,
      write: async (...args) => {
        writes += 1;
        if (writes >= 2) throw new Error('disk full');
        return inner.write(...args);
      },
    };
    const host = createTestAddonRuns(store);
    host.runs.register('bitwarden', fakeRunner('bitwarden'));
    await host.runs.install('bitwarden');
    expect(host.log).toContainEqual({
      message: 'run event',
      data: expect.objectContaining({ type: 'store.write_failed', error: 'disk full' }),
    });
  });

  it('logs a failed run with its error', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('bitwarden');
    // A plan with no steps list makes the run body throw outside any step.
    runner.planRemoval = async () => null as unknown as AddonRemovalPlan;
    host.runs.register('bitwarden', runner);
    await host.runs.remove('bitwarden');
    await host.runs.settled();
    const { run } = await onlyRun(host.store);
    expect(run.status).toBe('failed');
    expect(host.log).toContainEqual({ message: 'run failed', data: { runId: run.id, step: null, error: run.error?.message } });
    expect(run.error?.message).toMatch(/steps/);
    expect(host.runs.snapshot('bitwarden')?.error?.message).toBe('The add-on run stopped unexpectedly.');
  });

  it('clears a waiting snapshot when the stack location changes, and resumes on switching back', async () => {
    let scope = 'a';
    const host = createTestAddonRuns(memoryStore(), { ready: false, scope: () => scope });
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    expect(host.runs.snapshot('bitwarden')).not.toBeNull();

    scope = 'b';
    host.setStackReady(true);
    await host.runs.settled();
    expect(host.runs.snapshot('bitwarden')).toBeNull();
    expect(runner.calls).toEqual([]);
    expect(() => host.runs.cancel('bitwarden')).toThrow('Nothing here can be cancelled now.');

    scope = 'a';
    host.setStackReady(true);
    await host.runs.settled();
    expect(runner.calls).toEqual(['fit', 'start']);
    expect(host.runs.snapshot('bitwarden')?.done).toBe(true);
  });

  it('after quit, a switch of stack location drops the waiting run here but sweeps, expires and nudges nothing', async () => {
    let scope = 'a';
    let time = T0;
    const host = createTestAddonRuns(memoryStore(), { ready: false, scope: () => scope, now: () => time });
    const runner = fakeRunner('bitwarden');
    host.runs.register('bitwarden', runner);
    await host.runs.install('bitwarden');
    expect(host.runs.routedRuns()).toBe(1);

    host.runs.suspendForQuit();
    scope = 'b';
    time = T0 + 8 * DAY;
    host.setStackReady(true);
    await host.runs.settled();
    expect(host.runs.routedRuns()).toBe(0);
    expect((await onlyRun(host.store)).run.status).toBe('waiting');

    scope = 'a';
    host.setStackReady(true);
    await host.runs.settled();
    expect(runner.calls).toEqual([]);
    expect((await onlyRun(host.store)).run.status).toBe('waiting');
  });

  it('gives up a waiting run left on another location for over a week', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store, { ready: false, scope: () => 'a', now: () => T0 });
    a.runs.register('bitwarden', fakeRunner('bitwarden'));
    await a.runs.install('bitwarden');

    const b = createTestAddonRuns(store, { scope: () => 'b', now: () => T0 + 8 * DAY });
    b.runs.register('bitwarden', fakeRunner('bitwarden'));
    b.runs.open();
    await b.runs.settled();
    const { run } = await onlyRun(store);
    expect(run.status).toBe('interrupted');
    expect(b.log).toContainEqual({ message: 'run expired', data: { runId: run.id, kind: 'addon.install', status: 'waiting' } });
  });

  it('stops a running run left on another location for over a week', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store, { scope: () => 'a', now: () => T0 });
    const block = gate();
    a.runs.register('bitwarden', fakeRunner('bitwarden', { start: { block } }));
    void a.runs.install('bitwarden');
    await block.reached;
    a.runs.suspendForQuit();
    block.open();
    await flush();

    const b = createTestAddonRuns(store, { scope: () => 'b', now: () => T0 + 8 * DAY });
    b.runs.register('bitwarden', fakeRunner('bitwarden'));
    b.runs.open();
    await b.runs.settled();
    expect((await onlyRun(store)).run.status).toBe('stopped');
  });

  it('keeps a run left on another location for under a week', async () => {
    const store = memoryStore();
    const a = createTestAddonRuns(store, { ready: false, scope: () => 'a', now: () => T0 });
    a.runs.register('bitwarden', fakeRunner('bitwarden'));
    await a.runs.install('bitwarden');

    const b = createTestAddonRuns(store, { scope: () => 'b', now: () => T0 + 6 * DAY });
    b.runs.register('bitwarden', fakeRunner('bitwarden'));
    b.runs.open();
    await b.runs.settled();
    expect((await onlyRun(store)).run.status).toBe('waiting');
  });

  it('forgets a run once it finishes or is given up', async () => {
    const host = createTestAddonRuns(memoryStore(), { ready: false });
    host.runs.register('bitwarden', fakeRunner('bitwarden'));
    host.runs.register('email', fakeRunner('email'));
    await host.runs.install('bitwarden');
    await host.runs.install('email');
    expect(host.runs.routedRuns()).toBe(2);
    await host.runs.giveUpWaiting('email');
    expect(host.runs.routedRuns()).toBe(1);
    host.setStackReady(true);
    await host.runs.settled();
    expect(host.runs.routedRuns()).toBe(0);
  });
});

describe('the run list', () => {
  it('lists the Get with its steps, and Stop from it goes through cancel', async () => {
    const host = createTestAddonRuns();
    const block = gate();
    host.runs.register('bitwarden', fakeRunner('bitwarden', { start: { block } }));
    const install = host.runs.install('bitwarden');
    await block.reached;
    await flush();
    await host.runs.progress()!.settled();
    const [view] = host.runs.progress()!.list();
    expect(view?.kind).toBe('addon.install');
    expect(view?.steps.map((step) => `${step.id}:${step.status}`)).toEqual(['check:done', 'start:running', 'setup:pending']);
    host.runs.stopRun(view!.runId);
    block.open();
    await install;
    expect(host.runs.snapshot('bitwarden')?.cancelled).toBe(true);
    expect(host.runs.progress()!.view(view!.runId)?.status).toBe('stopped');
  });

  it('Give up from the list ends a waiting run and its snapshot goes', async () => {
    const host = createTestAddonRuns(memoryStore(), { ready: false });
    host.runs.register('bitwarden', fakeRunner('bitwarden'));
    await host.runs.install('bitwarden');
    const [view] = host.runs.progress()!.list();
    await host.runs.giveUpRun(view!.runId);
    expect((await onlyRun(host.store)).run.status).toBe('interrupted');
    expect(host.runs.snapshot('bitwarden')).toBeNull();
    await expect(host.runs.giveUpRun(view!.runId)).rejects.toThrow('That run can’t be given up now.');
  });
});

describe('Remove', () => {
  it('journals its plan and runs each planned step', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('bitwarden', {
      plan: { steps: ['stop', 'delete-data'], facts: { x: 1 } },
      removal: { 'delete-data': { detail: 'One account stayed.' } },
    });
    host.runs.register('bitwarden', runner);
    await host.runs.remove('bitwarden');
    expect(runner.calls).toEqual(['plan', 'stop {"x":1}', 'delete-data {"x":1}']);
    expect(host.runs.snapshot('bitwarden')?.steps).toEqual([
      { id: 'stop', status: 'done' },
      { id: 'delete-data', status: 'done', detail: 'One account stayed.' },
    ]);
    expect(host.runs.snapshot('bitwarden')?.done).toBe(true);
    const { steps } = await onlyRun(host.store);
    expect([...steps.keys()]).toEqual(['plan', 'stop', 'delete-data']);
  });

  it('a plan that throws fails the run', async () => {
    const host = createTestAddonRuns();
    const runner = fakeRunner('bitwarden', { plan: new Error('no stack') });
    host.runs.register('bitwarden', runner);
    await host.runs.remove('bitwarden');
    expect(host.runs.snapshot('bitwarden')?.error?.message).toBe('no stack');
    expect(runner.calls).toEqual(['plan']);
  });
});

/**
 * Rows as 0.0.2 journals them, written out so a change to a kind, a step key or a result's shape
 * fails here: a run cut off by an upgrade resumes from rows like these (ADR 0085).
 */
describe('a Remove journaled before an upgrade', () => {
  async function journaled(id: AddonId, kind: string, input: Record<string, Encoded>, results: Record<string, Encoded>): Promise<RunStore> {
    const store = memoryStore();
    const at = Date.now();
    await store.create({
      format: 1,
      id: 'old-run',
      kind,
      version: 1,
      status: 'running',
      claim: 0,
      scope: 'test',
      subjects: [id],
      dedupeKey: `test|${id}`,
      input: { ...input, addon: id },
      createdAt: at,
      updatedAt: at,
    });
    await store.claim('old-run', 0);
    for (const [key, result] of Object.entries(results)) {
      const step = { key, status: 'completed' as const, attempt: 1, result, checkpoints: [] as Encoded[], startedAt: at, finishedAt: at };
      expect(await store.write('old-run', 1, { step })).toBe(true);
    }
    return store;
  }

  async function journal(store: RunStore) {
    const { run, steps } = (await store.get('old-run'))!;
    return { status: run.status, output: run.output, results: Object.fromEntries(steps.map((step) => [step.key, step.result])) };
  }

  it('script add-on: runs the steps left with the journaled facts, and journals details as strings', async () => {
    const before = {
      plan: { plan: { steps: ['disconnect', 'stop', 'delete-data'], facts: { accounts: ['a'] } } },
      disconnect: { ok: true, detail: 'One account stayed.' },
    };
    const store = await journaled('bitwarden', 'addon.remove', {}, before);
    const host = createTestAddonRuns(store);
    const runner = fakeRunner('bitwarden', { removal: { 'delete-data': { detail: 'Kept the backup.' } } });
    host.runs.register('bitwarden', runner);
    host.runs.open();
    await host.runs.settled();
    expect(runner.calls).toEqual(['stop {"accounts":["a"]}', 'delete-data {"accounts":["a"]}']);
    expect(host.runs.snapshot('bitwarden')).toEqual({
      id: 'bitwarden',
      kind: 'remove',
      done: true,
      steps: [
        { id: 'disconnect', status: 'done', detail: 'One account stayed.' },
        { id: 'stop', status: 'done' },
        { id: 'delete-data', status: 'done', detail: 'Kept the backup.' },
      ],
    });
    expect(await journal(store)).toEqual({
      status: 'completed',
      output: { result: 'done' },
      results: { ...before, stop: { ok: true }, 'delete-data': { ok: true, detail: 'Kept the backup.' } },
    });
  });

  it('Twenty: runs the steps left but the restart, and journals notes by step', async () => {
    const before = {
      plan: { plan: { steps: ['stop', 'delete-data', 'delete-images', 'restart'], images: { images: ['img'], error: null as Encoded } } },
      stop: { ok: true },
    };
    const store = await journaled('twenty', 'addon.twenty.remove', { installed: true, deleteImages: true }, before);
    const host = createTestAddonRuns(store);
    const runner = fakeTwentyRunner();
    host.runs.register('twenty', runner);
    host.runs.open();
    await host.runs.settled();
    expect(runner.calls).toEqual(['delete-data', 'delete-images']);
    expect(statuses(host.runs.snapshot('twenty'))).toEqual(['stop:done', 'delete-data:done', 'delete-images:done', 'restart:waiting']);
    expect(await journal(store)).toEqual({
      status: 'completed',
      output: { result: 'done' },
      results: {
        ...before,
        'delete-data': { ok: true },
        'delete-images': { ok: true, notes: { 'delete-images': { detail: 'Kept img.', extra: { kept: ['img'] } } } },
      },
    });
  });

  it('Actual: runs the steps left', async () => {
    const before = {
      plan: { plan: { steps: ['disconnect', 'stop', 'delete-data'], remote: true, images: { images: [] as Encoded[], error: null as Encoded } } },
      disconnect: { ok: true },
    };
    const store = await journaled('actual', 'addon.actual.remove', { deleteImages: false, disconnect: true }, before);
    const host = createTestAddonRuns(store);
    const runner = fakeActualRunner();
    host.runs.register('actual', runner);
    host.runs.open();
    await host.runs.settled();
    expect(runner.calls).toEqual(['stop', 'delete-data']);
    expect(host.runs.snapshot('actual')?.done).toBe(true);
    expect(await journal(store)).toEqual({
      status: 'completed',
      output: { result: 'done' },
      results: { ...before, stop: { ok: true }, 'delete-data': { ok: true } },
    });
  });
});

describe('crash matrix', () => {
  function ledgerRunner(ledger: { hit(step: string, key: string): void }): AddonRunner {
    const runner = fakeRunner('bitwarden', { plan: { steps: ['disconnect', 'stop', 'delete-data'], facts: { disconnect: ['a'] } } });
    return {
      ...runner,
      fit: async (input, signal, report) => {
        await runner.fit(input, signal, report);
        ledger.hit('check', 'bitwarden');
      },
      start: async (signal, report, before) => {
        await runner.start(signal, report, before);
        ledger.hit('start', 'bitwarden');
      },
      planRemoval: async () => {
        ledger.hit('plan', 'bitwarden');
        return runner.planRemoval();
      },
      removalStep: async (step, facts, report) => {
        ledger.hit(step, 'bitwarden');
        return runner.removalStep(step, facts, report);
      },
    };
  }

  it('Get', async () => {
    const cases = await crashMatrix({
      definition: (ledger) => {
        const runner = ledgerRunner(ledger);
        return addonInstallDefinition((id) => (id === 'bitwarden' ? runner : undefined));
      },
      input: { addon: 'bitwarden' },
      resources: { stack: () => true },
    });
    expect(cases.length).toBeGreaterThan(0);
  });

  it('Remove', async () => {
    const cases = await crashMatrix({
      definition: (ledger) => {
        const runner = ledgerRunner(ledger);
        return addonRemoveDefinition((id) => (id === 'bitwarden' ? runner : undefined));
      },
      input: { addon: 'bitwarden' },
      resources: { stack: () => true },
    });
    expect(cases.length).toBeGreaterThan(0);
  });
});
