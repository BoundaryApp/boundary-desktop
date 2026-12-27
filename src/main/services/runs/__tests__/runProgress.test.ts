import { createLockTable, createRuns, type RunDefinition, type RunEvent, type Runs, type RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProgressReport, RunProgressView } from '../../../../shared/types/runs';
import { createRunProgress, type FailureValue, type RunProgress, type RunProgressType, type StepNote } from '../runProgress';

/** A gate a step waits on until the test opens it. */
function gate(): { wait: Promise<void>; open(): void; reached: Promise<void>; arrive(): void } {
  let open!: () => void;
  let arrive!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return { wait, open, reached, arrive };
}

type StepResult = { ok: true; note?: string; notes?: Record<string, StepNote> } | { failed: FailureValue };
type Input = { name: string };

interface Script {
  /** Reports the step makes before it returns or blocks. */
  reports?: Partial<Record<'a' | 'b', ProgressReport[]>>;
  results?: Partial<Record<'a' | 'b', StepResult>>;
  block?: Partial<Record<'a' | 'b', ReturnType<typeof gate>>>;
  /** Ends the run with this failure before any step. */
  refuse?: FailureValue;
  need?: boolean;
  /** Throws from the step, which the engine records as a failed run. */
  throwIn?: 'a' | 'b';
  /** Waits for the resource after step a, before step b starts. */
  needBetween?: boolean;
  /** Step a asks this on resume instead of repeating. */
  reconcile?: 'unknown';
}

const KIND = 'demo';

/** Journal step `a` holds view steps a1 and a2; journal step `b` holds b1. */
const demoType: RunProgressType = {
  kind: KIND,
  plan: () => [
    { id: 'a1', journal: 'a' },
    { id: 'a2', journal: 'a' },
    { id: 'b1', journal: 'b' },
  ],
  detail: (_key, result) => (result as { note?: string } | undefined)?.note,
  stepFailure: (_key, result) => (result && typeof result === 'object' && 'failed' in result ? (result as { failed: FailureValue }).failed : null),
  runFailure: (output) => (output as { failure?: FailureValue } | undefined)?.failure ?? null,
};

function demoDefinition(script: () => Script, progress: () => RunProgress | null): RunDefinition<Input, unknown> {
  return {
    kind: KIND,
    version: 1,
    run: async (ctx) => {
      const s = script();
      if (s.refuse) return { result: 'failed', failure: s.refuse };
      if (s.need) await ctx.need('res');
      for (const key of ['a', 'b'] as const) {
        if (s.needBetween && key === 'b') await ctx.need('res');
        const onResume = key === 'a' && s.reconcile ? { reconcile: async () => ({ happened: s.reconcile! }) } : ('repeat' as const);
        const result = await ctx.step(key, { onResume }, async (scope) => {
          for (const report of s.reports?.[key] ?? []) progress()?.report(ctx.runId, scope, report);
          const block = s.block?.[key];
          if (block) {
            block.arrive();
            await block.wait;
            if (scope.signal.aborted) throw new Error('Cancelled.');
          }
          if (s.throwIn === key) throw new Error(`${key} threw`);
          return s.results?.[key] ?? { ok: true };
        });
        if ('failed' in result) return { result: 'failed' };
      }
      return { result: 'done' };
    },
  };
}

interface Host {
  runs: Runs;
  progress: RunProgress;
  setScript(script: Script): void;
  setResource(ready: boolean): void;
  settle(): Promise<void>;
}

const hosts: Host[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.progress.close();
});

