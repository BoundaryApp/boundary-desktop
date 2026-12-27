import { createLockTable, createRuns, type RunDefinition } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunProgressView } from '../../../../shared/types/runs';
import type { RunProgress } from '../runProgress';
import { hostOf, onRunViews, registerRunHost, resetRunHostsForTests, runViews, suspendRunHosts, type RunHost } from '../runHosts';

afterEach(() => resetRunHostsForTests());

const view = (runId: string, createdAt: number): RunProgressView =>
  ({ runId, kind: 'k', subjects: [], status: 'running', waitingFor: null, steps: [], stopping: false, endedBy: null, lost: false, ended: false, createdAt }) as RunProgressView;

function fakeHost(views: RunProgressView[]) {
  const listeners = new Set<() => void>();
  const progress = {
    list: () => views,
    view: (id: string) => views.find((v) => v.runId === id) ?? null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RunProgress;
  const host: RunHost = { suspendForQuit: vi.fn(), progress: () => progress, stopRun: vi.fn(), retryRun: vi.fn(async () => undefined), giveUpRun: vi.fn(async () => undefined) };
  return { host, notify: () => listeners.forEach((l) => l()), listeners };
}

describe('run hosts', () => {
  it('merges every host’s views, newest first', () => {
    registerRunHost(fakeHost([view('a1', 10), view('a2', 30)]).host);
    registerRunHost(fakeHost([view('b1', 20)]).host);
    expect(runViews().map((v) => v.runId)).toEqual(['a2', 'b1', 'a1']);
  });

  it('finds the host that lists a run', () => {
    const a = fakeHost([view('a1', 1)]);
    const b = fakeHost([view('b1', 2)]);
    registerRunHost(a.host);
    registerRunHost(b.host);
    expect(hostOf('b1')).toBe(b.host);
    expect(hostOf('a1')).toBe(a.host);
    expect(hostOf('nope')).toBeNull();
  });

  it('skips a host whose engine is not open', () => {
    registerRunHost({ suspendForQuit: vi.fn(), progress: () => null, stopRun: vi.fn(), retryRun: vi.fn(), giveUpRun: vi.fn() });
    registerRunHost(fakeHost([view('b1', 2)]).host);
    expect(runViews().map((v) => v.runId)).toEqual(['b1']);
    expect(hostOf('x')).toBeNull();
  });

  it('fires a listener when either host’s progress notifies, until it unsubscribes', () => {
    const a = fakeHost([]);
    const b = fakeHost([]);
    registerRunHost(a.host);
    registerRunHost(b.host);
    const listener = vi.fn();
    const off = onRunViews(listener);
    a.notify();
    b.notify();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    a.notify();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('an unlisted host', () => {
  it('adds no views and owns no run', () => {
    registerRunHost({ suspendForQuit: vi.fn(), progress: () => null });
    registerRunHost(fakeHost([view('b1', 2)]).host);
    expect(runViews().map((v) => v.runId)).toEqual(['b1']);
    expect(hostOf('x')).toBeNull();
  });
});

describe('suspendRunHosts', () => {
  it('suspends listed and unlisted hosts in registration order, past one that throws', () => {
    const order: string[] = [];
    const broke = new Error('broke');
    registerRunHost({ ...fakeHost([]).host, suspendForQuit: () => void order.push('listed') });
    registerRunHost({
      progress: () => null,
      suspendForQuit: () => {
        order.push('broken');
        throw broke;
      },
    });
    registerRunHost({ progress: () => null, suspendForQuit: () => void order.push('unlisted') });
    const onError = vi.fn();
    suspendRunHosts(onError);
    expect(order).toEqual(['listed', 'broken', 'unlisted']);
    expect(onError.mock.calls).toEqual([[broke]]);
  });
});

describe('two engines on one store', () => {
  const waitingDefinition = (kind: string): RunDefinition<unknown, unknown> => ({
    kind,
    version: 1,
    run: async (ctx) => {
      await ctx.need('never');
      return { result: 'ok' };
    },
  });

  it('keeps each engine’s runs and sweeps apart', async () => {
    const store = memoryStore();
    const engine = (kind: string, scope: string) =>
      createRuns({
        store,
        definitions: [waitingDefinition(kind)],
        resources: { never: () => null },
        scope: () => scope,
        namespace: 'boundary',
        locks: createLockTable().locksFor('main'),
        bus: null,
      });
    const addons = engine('addon.install', 'a');
    const install = engine('stack.ssh-install', 'app');
    const a = await addons.start('addon.install', {});
    const b = await install.start('stack.ssh-install', {});
    await Promise.all([addons.ready, install.ready]);

    expect((await addons.list({ live: true })).map((r) => r.id)).toEqual([a.id]);
    expect((await install.list({ live: true })).map((r) => r.id)).toEqual([b.id]);

    await addons.sweep();
    await install.sweep();
    const live = await store.list({ live: true });
    expect(live.map((r) => [r.id, r.status]).sort()).toEqual([[a.id, 'waiting'], [b.id, 'waiting']].sort());
  });
});
