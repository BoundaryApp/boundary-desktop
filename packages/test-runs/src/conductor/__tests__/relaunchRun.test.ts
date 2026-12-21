import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNetwork } from '../../__tests__/fixtureHost';
import { parseTestPackage, type BundledPackage, type RunReport } from '../../core';
import { FIXTURE_VOCABULARY } from '../../core/__tests__/fixtureVocabulary';
import { createHostDriver, fail, succeed, type DriverPart, type DriverResult } from '../../driver';
import type { HostPolicy } from '../../host';
import { CardQueue } from '../../tester';
import { Conductor, QUIT_KEEP_MS, type RunKeeps } from '../conductor';
import { RunConfirmations } from '../runConfirmations';
import { decideResume, RESUME_LIMIT_MS, type EndRecord, type RunCheckpointStore, type StoredRun } from '../runCheckpoints';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

const CLOCK = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  clearInterval: (t: ReturnType<typeof setInterval>) => clearInterval(t),
};

function policy(): HostPolicy {
  return {
    vocabulary: {
      ...FIXTURE_VOCABULARY,
      developerOnlyActions: [],
      developerOnlyQueries: [],
      statusAction: 'app.status',
      leftoversQuery: 'app.leftovers',
      clearLeftoversAction: 'app.clear',
    },
    reportFormat: 'fixture-report/1',
    packageRefusal: () => null,
    flagRefusal: () => null,
    partCards: () => true,
    maxOfflineBackMs: 60_000,
    describeAction: (action) => `Run ${action}`,
    describeStart: () => [],
    leftovers: { read: () => 0, total: () => 0, counts: () => ({}), message: () => '' },
    cleanupLeft: () => ({ left: [] }),
  };
}

function bundled(id: string, steps: unknown[], destroys = false): BundledPackage {
  const parsed = parseTestPackage(
    { format: 'fixture-package/1', id, title: id, roles: { lead: { who: 'developer', ...(destroys ? { destroys: ['Things'] } : {}) } }, logs: [], steps },
    FIXTURE_VOCABULARY,
  );
  if (parsed.ok === false) throw new Error(parsed.errors.join('; '));
  return { pkg: parsed.pkg, hash: id.padEnd(64, 'h'), text: '' };
}

/** a, a quit, b (needs the destructive confirmation), then an always step. */
const RELAUNCH = bundled(
  'relaunch',
  [
    { id: 'a', role: 'lead', action: 'app.do', args: { thing: 'a' } },
    { id: 'quit-now', role: 'lead', action: 'app.relaunch', args: { end: 'quit' } },
    { id: 'b', role: 'lead', action: 'app.do', args: { thing: 'guarded' } },
    { id: 'tidy', role: 'lead', action: 'app.do', args: { thing: 'tidy' }, always: true },
  ],
  true,
);
/** A step that never answers, then a quit. */
const HANGS_FIRST = bundled('hangs', [
  { id: 'hang', role: 'lead', action: 'app.do', args: { thing: 'hang' } },
  { id: 'quit-now', role: 'lead', action: 'app.relaunch', args: { end: 'quit' } },
]);
/** A relaunch whose act fails, so the run goes on to its report. */
const FAILS_RELAUNCH = bundled('fails', [
  { id: 'a', role: 'lead', action: 'app.do', args: { thing: 'a' } },
  { id: 'kill-now', role: 'lead', action: 'app.relaunch', args: { end: 'kill', bad: true } },
]);
const PLAIN = bundled('plain', [{ id: 'a', role: 'lead', action: 'app.do', args: { thing: 'a' } }]);
/** A kill whose act never answers. */
const KILLS = bundled('kills', [
  { id: 'a', role: 'lead', action: 'app.do', args: { thing: 'a' } },
  { id: 'kill-now', role: 'lead', action: 'app.relaunch', args: { end: 'kill' } },
]);
/** A step that never answers after a checkpoint without `ending`. */
const HANGS_LATER = bundled('later', [
  { id: 'a', role: 'lead', action: 'app.do', args: { thing: 'a' } },
  { id: 'hang', role: 'lead', action: 'app.do', args: { thing: 'hang' } },
  { id: 'quit-now', role: 'lead', action: 'app.relaunch', args: { end: 'quit' } },
]);
/** A quit, an always step, then a main step that never answers. */
const ALWAYS_BETWEEN = bundled('between', [
  { id: 'a', role: 'lead', action: 'app.do', args: { thing: 'a' } },
  { id: 'quit-now', role: 'lead', action: 'app.relaunch', args: { end: 'quit' } },
  { id: 'tidy', role: 'lead', action: 'app.do', args: { thing: 'tidy' }, always: true },
  { id: 'b', role: 'lead', action: 'app.do', args: { thing: 'hang' } },
]);
const PACKAGES = [RELAUNCH, HANGS_FIRST, FAILS_RELAUNCH, PLAIN, KILLS, HANGS_LATER, ALWAYS_BETWEEN];