function host(store: RunStore = memoryStore(), script: Script = {}, type: RunProgressType = demoType): Host {
  let current = script;
  let ready = !script.need && !script.needBetween;
  let progress: RunProgress | null = null;
  const events: RunEvent[] = [];
  const runs = createRuns({
    store,
    definitions: [demoDefinition(() => current, () => progress)],
    resources: { res: () => (ready ? true : null) },
    onEvent: (event) => {
      events.push(event);
      progress?.onEvent(event);
    },
    locks: createLockTable().locksFor('main'),
    bus: null,
  });
  progress = createRunProgress({ runs, types: [type] });
  const made: Host = {
    runs,
    progress,
    setScript: (next) => {
      current = next;
    },
    setResource: (next) => {
      ready = next;
    },
    settle: async () => {
      for (let i = 0; i < 3; i += 1) {
        await runs.settled();
        await progress!.settled();
      }
    },
  };
  hosts.push(made);
  return made;
}

/** The demo type with its journal step `a` holding these view steps, and `b` holding b1. */
function typeWith(ids: string[], extra: Partial<RunProgressType> = {}): RunProgressType {
  return { ...demoType, plan: () => [...ids.map((id) => ({ id, journal: 'a' })), { id: 'b1', journal: 'b' }], ...extra };
}

const statuses = (view: RunProgressView | null | undefined) => view?.steps.map((s) => `${s.id}:${s.status}`);

async function startAndSettle(h: Host): Promise<string> {
  await h.runs.ready;
  const run = await h.runs.start(KIND, { name: 'x' });
  await h.settle();
  return run.id;
}

describe('plan and journal', () => {
  it('shows every planned step pending while the run waits', async () => {
    const h = host(memoryStore(), { need: true });
    const runId = await startAndSettle(h);
    const view = h.progress.view(runId);
    expect(view?.status).toBe('waiting');
    expect(view?.waitingFor).toBe('res');
    expect(statuses(view)).toEqual(['a1:pending', 'a2:pending', 'b1:pending']);
  });

  it('a report moves the running step inside its journal step, with its detail', async () => {
    const block = gate();
    const h = host(memoryStore(), { reports: { a: [{ step: 'a2', detail: '50%' }] }, block: { a: block } });
    await h.runs.ready;
    const run = await h.runs.start(KIND, { name: 'x' });
    await block.reached;
    await h.progress.settled();
    expect(h.progress.view(run.id)?.steps).toEqual([
      { id: 'a1', status: 'done' },
      { id: 'a2', status: 'running', detail: '50%' },
      { id: 'b1', status: 'pending' },
    ]);
    block.open();
    await h.settle();
  });

  it('ends with every step done and the journal step note on its last view step', async () => {
    const h = host(memoryStore(), { results: { a: { ok: true, note: 'kept one' } } });
    const runId = await startAndSettle(h);
    const view = h.progress.view(runId);
    expect(view?.status).toBe('completed');
    expect(view?.ended).toBe(true);
    expect(view?.steps).toEqual([
      { id: 'a1', status: 'done' },
      { id: 'a2', status: 'done', detail: 'kept one' },
      { id: 'b1', status: 'done' },
    ]);
    expect(view?.error).toBeUndefined();
  });

  it('a failure value with no step lands on the view step last reported', async () => {
    const h = host(memoryStore(), {
      reports: { a: [{ step: 'a2' }] },
      results: { a: { failed: { step: null, message: 'boom', logTail: ['l1'] } } },
    });
    const runId = await startAndSettle(h);
    const view = h.progress.view(runId);
    expect(statuses(view)).toEqual(['a1:done', 'a2:error', 'b1:pending']);
    expect(view?.error).toEqual({ step: 'a2', message: 'boom', logTail: ['l1'] });
  });

  it('a failure value carries its extra facts onto the view error', async () => {
    const extra = { code: 'command_failed', rolledBack: true, backup: '/b' };
    const h = host(memoryStore(), { results: { a: { failed: { step: null, message: 'boom', logTail: [], extra } } } });
    const runId = await startAndSettle(h);
    expect(h.progress.view(runId)?.error).toEqual({ step: 'a1', message: 'boom', logTail: [], extra });
  });

  it('a failure value that names its step fails that step', async () => {
    const h = host(memoryStore(), { results: { b: { failed: { step: 'b1', message: 'no', logTail: [] } } } });
    const runId = await startAndSettle(h);
    expect(statuses(h.progress.view(runId))).toEqual(['a1:done', 'a2:done', 'b1:error']);
  });

  it('a failure in the run output, before any step, fails the first step', async () => {
    const h = host(memoryStore(), { refuse: { step: null, message: 'busy', logTail: [] } });
    const runId = await startAndSettle(h);
    const view = h.progress.view(runId);
    expect(statuses(view)).toEqual(['a1:error', 'a2:pending', 'b1:pending']);
    expect(view?.error?.message).toBe('busy');
  });

  it('never shows a step that returned a failure as done', async () => {
    const h = host(memoryStore(), { results: { a: { failed: { step: null, message: 'boom', logTail: [] } } } });
    const seen: string[] = [];
    h.progress.subscribe(() => {
      for (const view of h.progress.list()) seen.push(statuses(view)!.join(' '));
    });
    await startAndSettle(h);
    expect(seen.some((line) => line.includes('a2:done'))).toBe(false);
  });
});

