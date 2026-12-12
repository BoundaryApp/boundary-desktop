import { describe, expect, it, vi } from 'vitest';
import { createSignupRuns } from '../signupRuns';

const HOUR = 3_600_000;

function memoryStore(initial: Record<string, unknown> = {}) {
  const data = { ...initial };
  return {
    data,
    get: (key: string) => data[key],
    set: (key: string, value: unknown) => {
      data[key] = value;
    },
  };
}

const run = (sessionId: string, startedAtMs: number) => ({
  sessionId,
  catalogId: 'huggingface' as const,
  startedAt: new Date(startedAtMs).toISOString(),
});

describe('signup runs', () => {
  it('finds a recorded run by its session id and not by another', () => {
    const now = 1_000 * HOUR;
    const runs = createSignupRuns({ store: memoryStore(), now: () => now });
    runs.record(run('a', now));
    expect(runs.forSession(['a'])?.sessionId).toBe('a');
    expect(runs.forSession(['b'])).toBeNull();
    expect(runs.forSession(['b', 'a'])?.sessionId).toBe('a');
  });

  it('does not find a run 24 h and 1 ms old', () => {
    let now = 1_000 * HOUR;
    const runs = createSignupRuns({ store: memoryStore(), now: () => now });
    runs.record(run('a', now));
    now += 24 * HOUR;
    expect(runs.forSession(['a'])).toBeNull();
    now -= 1;
    expect(runs.forSession(['a'])).not.toBeNull();
  });

  it('returns the newer of two runs for one session', () => {
    const now = 1_000 * HOUR;
    const runs = createSignupRuns({ store: memoryStore(), now: () => now });
    runs.record(run('a', now - 2 * HOUR));
    runs.record(run('a', now - HOUR));
    expect(runs.forSession(['a'])?.startedAt).toBe(new Date(now - HOUR).toISOString());
  });

  it('finds the run after a restart over the same store', () => {
    const now = 1_000 * HOUR;
    const store = memoryStore();
    createSignupRuns({ store, now: () => now }).record(run('a', now));
    expect(createSignupRuns({ store, now: () => now }).forSession(['a'])?.sessionId).toBe('a');
  });

  it('loads junk from the store and finds nothing in it', () => {
    const now = 1_000 * HOUR;
    for (const junk of [
      'x',
      [{ sessionId: 3 }],
      [
        {
          sessionId: 'a',
          catalogId: 'gone',
          startedAt: new Date(now).toISOString(),
        },
      ],
    ]) {
      const runs = createSignupRuns({
        store: memoryStore({ runs: junk }),
        now: () => now,
      });
      expect(runs.forSession(['a', 'x', '3'])).toBeNull();
    }
  });

  it('keeps at most 50 runs and drops expired ones', () => {
    let now = 1_000 * HOUR;
    const store = memoryStore();
    const runs = createSignupRuns({ store, now: () => now });
    runs.record(run('old', now));
    now += 25 * HOUR;
    for (let i = 0; i < 60; i++) runs.record(run(`s${i}`, now));
    const kept = store.data.runs as unknown[];
    expect(kept).toHaveLength(50);
    expect(runs.forSession(['old'])).toBeNull();
    expect(runs.forSession(['s59'])).not.toBeNull();
    expect(runs.forSession(['s9'])).toBeNull();
  });

  describe('run state', () => {
    const withId = (runId: string, sessionId: string, startedAtMs: number) => ({
      ...run(sessionId, startedAtMs),
      runId,
    });
    const rep = (over: Record<string, unknown> = {}) => ({
      step: 'account_form' as const,
      status: 'working' as const,
      at: new Date(1_000 * HOUR).toISOString(),
      ...over,
    });

    it('records a report by run id and shows it in latest()', () => {
      const now = 1_000 * HOUR;
      const runs = createSignupRuns({ store: memoryStore(), now: () => now });
      runs.record(withId('r1', 'a', now));
      expect(runs.report('r1', rep())).toBe('recorded');
      expect(runs.latest()[0]?.lastReport?.step).toBe('account_form');
    });

    it('returns unknown for an unknown id and for a run 24 h and 1 ms old', () => {
      let now = 1_000 * HOUR;
      const runs = createSignupRuns({ store: memoryStore(), now: () => now });
      runs.record(withId('r1', 'a', now));
      expect(runs.report('nope', rep())).toBe('unknown');
      now += 24 * HOUR + 1;
      expect(runs.report('r1', rep())).toBe('unknown');
    });

    it('returns connected after markConnected and does not store the report', () => {
      const now = 1_000 * HOUR;
      const runs = createSignupRuns({ store: memoryStore(), now: () => now });
      runs.record(withId('r1', 'a', now));
      runs.markConnected(['a']);
      expect(runs.report('r1', rep())).toBe('connected');
      const [latest] = runs.latest();
      expect(latest?.connectedAt).toBe(new Date(now).toISOString());
      expect(latest?.lastReport).toBeUndefined();
    });

    it('markConnected marks only the newest fresh run under the ids', () => {
      const now = 1_000 * HOUR;
      const store = memoryStore();
      const runs = createSignupRuns({ store, now: () => now });
      runs.record(withId('old', 'a', now - 2 * HOUR));
      runs.record(withId('new', 'a', now - HOUR));
      runs.markConnected(['a']);
      expect(runs.report('old', rep())).toBe('recorded');
      expect(runs.report('new', rep())).toBe('connected');
    });

    it('keeps lastReport and connectedAt across a second createSignupRuns', () => {
      const now = 1_000 * HOUR;
      const store = memoryStore();
      const first = createSignupRuns({ store, now: () => now });
      first.record(withId('r1', 'a', now));
      first.record(withId('r2', 'b', now));
      first.report('r1', rep({ status: 'waiting', reason: 'r', next: 'n' }));
      first.markConnected(['b']);
      const again = createSignupRuns({ store, now: () => now });
      expect(again.forSession(['a'])?.lastReport?.reason).toBe('r');
      expect(again.forSession(['b'])?.connectedAt).toBeDefined();
    });

    it('loads a stored run without runId, binds it, and cannot report to it', () => {
      const now = 1_000 * HOUR;
      const store = memoryStore({ runs: [run('a', now)] });
      const runs = createSignupRuns({ store, now: () => now });
      expect(runs.forSession(['a'])?.sessionId).toBe('a');
      expect(runs.forSession(['a'])?.runId).toBeUndefined();
      expect(runs.report('', rep())).toBe('unknown');
      expect(runs.report('undefined', rep())).toBe('unknown');
    });

    it('drops a stored report with a step outside the list and keeps the run', () => {
      const now = 1_000 * HOUR;
      const store = memoryStore({ runs: [{ ...withId('r1', 'a', now), lastReport: rep({ step: 'bogus' }) }] });
      const runs = createSignupRuns({ store, now: () => now });
      expect(runs.forSession(['a'])?.lastReport).toBeUndefined();
      expect(runs.latest()).toHaveLength(1);
    });

    it('drops a stored report with a bad status and caps text', () => {
      const now = 1_000 * HOUR;
      const long = 'x'.repeat(500);
      const store = memoryStore({
        runs: [
          { ...withId('r1', 'a', now), lastReport: rep({ status: 'bogus' }) },
          { ...withId('r2', 'b', now), lastReport: rep({ reason: long, next: long }) },
        ],
      });
      const runs = createSignupRuns({ store, now: () => now });
      expect(runs.forSession(['a'])?.lastReport).toBeUndefined();
      expect(runs.forSession(['b'])?.lastReport?.reason).toHaveLength(300);
      expect(runs.forSession(['b'])?.lastReport?.next).toHaveLength(300);
    });

    it('latest() returns the newest run per catalog id and no runId key', () => {
      const now = 1_000 * HOUR;
      const runs = createSignupRuns({ store: memoryStore(), now: () => now });
      runs.record(withId('r1', 'a', now - 2 * HOUR));
      runs.record(withId('r2', 'b', now - HOUR));
      const latest = runs.latest();
      expect(latest).toHaveLength(1);
      expect(latest.find((r) => r.catalogId === 'huggingface')?.sessionId).toBe('b');
      for (const r of latest) expect('runId' in r).toBe(false);
    });
  });

  describe('change broadcast', () => {
    it('broadcasts when a run is recorded', () => {
      const changed = vi.fn();
      const runs = createSignupRuns({ store: memoryStore(), now: () => 1_000 * HOUR, onChanged: changed });
      runs.record(run('a', 1_000 * HOUR));
      expect(changed).toHaveBeenCalledTimes(1);
    });

    it('still stores and reports success when the broadcast throws', () => {
      const onChanged = vi.fn(() => {
        throw new Error('no windows');
      });
      const runs = createSignupRuns({ store: memoryStore(), now: () => 1_000 * HOUR, onChanged });
      runs.record({ ...run('a', 1_000 * HOUR), runId: 'r1' });
      const report = { step: 'account_form', status: 'working', at: new Date(1_000 * HOUR).toISOString() } as never;
      expect(runs.report('r1', report)).toBe('recorded');
      expect(runs.latest()[0]?.lastReport?.step).toBe('account_form');
      runs.markConnected(['a']);
      expect(runs.latest()[0]?.connectedAt).toBeDefined();
      expect(onChanged).toHaveBeenCalledTimes(3);
    });

    const NOW = 1_000 * HOUR;
    const setup = () => {
      const changed = vi.fn();
      const runs = createSignupRuns({ store: memoryStore(), now: () => NOW, onChanged: changed });
      runs.record({ ...run('a', NOW), runId: 'r1' });
      return { runs, changed };
    };
    const rep = { step: 'account_form', status: 'working', at: new Date(NOW).toISOString() } as never;

    it('broadcasts once for a recorded report and not for an unknown one', () => {
      const { runs, changed } = setup();
      changed.mockClear();
      expect(runs.report('nope', rep)).toBe('unknown');
      expect(changed).not.toHaveBeenCalled();
      expect(runs.report('r1', rep)).toBe('recorded');
      expect(changed).toHaveBeenCalledTimes(1);
    });

    it('broadcasts once when a run is connected and not when none matches', () => {
      const { runs, changed } = setup();
      changed.mockClear();
      runs.markConnected(['zzz']);
      expect(changed).not.toHaveBeenCalled();
      runs.markConnected(['a']);
      expect(changed).toHaveBeenCalledTimes(1);
    });
  });
});