function memoryStore() {
  let stored: unknown = null;
  let end: unknown = null;
  const writes: StoredRun[] = [];
  const store: RunCheckpointStore = {
    write: vi.fn((run: StoredRun) => {
      stored = structuredClone(run);
      writes.push(structuredClone(run));
    }),
    read: () => stored,
    readEnd: () => end,
    clear: vi.fn(() => {
      stored = null;
      end = null;
    }),
  };
  return {
    store,
    writes,
    stored: () => stored as StoredRun | null,
    setEnd(record: EndRecord) {
      end = record;
    },
  };
}

function answeringCards(): CardQueue {
  const queue: CardQueue = new CardQueue({
    clock: { setTimeout: CLOCK.setTimeout, clearTimeout: CLOCK.clearTimeout },
    publish: (open) => {
      const card = open[0];
      if (card) queueMicrotask(() => queue.answer(card.id, 'allowed'));
    },
  });
  return queue;
}

/** One process's conductor. The relaunch act never answers, as when the app ends during it. */
function host(store: RunCheckpointStore | undefined, o: { appVersion?: string; packages?: BundledPackage[]; onAbort?: (run: string) => void } = {}) {
  const confirmations = new RunConfirmations();
  let saved = 0;
  const did: string[] = [];
  let release: (r: DriverResult) => void = () => undefined;
  const part: DriverPart = {
    handlers: {
      'app.do': async (run, args) => {
        if (args.thing === 'hang') return new Promise(() => undefined);
        if (args.thing === 'guarded' && !confirmations.confirmed(run)) return fail('Not confirmed.');
        did.push(String(args.thing));
        return succeed({ did: args.thing });
      },
      'app.relaunch': async (_run, args) =>
        args.bad === true
          ? fail('No cut-off.')
          : new Promise<DriverResult>((resolve) => {
              release = resolve;
            }),
      'app.status': async () => succeed({ running: true }),
    },
    queries: {},
    cleanup: async () => ({ removed: [], failed: [] }),
    saveRun: () => ({ saved: ++saved }),
    loadRun: vi.fn(),
  };
  const driver = createHostDriver({ parts: [part], now: CLOCK.now });
  const endRun = vi.spyOn(driver, 'endRun');
  const keeps: RunKeeps = {
    copies: 'only',
    take: async () => ({ ok: true }),
    restore: vi.fn(async () => ({ restored: true, failed: [] })),
    pending: () => true,
    report: () => undefined,
    forget: () => undefined,
    saveRun: () => ({ kept: ['store:x'] }),
    loadRun: vi.fn(),
  };
  const writeReport = vi.fn(async (report: RunReport) => `/reports/${report.run}.json`);
  const logs: [string, Record<string, unknown>][] = [];
  const conductor = new Conductor({
    driver,
    cards: answeringCards(),
    transport: createMemoryNetwork('room').transportFor('lead'),
    policy: policy(),
    confirmations,
    keeps,
    packages: o.packages ?? PACKAGES,
    recordReport: vi.fn(),
    clock: CLOCK,
    log: (m, d) => void logs.push([m, d]),
    writeReport,
    me: () => ({ identity: 'lead', name: 'Dana' }),
    nameOf: () => 'Someone',
    newRunId: () => 'r'.repeat(16),
    transportRunning: () => true,
    ...(store ? { checkpoints: store } : {}),
    appVersion: o.appVersion ?? '1.0.0',
    ...(o.onAbort ? { onAbort: o.onAbort } : {}),
  });
  return { conductor, part, driver, endRun, keeps, writeReport, logs, did, confirmations, release: (r: DriverResult) => release(r) };
}