describe('order', () => {
  it('lists the later of two runs created in the same millisecond first', async () => {
    const store = memoryStore();
    const runs = createRuns({
      store,
      definitions: [demoDefinition(() => ({}), () => null)],
      locks: createLockTable().locksFor('main'),
      bus: null,
      now: () => 1_800_000_000_000,
    });
    const progress = createRunProgress({ runs, types: [demoType] });
    await runs.ready;
    const first = await runs.start(KIND, { name: 'one' });
    await runs.settled();
    await progress.settled();
    const second = await runs.start(KIND, { name: 'two' });
    await runs.settled();
    await progress.settled();
    expect(progress.list().map((view) => view.runId)).toEqual([second.id, first.id]);
    progress.close();
  });
});

describe('actions', () => {
  it('Stop marks the view stopping, then ends it with the running step cancelled', async () => {
    const block = gate();
    const h = host(memoryStore(), { block: { a: block } });
    await h.runs.ready;
    const run = await h.runs.start(KIND, { name: 'x' });
    await block.reached;
    const stopping = h.progress.stop(run.id);
    expect(h.progress.view(run.id)?.stopping).toBe(true);
    block.open();
    await stopping;
    await h.settle();
    const view = h.progress.view(run.id);
    expect(view?.status).toBe('stopped');
    expect(view?.stopping).toBe(false);
    expect(statuses(view)).toEqual(['a1:cancelled', 'a2:pending', 'b1:pending']);
  });

  it('Stop on a waiting run gives it up and shows it cancelled', async () => {
    const h = host(memoryStore(), { need: true });
    const runId = await startAndSettle(h);
    expect(await h.progress.giveUp(runId, 'stop')).toBe(true);
    await h.settle();
    const view = h.progress.view(runId);
    expect(view?.status).toBe('interrupted');
    expect(view?.endedBy).toBe('stop');
    expect(statuses(view)).toEqual(['a1:cancelled', 'a2:pending', 'b1:pending']);
    expect(view?.error).toBeUndefined();
  });

  it('Give up ends a waiting run without an error', async () => {
    const h = host(memoryStore(), { need: true });
    const runId = await startAndSettle(h);
    await h.progress.giveUp(runId);
    await h.settle();
    const view = h.progress.view(runId);
    expect(view?.endedBy).toBe('give-up');
    expect(view?.error).toBeUndefined();
  });

  it('a step that throws fails the run on its step, and Try again re-enters it', async () => {
    const h = host(memoryStore(), { throwIn: 'b' });
    const runId = await startAndSettle(h);
    const failed = h.progress.view(runId);
    expect(failed?.status).toBe('failed');
    expect(statuses(failed)).toEqual(['a1:done', 'a2:done', 'b1:error']);
    expect(failed?.error).toEqual({ step: 'b1', message: 'b threw', logTail: [] });

    h.setScript({});
    await h.progress.retry(runId);
    await h.settle();
    const view = h.progress.view(runId);
    expect(view?.status).toBe('completed');
    expect(statuses(view)).toEqual(['a1:done', 'a2:done', 'b1:done']);
    expect(view?.error).toBeUndefined();
  });

  it('dismiss takes an ended run off the list', async () => {
    const h = host();
    const runId = await startAndSettle(h);
    h.progress.dismiss(runId);
    expect(h.progress.view(runId)).toBeNull();
    await h.settle();
    expect(h.progress.view(runId)).toBeNull();
    expect((await h.runs.get(runId))?.run.dismissedAt).toEqual(expect.any(Number));
  });

  it('a lost run shows failed with the given message', async () => {
    const block = gate();
    const h = host(memoryStore(), { block: { a: block } });
    await h.runs.ready;
    const run = await h.runs.start(KIND, { name: 'x' });
    await block.reached;
    await h.progress.settled();
    h.progress.markLost(run.id, 'It stopped.');
    const view = h.progress.view(run.id);
    expect(view?.lost).toBe(true);
    expect(view?.ended).toBe(true);
    expect(view?.error).toEqual({ step: 'a1', message: 'It stopped.', logTail: [] });
    block.open();
    await h.settle();
  });
});