async function until(test: () => boolean, stepMs = 50): Promise<void> {
  for (let i = 0; i < 4_000 && !test(); i++) await vi.advanceTimersByTimeAsync(stepMs);
}
const isDone = (c: Conductor) => () => c.state()?.status === 'done';
const atStep = (c: Conductor, id: string) => () => c.state()?.active?.id === id;

/** Runs the relaunch package in a first process until its quit step is under way. */
async function firstProcess(mem: ReturnType<typeof memoryStore>) {
  const first = host(mem.store);
  await expect(first.conductor.start({ packageId: 'relaunch', channel: null, assignments: {} })).resolves.toMatchObject({ ok: true });
  await until(atStep(first.conductor, 'quit-now'));
  return first;
}

describe('a conducted run across a relaunch', () => {
  it('a package without a relaunch step writes no checkpoint', async () => {
    const mem = memoryStore();
    const { conductor } = host(mem.store);
    await conductor.start({ packageId: 'plain', channel: null, assignments: {} });
    await until(isDone(conductor));
    expect(mem.store.write).not.toHaveBeenCalled();
    expect(conductor.state()).toMatchObject({ outcome: 'passed' });
  });

  it('refuses a relaunch package when the host has no checkpoint store', async () => {
    const { conductor } = host(undefined);
    await expect(conductor.start({ packageId: 'relaunch', channel: null, assignments: {} })).resolves.toEqual({
      ok: false,
      error: 'This build can’t carry a run across a restart.',
    });
  });

  it('a relaunch package writes the stored run after each step, with driver and keeps state from saveRun', async () => {
    const mem = memoryStore();
    const first = await firstProcess(mem);
    expect(mem.writes.map((w) => [w.checkpoint.next, w.checkpoint.ending ?? '-'])).toEqual([
      [1, '-'],
      [1, 'quit-now'],
    ]);
    const last = mem.writes[1];
    expect(last).toMatchObject({
      run: 'r'.repeat(16),
      packageId: 'relaunch',
      hash: RELAUNCH.hash,
      appVersion: '1.0.0',
      startedAt: 1_000_000,
      driver: { 0: { saved: 2 } },
      keeps: { kept: ['store:x'] },
      confirmedAt: expect.any(Number),
    });
    expect(first.conductor.relaunchAllowed('r'.repeat(16))).toBe(true);
  });

  it('saveForEnd rewrites the file with the driver’s state as of now', async () => {
    const mem = memoryStore();
    const { conductor } = await firstProcess(mem);
    expect(conductor.saveForEnd('r'.repeat(16))).toBe(true);
    expect(mem.stored()).toMatchObject({ driver: { 0: { saved: 3 } }, checkpoint: { ending: 'quit-now', next: 1 } });
    expect(conductor.saveForEnd('other')).toBe(false);
  });

  it('stopForQuit during an expected quit keeps the file and runs no cleanup', async () => {
    const mem = memoryStore();
    const first = await firstProcess(mem);
    // The host saves just before it quits for the step.
    expect(first.conductor.saveForEnd('r'.repeat(16))).toBe(true);
    await first.conductor.stopForQuit(5_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.endRun).not.toHaveBeenCalled();
    expect(first.keeps.restore).not.toHaveBeenCalled();
    expect(first.writeReport).not.toHaveBeenCalled();
    expect(mem.stored()?.checkpoint.ending).toBe('quit-now');
    expect(first.logs.map(([m]) => m)).toContain('test run relaunch kept for quit');
  });

  it('a quit during the relaunch step before saveForEnd ends the run as any quit does', async () => {
    const mem = memoryStore();
    const first = await firstProcess(mem);
    await first.conductor.stopForQuit(5_000);
    expect(first.logs.map(([m]) => m)).not.toContain('test run relaunch kept for quit');
    expect(first.endRun).toHaveBeenCalled();
    expect(first.writeReport.mock.calls[0][0].status).toBe('stopped');
    expect(mem.stored()).toBeNull();
  });

  it('a Stop after saveForEnd makes the quit that follows end the run, not keep it', async () => {
    const mem = memoryStore();
    const first = await firstProcess(mem);
    const run = 'r'.repeat(16);
    expect(first.conductor.saveForEnd(run)).toBe(true);
    first.conductor.stop();
    expect(first.conductor.saveForEnd(run)).toBe(false);
    await first.conductor.stopForQuit(5_000);
    expect(first.logs.map(([m]) => m)).not.toContain('test run relaunch kept for quit');
    expect(first.writeReport.mock.calls[0][0].status).toBe('stopped');
    expect(mem.stored()).toBeNull();
  });

  it('onAbort hears of a Stop and of a quit the run didn’t expect, once each, but not of a kept quit', async () => {
    const run = 'r'.repeat(16);
    const stopped = vi.fn();
    const mem = memoryStore();
    const a = host(mem.store, { onAbort: stopped });
    await a.conductor.start({ packageId: 'relaunch', channel: null, assignments: {} });
    await until(atStep(a.conductor, 'quit-now'));
    a.conductor.stop();
    a.conductor.stop();
    expect(stopped.mock.calls).toEqual([[run]]);

    const quit = vi.fn();
    const b = host(memoryStore().store, { onAbort: quit });
    await b.conductor.start({ packageId: 'relaunch', channel: null, assignments: {} });
    await until(atStep(b.conductor, 'quit-now'));
    await b.conductor.stopForQuit(5_000);
    expect(quit).toHaveBeenCalledWith(run);

    const kept = vi.fn();
    const c = host(memoryStore().store, { onAbort: kept });
    await c.conductor.start({ packageId: 'relaunch', channel: null, assignments: {} });
    await until(atStep(c.conductor, 'quit-now'));
    c.conductor.saveForEnd(run);
    await c.conductor.stopForQuit(5_000);
    expect(kept).not.toHaveBeenCalled();
  });

  it('a throwing onAbort is logged and the Stop goes on', async () => {
    const mem = memoryStore();
    const a = host(mem.store, {
      onAbort: () => {
        throw new Error('boom');
      },
    });
    await a.conductor.start({ packageId: 'relaunch', channel: null, assignments: {} });
    await until(atStep(a.conductor, 'quit-now'));
    a.conductor.stop();
    // The relaunch act never answers, so the run waits out its late act first.
    await until(isDone(a.conductor), 1_000);
    expect(a.logs.map(([m]) => m)).toContain('test run abort hook failed');
    expect(a.conductor.state()).toMatchObject({ outcome: 'stopped' });
  });

  it('stopForQuit during any other step ends the run as today and clears the file', async () => {
    const mem = memoryStore();
    const { conductor, endRun, writeReport } = host(mem.store);
    await conductor.start({ packageId: 'hangs', channel: null, assignments: {} });
    await until(atStep(conductor, 'hang'));
    // As if a checkpoint were on file: an unexpected quit removes it.
    mem.store.write({} as StoredRun);
    await conductor.stopForQuit(5_000);
    expect(endRun).toHaveBeenCalled();
    expect(writeReport.mock.calls[0][0].status).toBe('stopped');
    expect(mem.stored()).toBeNull();
  });

  it('the report written at the end clears the file', async () => {
    const mem = memoryStore();
    const { conductor, writeReport } = host(mem.store);
    await conductor.start({ packageId: 'fails', channel: null, assignments: {} });
    await until(isDone(conductor));
    expect(mem.writes.length).toBeGreaterThan(0);
    expect(writeReport.mock.calls[0][0].steps.map((s: { id: string; status: string }) => [s.id, s.status])).toEqual([
      ['a', 'passed'],
      ['kill-now', 'failed'],
    ]);
    expect(mem.stored()).toBeNull();
    expect(mem.store.clear).toHaveBeenCalled();
  });

  it('resumeAtLaunch then continueResumed continues from the next step', async () => {
    const mem = memoryStore();
    await firstProcess(mem);
    const run = 'r'.repeat(16);
    const endedAt = Date.now();
    mem.setEnd({ run, step: 'quit-now', end: 'quit', at: endedAt, pid: 42 });
    vi.advanceTimersByTime(5_000);

    const second = host(mem.store);
    expect(second.conductor.resumeAtLaunch(Date.now())).toEqual({ pending: true, run });
    expect(second.conductor.state()).toMatchObject({ run, status: 'running', continued: true });
    expect(second.conductor.state()?.steps.map((s) => s.id)).toEqual(['a']);
    expect(second.part.loadRun).toHaveBeenCalledWith(run, { saved: 2 });
    expect(second.keeps.loadRun).toHaveBeenCalledWith(run, { kept: ['store:x'] });
    expect(second.confirmations.confirmed(run)).toBe(true);
    // The end record is gone at once, so a later end can't match it.
    expect(mem.stored()).not.toBeNull();
    expect(mem.store.readEnd()).toBeNull();

    second.conductor.continueResumed();
    await until(isDone(second.conductor));
    const report = second.writeReport.mock.calls[0][0];
    expect(report.status).toBe('passed');
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['a', 'passed'],
      ['quit-now', 'passed'],
      ['b', 'passed'],
      ['tidy', 'passed'],
    ]);
    expect(report.steps[1].observed).toEqual({ end: 'quit', downMs: 5_000 });
    expect(report.relaunches).toEqual([{ step: 'quit-now', end: 'quit', endedAt, backAt: endedAt + 5_000, downMs: 5_000 }]);
    expect(second.did).toEqual(['guarded', 'tidy']);
    expect(second.conductor.state()).toMatchObject({ status: 'done', continued: true });
    expect(mem.stored()).toBeNull();
    expect(second.logs.find(([m]) => m === 'test run relaunch continued')?.[1]).toEqual({ run, step: 'quit-now' });
  });

  it('a resume that doesn’t continue stops the run, runs the always steps and cleanup, and clears the file', async () => {
    const mem = memoryStore();
    await firstProcess(mem);
    const run = 'r'.repeat(16);
    // No end record: the app ended without the run ending it.
    const second = host(mem.store);
    expect(second.conductor.resumeAtLaunch(Date.now())).toEqual({ pending: true, run });
    second.conductor.continueResumed();
    await until(isDone(second.conductor));
    const report = second.writeReport.mock.calls[0][0];
    expect(report.status).toBe('stopped');
    expect(report.steps.find((s) => s.id === 'quit-now')).toMatchObject({ status: 'failed', error: 'The app ended during quit-now.' });
    expect(second.did).toEqual(['tidy']);
    expect(second.endRun).toHaveBeenCalledWith(run);
    expect(second.keeps.restore).toHaveBeenCalledWith(run);
    expect(mem.stored()).toBeNull();
    expect(second.logs.find(([m]) => m === 'test run relaunch ended')?.[1]).toEqual({ run, step: 'quit-now', reason: 'unexpected' });
  });

  it('a resume of a run that ended mid-step without expecting it fails the step it was on', async () => {
    const mem = memoryStore();
    const { conductor } = host(mem.store);
    await conductor.start({ packageId: 'fails', channel: null, assignments: {} });
    await until(isDone(conductor));
    // A checkpoint between `a` and the relaunch, as a crash during the relaunch step's act would leave.
    mem.store.write({ ...mem.writes[0] });
    const second = host(mem.store);
    second.conductor.resumeAtLaunch(Date.now());
    second.conductor.continueResumed();
    await until(isDone(second.conductor));
    const report = second.writeReport.mock.calls[0][0];
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['a', 'passed'],
      ['kill-now', 'failed'],
    ]);
    expect(report.steps[1].error).toBe('The app ended during kill-now.');
    expect(report.status).toBe('stopped');
  });

  it('a stored run that can’t be read, or names a package this build lacks, is cleared', () => {
    const mem = memoryStore();
    mem.store.write({ nonsense: true } as unknown as StoredRun);
    expect(host(mem.store).conductor.resumeAtLaunch(Date.now())).toBeNull();
    expect(mem.stored()).toBeNull();
  });

  it('after a kept quit nothing more runs, even when the relaunch act answers', async () => {
    const mem = memoryStore();
    const first = await firstProcess(mem);
    first.conductor.saveForEnd('r'.repeat(16));
    await first.conductor.stopForQuit(5_000);
    first.release(succeed({}));
    await vi.advanceTimersByTimeAsync(QUIT_KEEP_MS / 2);
    expect(first.did).toEqual(['a']);
    expect(first.endRun).not.toHaveBeenCalled();
    expect(first.writeReport).not.toHaveBeenCalled();
    expect(mem.stored()?.checkpoint.ending).toBe('quit-now');
  });

  it('a kept quit that doesn’t end the process within QUIT_KEEP_MS ends the run as any quit does', async () => {
    const mem = memoryStore();
    const first = await firstProcess(mem);
    first.conductor.saveForEnd('r'.repeat(16));
    await first.conductor.stopForQuit(5_000);
    await vi.advanceTimersByTimeAsync(QUIT_KEEP_MS - 1);
    expect(first.writeReport).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await until(isDone(first.conductor));
    expect(first.logs.map(([m]) => m)).toContain('test run relaunch quit didn’t end');
    expect(first.endRun).toHaveBeenCalled();
    expect(first.writeReport.mock.calls[0][0].status).toBe('stopped');
    expect(mem.stored()).toBeNull();
  });

  it('a quit during a kill step clears the stored run before cleanup starts', async () => {
    const mem = memoryStore();
    const { conductor, endRun, writeReport } = host(mem.store);
    await conductor.start({ packageId: 'kills', channel: null, assignments: {} });
    await until(atStep(conductor, 'kill-now'));
    expect(mem.stored()?.checkpoint.ending).toBe('kill-now');
    let storedAtCleanup: unknown = 'unset';
    endRun.mockImplementationOnce(async () => {
      storedAtCleanup = mem.stored();
      return { removed: [], failed: [] };
    });
    await conductor.stopForQuit(5_000);
    expect(storedAtCleanup).toBeNull();
    expect(writeReport.mock.calls[0][0].status).toBe('stopped');
  });

  it('a resume of a run that died in the cleanup pass runs that pass and ends stopped', async () => {
    const mem = memoryStore();
    const { conductor } = host(mem.store);
    await conductor.start({ packageId: 'fails', channel: null, assignments: {} });
    await until(isDone(conductor));
    const last = mem.writes.at(-1)!;
    expect(last.checkpoint.next).toBe(FAILS_RELAUNCH.pkg.steps.length);
    mem.store.write(last);
    const second = host(mem.store);
    expect(second.conductor.resumeAtLaunch(Date.now())).toMatchObject({ pending: true });
    second.conductor.continueResumed();
    await until(isDone(second.conductor));
    const report = second.writeReport.mock.calls[0][0];
    expect(report.status).toBe('stopped');
    expect(report.steps.map((s) => s.id)).toEqual(['a', 'kill-now']);
    expect(second.conductor.state()).toMatchObject({ status: 'done', error: 'The app ended during cleanup.' });
    expect(mem.stored()).toBeNull();
  });

  it('a resume whose checkpoint points at an always step after the last main step names no step and runs that step', async () => {
    const mem = memoryStore();
    await firstProcess(mem);
    const run = 'r'.repeat(16);
    mem.setEnd({ run, step: 'quit-now', end: 'quit', at: Date.now(), pid: 42 });
    const second = host(mem.store);
    second.conductor.resumeAtLaunch(Date.now());
    second.conductor.continueResumed();
    await until(isDone(second.conductor));
    // The checkpoint after b, the last main step: next is the always step's index.
    const afterB = mem.writes.findLast((w) => w.checkpoint.ran.includes('b'))!;
    expect(RELAUNCH.pkg.steps[afterB.checkpoint.next].id).toBe('tidy');
    mem.store.write(afterB);

    const third = host(mem.store);
    third.conductor.resumeAtLaunch(Date.now());
    third.conductor.continueResumed();
    await until(isDone(third.conductor));
    const report = third.writeReport.mock.calls[0][0];
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['a', 'passed'],
      ['quit-now', 'passed'],
      ['b', 'passed'],
      ['tidy', 'passed'],
    ]);
    expect(third.did).toEqual(['tidy']);
    expect(report.status).toBe('stopped');
    expect(third.conductor.state()).toMatchObject({ error: 'The app ended during cleanup.' });
    expect(third.logs.find(([m]) => m === 'test run relaunch ended')?.[1]).toMatchObject({ step: 'cleanup' });
  });

  it('a resume whose checkpoint points at an always step before a main step names that main step', async () => {
    const mem = memoryStore();
    const first = host(mem.store);
    await first.conductor.start({ packageId: 'between', channel: null, assignments: {} });
    await until(atStep(first.conductor, 'quit-now'));
    const run = 'r'.repeat(16);
    mem.setEnd({ run, step: 'quit-now', end: 'quit', at: Date.now(), pid: 42 });
    const second = host(mem.store);
    second.conductor.resumeAtLaunch(Date.now());
    second.conductor.continueResumed();
    // b never answers: the app ends during it, with the checkpoint at the always step before it.
    await until(atStep(second.conductor, 'b'));
    expect(ALWAYS_BETWEEN.pkg.steps[mem.stored()!.checkpoint.next].id).toBe('tidy');

    const third = host(mem.store);
    third.conductor.resumeAtLaunch(Date.now());
    third.conductor.continueResumed();
    await until(isDone(third.conductor));
    const report = third.writeReport.mock.calls[0][0];
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['a', 'passed'],
      ['quit-now', 'passed'],
      ['b', 'failed'],
      ['tidy', 'passed'],
    ]);
    expect(report.steps[2].error).toBe('The app ended during b.');
    expect(third.did).toEqual(['tidy']);
  });

  it('saveForEnd is false while the last checkpoint names no ending', async () => {
    const mem = memoryStore();
    const { conductor } = host(mem.store);
    await conductor.start({ packageId: 'later', channel: null, assignments: {} });
    await until(atStep(conductor, 'hang'));
    expect(conductor.relaunchAllowed('r'.repeat(16))).toBe(true);
    expect(conductor.saveForEnd('r'.repeat(16))).toBe(false);
  });

  it('a Stop before continueResumed ends the resumed run stopped, after its cleanup pass', async () => {
    const mem = memoryStore();
    await firstProcess(mem);
    const run = 'r'.repeat(16);
    mem.setEnd({ run, step: 'quit-now', end: 'quit', at: Date.now(), pid: 42 });
    const second = host(mem.store);
    second.conductor.resumeAtLaunch(Date.now());
    second.conductor.stop();
    await until(isDone(second.conductor));
    const report = second.writeReport.mock.calls[0][0];
    expect(report.status).toBe('stopped');
    expect(report.steps.find((s) => s.id === 'quit-now')?.status).toBe('passed');
    expect(second.did).toEqual(['tidy']);
    expect(second.endRun).toHaveBeenCalledWith(run);
    expect(mem.stored()).toBeNull();
  });

  it('relaunchAllowed is false for another run id, for a package without relaunch, and after the run ends', async () => {
    const mem = memoryStore();
    const first = await firstProcess(mem);
    const run = 'r'.repeat(16);
    expect(first.conductor.relaunchAllowed('other')).toBe(false);
    expect(first.conductor.relaunchAllowed(run)).toBe(true);
    first.conductor.stop();
    expect(first.conductor.relaunchAllowed(run)).toBe(false);
    await until(isDone(first.conductor), 1_000);
    expect(first.conductor.state()?.status).toBe('done');
    expect(first.conductor.relaunchAllowed(run)).toBe(false);

    const plain = host(mem.store);
    await plain.conductor.start({ packageId: 'plain', channel: null, assignments: {} });
    expect(plain.conductor.relaunchAllowed(run)).toBe(false);
    await until(isDone(plain.conductor));
  });
});

describe('decideResume', () => {
  const stored = (ending: string | undefined): StoredRun => ({
    checkpoint: { format: 1, next: 1, vars: {}, report: {} as RunReport, ran: [], halted: false, skippingFrom: null, cursors: {}, notReady: [], ...(ending ? { ending } : {}) },
    run: 'R',
    packageId: 'p',
    hash: 'H',
    appVersion: '1',
    startedAt: 0,
    driver: null,
    keeps: null,
    confirmedAt: null,
  });
  const end: EndRecord = { run: 'R', step: 'quit-now', end: 'kill', at: 10_000, pid: 7, cut: { kind: 'addon.install' } };
  const now = { at: 15_000, appVersion: '1', hash: 'H' as string | null };

  it('continues when the end record, version, hash and time all match', () => {
    expect(decideResume(stored('quit-now'), end, now)).toEqual({
      continue: true,
      relaunch: { step: 'quit-now', end: 'kill', cut: { kind: 'addon.install' }, endedAt: 10_000, backAt: 15_000, downMs: 5_000 },
    });
    expect(decideResume(stored('quit-now'), end, { ...now, at: 10_000 + RESUME_LIMIT_MS })).toMatchObject({ continue: true });
  });

  it.each([
    ['no end record', stored('quit-now'), null, now, 'unexpected'],
    ['no ending', stored(undefined), end, now, 'unexpected'],
    ['another run', stored('quit-now'), { ...end, run: 'S' }, now, 'mismatch'],
    ['another step', stored('quit-now'), { ...end, step: 'other' }, now, 'mismatch'],
    ['another hash', stored('quit-now'), end, { ...now, hash: 'G' }, 'package'],
    ['no package', stored('quit-now'), end, { ...now, hash: null }, 'package'],
    ['another version', stored('quit-now'), end, { ...now, appVersion: '2' }, 'version'],
    ['over the limit', stored('quit-now'), end, { ...now, at: 10_001 + RESUME_LIMIT_MS }, 'too-late'],
    ['before the end', stored('quit-now'), end, { ...now, at: 9_000 }, 'too-late'],
  ] as const)('ends the run for %s', (_name, s, e, n, reason) => {
    expect(decideResume(s, e, n)).toEqual({ continue: false, reason });
  });
});