describe('relaunch', () => {
  it('rebuilds a resumed run from the journal without the old detail line', async () => {
    const store = memoryStore();
    const first = gate();
    const a = host(store, { reports: { a: [{ step: 'a2', detail: '50%' }] }, block: { a: first } });
    await a.runs.ready;
    const run = await a.runs.start(KIND, { name: 'x' });
    await first.reached;

    // Host A is gone as a quit or crash leaves it.
    const again = gate();
    const b = host(store, { block: { a: again } });
    await again.reached;
    await b.progress.settled();
    expect(b.progress.view(run.id)?.steps).toEqual([
      { id: 'a1', status: 'running' },
      { id: 'a2', status: 'pending' },
      { id: 'b1', status: 'pending' },
    ]);
    again.open();
    await b.settle();
    expect(b.progress.view(run.id)?.status).toBe('completed');
  });

  it('does not list a run that ended before this launch', async () => {
    const store = memoryStore();
    const a = host(store);
    const runId = await startAndSettle(a);
    const b = host(store);
    await b.runs.ready;
    await b.settle();
    expect(b.progress.view(runId)).toBeNull();
    expect(b.progress.list()).toEqual([]);
  });
});

describe('bytes, notes and waiting for an answer', () => {
  it('bytes from a report ride on the running step, and stay on it once a later step in the group runs', async () => {
    const block = gate();
    const h = host(
      memoryStore(),
      { reports: { a: [{ step: 'download', bytes: { done: 5, total: 10 } }, { step: 'start' }] }, block: { a: block } },
      typeWith(['download', 'start'])
    );
    await h.runs.ready;
    const run = await h.runs.start(KIND, { name: 'x' });
    await block.reached;
    await h.progress.settled();
    expect(h.progress.view(run.id)?.steps).toEqual([
      { id: 'download', status: 'done', bytes: { done: 5, total: 10 } },
      { id: 'start', status: 'running' },
      { id: 'b1', status: 'pending' },
    ]);
    block.open();
    await h.settle();
  });

  it('bytes reported with no step stay off a step a later report names', async () => {
    const block = gate();
    const h = host(
      memoryStore(),
      { reports: { a: [{ bytes: { done: 5, total: 10 } }, { step: 'start' }] }, block: { a: block } },
      typeWith(['download', 'start'])
    );
    await h.runs.ready;
    const run = await h.runs.start(KIND, { name: 'x' });
    await block.reached;
    await h.progress.settled();
    expect(h.progress.view(run.id)?.steps).toEqual([
      { id: 'download', status: 'done' },
      { id: 'start', status: 'running' },
      { id: 'b1', status: 'pending' },
    ]);
    block.open();
    await h.settle();
  });

  it("notes from a completed step's result annotate any view step in its group", async () => {
    const type = typeWith(['download', 'setup'], {
      notes: (_key, result) => (result as { notes?: Record<string, StepNote> } | undefined)?.notes,
    });
    const notes = { download: { bytes: { done: 10, total: 10 } }, setup: { extra: { kept: ['a'] } } };
    const store = memoryStore();
    const first = gate();
    const a = host(store, { results: { a: { ok: true, notes } }, block: { b: first } }, type);
    await a.runs.ready;
    const run = await a.runs.start(KIND, { name: 'x' });
    await first.reached;
    for (let i = 0; i < 3; i += 1) await a.progress.settled();
    const expected = [
      { id: 'download', status: 'done', bytes: { done: 10, total: 10 } },
      { id: 'setup', status: 'done', extra: { kept: ['a'] } },
      { id: 'b1', status: 'running' },
    ];
    expect(a.progress.view(run.id)?.steps).toEqual(expected);

    // A relaunch rebuilds them from the result.
    const again = gate();
    const b = host(store, { block: { b: again } }, type);
    await again.reached;
    for (let i = 0; i < 3; i += 1) await b.progress.settled();
    expect(b.progress.view(run.id)?.steps).toEqual(expected);
    again.open();
    first.open();
    await b.settle();
    await a.settle();
  });

  it('a failure named after the reported step leaves the steps between pending', async () => {
    const h = host(
      memoryStore(),
      { reports: { a: [{ step: 'start' }] }, results: { a: { failed: { step: 'setup', message: 'no', logTail: [] } } } },
      typeWith(['start', 'setup'])
    );
    const runId = await startAndSettle(h);
    expect(statuses(h.progress.view(runId))).toEqual(['start:pending', 'setup:error', 'b1:pending']);
  });

  it('a stop between steps marks no step cancelled', async () => {
    const h = host(memoryStore(), { needBetween: true });
    const runId = await startAndSettle(h);
    expect(await h.progress.giveUp(runId, 'stop')).toBe(true);
    await h.settle();
    const view = h.progress.view(runId);
    expect(view?.endedBy).toBe('stop');
    expect(statuses(view)).toEqual(['a1:done', 'a2:done', 'b1:pending']);
  });

  it("a run waiting for an answer shows the type's waitingFailure on the step it waits in", async () => {
    const calls: unknown[][] = [];
    const type = typeWith(['connect', 'verify'], {
      waitingFailure: (_input, waitingFor, key) => {
        calls.push([waitingFor, key]);
        return waitingFor === 'answer' ? { step: null, message: 'Could not tell.', logTail: [] } : null;
      },
    });
    const store = memoryStore();
    const first = gate();
    const a = host(store, { block: { a: first } }, type);
    await a.runs.ready;
    const run = await a.runs.start(KIND, { name: 'x' });
    await first.reached;

    const b = host(store, { reconcile: 'unknown' }, type);
    await b.runs.ready;
    await b.settle();
    const view = b.progress.view(run.id);
    expect(view?.status).toBe('waiting');
    expect(view?.waitingFor).toBe('answer');
    expect(statuses(view)).toEqual(['connect:error', 'verify:pending', 'b1:pending']);
    expect(view?.error).toEqual({ step: 'connect', message: 'Could not tell.', logTail: [] });
    expect(calls.at(-1)).toEqual(['answer', 'a']);
    first.open();
    await a.settle();
  });

  it('without waitingFailure a run waiting for an answer keeps its step running', async () => {
    const store = memoryStore();
    const first = gate();
    const a = host(store, { block: { a: first } });
    await a.runs.ready;
    const run = await a.runs.start(KIND, { name: 'x' });
    await first.reached;
    const b = host(store, { reconcile: 'unknown' });
    await b.runs.ready;
    await b.settle();
    const view = b.progress.view(run.id);
    expect(view?.waitingFor).toBe('answer');
    expect(statuses(view)).toEqual(['a1:running', 'a2:pending', 'b1:pending']);
    expect(view?.error).toBeUndefined();
    first.open();
    await a.settle();
  });
});
