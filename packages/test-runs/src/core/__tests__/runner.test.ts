import { runPackage, stepApprovers, type CardAsk, type Clock, type ExecResult, type RoleExecutor, type RunOptions } from '../runner';
import type { StepReport } from '../report';
import type { RunCheckpoint } from '../checkpoint';
// Boundary's own floors, for the tests that check the runner applies them.
import type { TestPackage, TestStep } from '../testPackage';

type Act = (name: string, args: Record<string, unknown>, timeoutMs: number) => Promise<ExecResult>;

function fakeClock(): Clock & { advance(ms: number): void } {
  let t = 1000;
  const sleepers: { at: number; done: () => void }[] = [];
  return {
    now: () => t,
    sleep(ms, signal) {
      return new Promise<void>((resolve) => {
        const entry = { at: t + ms, done: resolve };
        sleepers.push(entry);
        signal.addEventListener('abort', () => {
          // A sleep that already fired is gone from the list; splicing at -1 would drop another one.
          const i = sleepers.indexOf(entry);
          if (i >= 0) sleepers.splice(i, 1);
          resolve();
        });
      });
    },
    advance(ms) {
      t += ms;
      for (const s of [...sleepers]) {
        if (s.at <= t) {
          sleepers.splice(sleepers.indexOf(s), 1);
          s.done();
        }
      }
    },
  };
}

function executor(act: Act, query?: RoleExecutor['query']): RoleExecutor {
  return {
    act,
    query: query ?? (async () => ({ ok: true, data: {} })),
    observe: async () => ({ events: [], next: 0 }),
    ask: async () => null,
  };
}

/** Lets every already-queued promise continuation run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const ok = (data: Record<string, unknown> = {}): ExecResult => ({ ok: true, data });

function pkg(steps: TestStep[]): TestPackage {
  return { format: 'f/1', id: 'p', title: 'P', roles: { dev: { who: 'developer' } }, logs: [], steps };
}

function options(steps: TestStep[], act: Act, extra: Partial<RunOptions> = {}): RunOptions {
  return {
    pkg: pkg(steps),
    hash: 'h',
    run: 'r1',
    format: 'report/1',
    roles: { dev: { identity: 'id1', name: 'Dev', executor: executor(act) } },
    clock: fakeClock(),
    actionTimeoutMs: 30_000,
    signal: new AbortController().signal,
    ...extra,
  };
}

const make: TestStep = { id: 'make', role: 'dev', action: 'make', args: { name: 'c-${run}' }, save: { circle: 'id' } };
const cleanup: TestStep = { id: 'drop', role: 'dev', action: 'drop', args: { circle: '${circle}' }, always: true };

describe('runPackage', () => {
  it('saves and substitutes across action steps in order', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const report = await runPackage(
      options([make, { id: 'send', role: 'dev', action: 'send', args: { to: '${circle}' } }], async (name, args) => {
        calls.push([name, args]);
        return ok({ id: 'C9' });
      }),
    );
    expect(calls).toEqual([
      ['make', { name: 'c-r1' }],
      ['send', { to: 'C9' }],
    ]);
    expect(report.status).toBe('passed');
    expect(report.steps.map((s) => [s.id, s.status, s.kind])).toEqual([
      ['make', 'passed', 'action'],
      ['send', 'passed', 'action'],
    ]);
    expect(report.package).toEqual({ id: 'p', title: 'P', hash: 'h' });
    expect(report.roles).toEqual({ dev: { identity: 'id1', name: 'Dev' } });
  });

  it('stops at a failure and still runs the always steps', async () => {
    const calls: string[] = [];
    const report = await runPackage(
      options(
        [{ id: 'a', role: 'dev', action: 'a' }, { id: 'b', role: 'dev', action: 'b' }, { id: 'z', role: 'dev', action: 'z', always: true }],
        async (name) => {
          calls.push(name);
          return name === 'a' ? { ok: false, error: 'boom' } : ok();
        },
      ),
    );
    expect(calls).toEqual(['a', 'z']);
    expect(report.steps.map((s) => [s.id, s.status, s.error])).toEqual([
      ['a', 'failed', 'boom'],
      ['b', 'skipped', 'Not run'],
      ['z', 'passed', undefined],
    ]);
    expect(report.status).toBe('failed');
  });

  it('carries on past a failed continueOnFail step but the run still fails', async () => {
    const calls: string[] = [];
    const report = await runPackage(
      options(
        [{ id: 'a', role: 'dev', action: 'a', continueOnFail: true }, { id: 'b', role: 'dev', action: 'b' }],
        async (name) => {
          calls.push(name);
          return name === 'a' ? { ok: false, error: 'x' } : ok();
        },
      ),
    );
    expect(calls).toEqual(['a', 'b']);
    expect(report.status).toBe('failed');
  });

  describe('skipPart', () => {
    const part2: TestStep = { id: 'r2', role: 'dev', ready: { where: 'Chat', watch: 'The second part' } };
    const steps = (gate: Partial<TestStep>): TestStep[] => [
      { id: 'a', role: 'dev', action: 'a' },
      { id: 'gate', role: 'dev', action: 'gate', ...gate } as TestStep,
      { id: 'b', role: 'dev', action: 'b' },
      { id: 'logs', role: 'dev', action: 'logs.collect', args: { probes: [] } },
      { id: 'c', role: 'dev', action: 'c', continueOnFail: true },
      part2,
      { id: 'd', role: 'dev', action: 'd' },
      { id: 'z', role: 'dev', action: 'z', always: true },
    ];
    const run = async (gate: Partial<TestStep>, fail: string[]) => {
      const calls: string[] = [];
      const report = await runPackage(
        options(
          steps(gate),
          async (name) => {
            calls.push(name);
            return fail.includes(name) ? { ok: false, error: 'boom' } : ok({ bundles: [] });
          },
          { logsAction: 'logs.collect' },
        ),
      );
      return { calls, report };
    };

    it('skips the rest of the part after a failed skipPart step and runs the next part', async () => {
      const { calls, report } = await run({ skipPart: true }, ['gate']);
      expect(calls).toEqual(['a', 'gate', 'logs.collect', 'd', 'z']);
      expect(report.steps.map((s) => [s.id, s.status, s.error])).toEqual([
        ['a', 'passed', undefined],
        ['gate', 'failed', 'boom'],
        ['b', 'skipped', 'Skipped: gate failed'],
        ['logs', 'passed', undefined],
        ['c', 'skipped', 'Skipped: gate failed'],
        ['r2', 'not-observed', undefined],
        ['d', 'passed', undefined],
        ['z', 'passed', undefined],
      ]);
      expect(report.status).toBe('failed');
    });

    it('runs the part as usual when the skipPart step passes', async () => {
      const { calls, report } = await run({ skipPart: true }, []);
      expect(calls).toEqual(['a', 'gate', 'b', 'logs.collect', 'c', 'd', 'z']);
      expect(report.status).toBe('passed');
    });

    it('skips to the end of the run when no ready step follows', async () => {
      const calls: string[] = [];
      const report = await runPackage(
        options(
          [{ id: 'gate', role: 'dev', action: 'gate', skipPart: true }, { id: 'b', role: 'dev', action: 'b' }, { id: 'z', role: 'dev', action: 'z', always: true }],
          async (name) => {
            calls.push(name);
            return name === 'gate' ? { ok: false, error: 'boom' } : ok();
          },
        ),
      );
      expect(calls).toEqual(['gate', 'z']);
      expect(report.steps.find((s) => s.id === 'b')).toMatchObject({ status: 'skipped', error: 'Skipped: gate failed' });
      expect(report.status).toBe('failed');
    });

    it('a failure in a later part still halts the run', async () => {
      const { calls } = await run({ skipPart: true }, ['gate', 'd']);
      expect(calls).toEqual(['a', 'gate', 'logs.collect', 'd', 'z']);
      const { calls: halted } = await run({}, ['gate']);
      expect(halted).toEqual(['a', 'gate', 'logs.collect', 'z']);
    });
  });

  it('skips a cleanup whose variable was never saved', async () => {
    const report = await runPackage(
      options([make, cleanup], async (name) => (name === 'make' ? { ok: false, error: 'no' } : ok())),
    );
    const drop = report.steps.find((s) => s.id === 'drop');
    expect(drop).toMatchObject({ status: 'skipped', error: 'missing ${circle}' });
    expect(report.status).toBe('failed');
  });

  it('lists every missing variable', async () => {
    const report = await runPackage(
      options([{ id: 'a', role: 'dev', action: 'a', args: { x: '${p} ${q}' }, always: true }], async () => ok()),
    );
    expect(report.steps[0].error).toBe('missing ${p}, ${q}');
    expect(report.status).toBe('passed');
  });

  it('fails a step whose save can’t be extracted', async () => {
    const report = await runPackage(options([make], async () => ok({ other: 1 })));
    expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'couldn’t save circle' });
  });

  it('stops after the current step on abort, runs cleanup, and reports stopped', async () => {
    const abort = new AbortController();
    const calls: string[] = [];
    const report = await runPackage(
      options(
        [make, { id: 'next', role: 'dev', action: 'next' }, cleanup],
        async (name) => {
          calls.push(name);
          if (name === 'make') abort.abort();
          return ok({ id: 'C1' });
        },
        { signal: abort.signal },
      ),
    );
    expect(calls).toEqual(['make', 'drop']);
    expect(report.status).toBe('stopped');
  });

  it('fails an action that outlives its timeout', async () => {
    const clock = fakeClock();
    const pending = runPackage(
      options([{ id: 'slow', role: 'dev', action: 'slow', timeout: '5s' }], () => new Promise(() => {}), { clock }),
    );
    await flush();
    clock.advance(5000);
    await flush();
    clock.advance(300_000);
    const report = await pending;
    expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'Timed out after 5 s', duration: 5000 });
  });

  it('gives act the step timeout, else the default', async () => {
    const seen: number[] = [];
    await runPackage(
      options(
        [{ id: 'a', role: 'dev', action: 'a', timeout: '2m' }, { id: 'b', role: 'dev', action: 'b' }],
        async (_n, _a, t) => {
          seen.push(t);
          return ok();
        },
      ),
    );
    expect(seen).toEqual([120_000, 30_000]);
  });

  it('records the timeout an action step was given', async () => {
    const report = await runPackage(options([{ id: 'quick', role: 'dev', action: 'x', timeout: '45s' }], async () => ok()));
    expect(report.steps[0]).toMatchObject({ status: 'passed', timeoutMs: 45_000 });
  });

  it('records a raised floor as the action step\'s timeout', async () => {
    const report = await runPackage(
      options([{ id: 'slow', role: 'dev', action: 'slow.act', timeout: '30s' }], async () => ok(), { timeoutFloor: () => 60_000 }),
    );
    expect(report.steps[0]).toMatchObject({ timeoutMs: 60_000 });
  });

  it('gives an act the floor its timeoutFloor returns', async () => {
    const clock = fakeClock();
    const act: Act = async () => {
      await clock.sleep(45_000, new AbortController().signal);
      return ok();
    };
    const pending = runPackage(
      options([{ id: 'slow', role: 'dev', action: 'slow.act', timeout: '30s' }], act, {
        clock,
        timeoutFloor: (a) => (a === 'slow.act' ? 60_000 : null),
      }),
    );
    await flush();
    clock.advance(31_000);
    await flush();
    clock.advance(14_000);
    const report = await pending;
    expect(report.steps[0]).toMatchObject({ status: 'passed' });
    expect(report.steps[0]).not.toHaveProperty('late');
  });

  it('gives an action at least the host’s floor with no step timeout', async () => {
    const clock = fakeClock();
    const act: Act = async () => {
      await clock.sleep(170_000, new AbortController().signal);
      return ok();
    };
    const timeoutFloor = (action: string) => (action === 'app.slow' ? 180_000 : null);
    const pending = runPackage(options([{ id: 'use', role: 'dev', action: 'app.slow' }], act, { clock, timeoutFloor }));
    await flush();
    clock.advance(30_000);
    await flush();
    clock.advance(140_000);
    const report = await pending;
    expect(report.steps[0]).toMatchObject({ status: 'passed' });
  });

  it('passes the step’s args to the host’s floor: a send gets its wait plus 30 s', async () => {
    const step: TestStep = { id: 'send', role: 'dev', action: 'app.send', args: { wait: '120s' } };
    const timeoutFloor = (action: string, args: Record<string, unknown>) => (action === 'app.send' && args.wait === '120s' ? 150_000 : null);
    const run = async (advanceMs: number) => {
      const clock = fakeClock();
      const act: Act = async () => {
        await clock.sleep(145_000, new AbortController().signal);
        return ok();
      };
      const pending = runPackage(options([step], act, { clock, timeoutFloor }));
      await flush();
      clock.advance(advanceMs);
      return pending;
    };
    expect((await run(145_000)).steps[0]).toMatchObject({ status: 'passed' });
    expect((await run(150_000)).steps[0]).toMatchObject({ status: 'passed' });
    const slow: Act = () => new Promise(() => {});
    const clock = fakeClock();
    const pending = runPackage(options([step], slow, { clock, timeoutFloor }));
    await flush();
    clock.advance(150_000);
    await flush();
    clock.advance(300_000);
    expect((await pending).steps[0]).toMatchObject({ status: 'failed', error: 'Timed out after 150 s' });
  });

  it('turns a thrown act into a failed step', async () => {
    const report = await runPackage(
      options([{ id: 'a', role: 'dev', action: 'a' }], async () => {
        throw new Error('gone');
      }),
    );
    expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'gone' });
  });

  it('records status before and after, and a failure doesn’t fail the run', async () => {
    let n = 0;
    const calls: [string, number][] = [];
    const base = options([{ id: 'a', role: 'dev', action: 'a' }], async () => ok());
    base.roles.dev.executor = executor(async (name, _args, t) => {
      if (name !== 'status') return ok();
      calls.push([name, t]);
      n += 1;
      return n === 1 ? ok({ v: 1 }) : { ok: false, error: 'offline' };
    });
    const report = await runPackage({ ...base, statusAction: 'status' });
    expect(report.appStatus).toEqual({ dev: { start: { v: 1 }, end: { error: 'offline' } } });
    expect(calls).toEqual([['status', 30_000], ['status', 30_000]]);
    expect(report.status).toBe('passed');
  });

  it('finishes when a status call never settles and records a timeout', async () => {
    const clock = fakeClock();
    const base = options([{ id: 'a', role: 'dev', action: 'a' }], async (name) =>
      name === 'status' ? new Promise<ExecResult>(() => {}) : ok(),
    { clock });
    const pending = runPackage({ ...base, statusAction: 'status' });
    await flush();
    clock.advance(30_000);
    await flush();
    clock.advance(30_000);
    const report = await pending;
    expect(report.appStatus).toEqual({
      dev: { start: { error: 'Timed out after 30 s' }, end: { error: 'Timed out after 30 s' } },
    });
    expect(report.status).toBe('passed');
  });

  it('reports steps that never ran as skipped, in package order', async () => {
    const seen: StepReport[] = [];
    const steps = [1, 2, 3, 4, 5].map((n): TestStep => ({ id: `s${n}`, role: 'dev', action: `a${n}` }));
    const report = await runPackage(
      options(steps, async (name) => (name === 'a2' ? { ok: false, error: 'x' } : ok()), {
        onStep: (s) => seen.push(s),
      }),
    );
    expect(report.steps.map((s) => [s.id, s.status, s.error])).toEqual([
      ['s1', 'passed', undefined],
      ['s2', 'failed', 'x'],
      ['s3', 'skipped', 'Not run'],
      ['s4', 'skipped', 'Not run'],
      ['s5', 'skipped', 'Not run'],
    ]);
    expect(report.steps[2]).toMatchObject({ start: 1000, duration: 0 });
    expect(seen).toHaveLength(5);
    expect(report.status).toBe('failed');
  });

  it('lists not-run steps before the cleanup that runs after them, and an abort alone is stopped', async () => {
    const abort = new AbortController();
    const report = await runPackage(
      options(
        [{ id: 'a', role: 'dev', action: 'a' }, { id: 'b', role: 'dev', action: 'b' }, { id: 'z', role: 'dev', action: 'z', always: true }],
        async (name) => {
          if (name === 'a') abort.abort();
          return ok();
        },
        { signal: abort.signal },
      ),
    );
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['a', 'passed'],
      ['b', 'skipped'],
      ['z', 'passed'],
    ]);
    expect(report.status).toBe('stopped');
  });

  it('waits for a timed-out act before the always steps', async () => {
    const clock = fakeClock();
    const started: number[] = [];
    const late: [string, boolean, number][] = [];
    const act: Act = async (name) => {
      if (name === 'slow') {
        await clock.sleep(90_000, new AbortController().signal);
        return ok();
      }
      started.push(clock.now());
      return ok();
    };
    const pending = runPackage(
      options([{ id: 'slow', role: 'dev', action: 'slow', timeout: '30s' }, { id: 'z', role: 'dev', action: 'z', always: true }], act, {
        clock,
        onLateAct: (step, ok, afterMs) => late.push([step, ok, afterMs]),
      }),
    );
    await flush();
    clock.advance(30_000);
    await flush();
    clock.advance(59_999);
    await flush();
    expect(started).toEqual([]);
    clock.advance(1);
    const report = await pending;
    expect(started).toEqual([1000 + 90_000]);
    expect(report.steps[0]).toMatchObject({ id: 'slow', status: 'failed', error: 'Timed out after 30 s', late: { ok: true, afterMs: 60_000 } });
    expect(late).toEqual([['slow', true, 60_000]]);
  });

  it('swallows an onLateAct that throws, also for an act that settles after the run returned', async () => {
    const clock = fakeClock();
    let settle!: (r: ExecResult) => void;
    const onLateAct = vi.fn(() => {
      throw new Error('log down');
    });
    const steps: TestStep[] = [{ id: 'z', role: 'dev', action: 'slow', timeout: '5s', always: true }];
    const pending = runPackage(options(steps, () => new Promise<ExecResult>((r) => (settle = r)), { clock, onLateAct }));
    await flush();
    clock.advance(5000);
    const report = await pending;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    settle(ok());
    await flush();
    await new Promise((r) => setTimeout(r, 0));
    process.off('unhandledRejection', unhandled);
    expect(onLateAct).toHaveBeenCalledWith('z', true, 0);
    expect(unhandled).not.toHaveBeenCalled();
    expect(report.steps[0]).not.toHaveProperty('late');
  });

  it('stops waiting for a late act after 300 s', async () => {
    const clock = fakeClock();
    const started: number[] = [];
    const late = vi.fn();
    const act: Act = (name) => {
      if (name === 'slow') return new Promise(() => {});
      started.push(clock.now());
      return Promise.resolve(ok());
    };
    const always: TestStep = { id: 'z', role: 'dev', action: 'z', always: true };
    const pending = runPackage(
      options([{ id: 'slow', role: 'dev', action: 'slow', timeout: '30s' }, always], act, { clock, onLateAct: late }),
    );
    await flush();
    clock.advance(30_000);
    await flush();
    clock.advance(299_999);
    await flush();
    expect(started).toEqual([]);
    clock.advance(1);
    const report = await pending;
    expect(started).toEqual([1000 + 30_000 + 300_000]);
    expect(report.steps[0]).not.toHaveProperty('late');
    expect(late).not.toHaveBeenCalled();
  });

  it('records a late act that fails as not ok', async () => {
    const clock = fakeClock();
    const act: Act = async (name) => {
      if (name === 'slow') {
        await clock.sleep(40_000, new AbortController().signal);
        throw new Error('gone');
      }
      return ok();
    };
    const pending = runPackage(options([{ id: 'slow', role: 'dev', action: 'slow', timeout: '30s' }], act, { clock }));
    await flush();
    clock.advance(30_000);
    await flush();
    clock.advance(10_000);
    const report = await pending;
    expect(report.steps[0].late).toEqual({ ok: false, afterMs: 10_000 });
  });

  it('reports no late act for an act that settled in time', async () => {
    const onLateAct = vi.fn();
    const steps: TestStep[] = [
      { id: 'slow', role: 'dev', action: 'slow', timeout: '30s' },
      { id: 'drop', role: 'dev', action: 'drop', always: true },
    ];
    const report = await runPackage(options(steps, async () => ok(), { onLateAct }));
    expect(onLateAct).not.toHaveBeenCalled();
    expect(report.steps[0]).not.toHaveProperty('late');
  });

  it('ignores an act that settles after its timeout', async () => {
    const clock = fakeClock();
    let settle!: (r: ExecResult) => void;
    const seen: StepReport[] = [];
    const steps: TestStep[] = [
      { id: 'slow', role: 'dev', action: 'logs.collect', timeout: '5s', save: { late: 'id' } },
      { id: 'use', role: 'dev', action: 'use', args: { x: '${late}' }, always: true },
    ];
    const pending = runPackage(
      options(
        steps,
        (name) => (name === 'logs.collect' ? new Promise<ExecResult>((r) => (settle = r)) : Promise.resolve(ok())),
        { clock, logsAction: 'logs.collect', onStep: (s) => seen.push(s) },
      ),
    );
    await flush();
    clock.advance(5000);
    await flush();
    // The cleanup pass waits for the late act, then drops its result.
    settle(ok({ id: 'LATE', bundles: [{ n: 1 }] }));
    const report = await pending;
    expect(report.logs).toEqual({});
    expect(seen).toHaveLength(2);
    // It settled after the report was returned, so the report doesn't change.
    expect(report.steps[0]).not.toHaveProperty('late');
    expect(report.steps.map((s) => [s.id, s.status, s.error])).toEqual([
      ['slow', 'failed', 'Timed out after 5 s'],
      ['use', 'skipped', 'missing ${late}'],
    ]);
  });

  it('copies logs bundles into report.logs per role, appending', async () => {
    let i = 0;
    const logs: TestStep = { id: 'l', role: 'dev', action: 'logs.collect', args: { probes: [] } };
    const report = await runPackage(
      options([logs, { ...logs, id: 'l2' }], async () => ok({ bundles: [{ n: ++i }] }), { logsAction: 'logs.collect' }),
    );
    expect(report.logs).toEqual({ dev: [{ n: 1 }, { n: 2 }] });
    expect(report.steps[0].observed).toBeUndefined();
  });

  it('hands the logs act full probes for the ids a step names', async () => {
    const heartbeat = { id: 'heartbeat', file: 'debug', pattern: 'beat', maxLines: 5 };
    const errors = { id: 'errors', file: 'debug', pattern: 'err', maxLines: 20 };
    const seen: unknown[] = [];
    const o = options([{ id: 'l', role: 'dev', action: 'logs.collect', args: { probes: ['heartbeat', 'errors'] } }], async (_n, args) => {
      seen.push(args);
      return ok({ bundles: [] });
    }, { logsAction: 'logs.collect' });
    o.pkg = { ...o.pkg, logs: [heartbeat, errors] };
    const report = await runPackage(o);
    // The driver scopes the lines to the run; the runner sends only the probes.
    expect(seen).toEqual([{ probes: [heartbeat, errors] }]);
    expect(report.steps[0].status).toBe('passed');
  });

  it('fails a logs step that names a probe the package doesn’t declare, without calling act', async () => {
    const act = vi.fn(async () => ok({ bundles: [] }));
    const o = options([{ id: 'l', role: 'dev', action: 'logs.collect', args: { probes: ['nope'] } }], act, { logsAction: 'logs.collect' });
    const report = await runPackage(o);
    expect(act).not.toHaveBeenCalled();
    expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'probe "nope" isn’t in this package' });
  });

  it('fires onStep once per step', async () => {
    const seen: StepReport[] = [];
    const report = await runPackage(
      options([make, cleanup], async () => ok({ id: 'C' }), { onStep: (s) => seen.push(s) }),
    );
    expect(seen).toEqual(report.steps);
    expect(seen).toHaveLength(2);
  });

  describe('expects, questions and approvals', () => {
    type Ev = { seq: number; kind: string; data: Record<string, unknown> };
    function full(over: Partial<RoleExecutor>, act: Act = async () => ok()): RoleExecutor {
      return { ...executor(act), ...over };
    }
    /** An observe that serves one batch of events per call, then empty batches. */
    function batches(list: Ev[][], seen: number[] = []): RoleExecutor['observe'] {
      let i = 0;
      return async (since) => {
        seen.push(since);
        const events = list[i] ?? [];
        i += 1;
        return { events, next: events.length > 0 ? events[events.length - 1].seq : since };
      };
    }
    const withRoles = (roles: RunOptions['roles'], steps: TestStep[], extra: Partial<RunOptions> = {}): RunOptions => ({
      ...options(steps, async () => ok(), extra),
      pkg: {
        ...pkg(steps),
        roles: Object.fromEntries(Object.keys(roles).map((r) => [r, { who: r === 'dev' ? 'developer' : 'tester' }])),
      },
      roles,
      pollMs: 1000,
      ...extra,
    });
    const role = (executor: RoleExecutor) => ({ identity: 'i', name: 'N', executor });

    it('passes an event expect on the second poll', async () => {
      const clock = fakeClock();
      const dev = full({ observe: batches([[{ seq: 1, kind: 'msg', data: { text: 'no' } }], [{ seq: 2, kind: 'msg', data: { text: 'hi', n: 1 } }]]) });
      const pending = runPackage(
        withRoles({ dev: role(dev) }, [{ id: 'e', role: 'dev', expect: { event: 'msg', match: { text: 'hi' }, within: '10s' } }], { clock }),
      );
      await flush();
      clock.advance(1000);
      const report = await pending;
      expect(report.steps[0]).toMatchObject({ kind: 'expect', status: 'passed', observed: { text: 'hi', n: 1 } });
    });

    it('records an expect step\'s within as its timeout', async () => {
      const clock = fakeClock();
      const dev = full({ observe: batches([[{ seq: 1, kind: 'msg', data: { text: 'hi' } }]]) });
      const report = await runPackage(
        withRoles({ dev: role(dev) }, [{ id: 'e', role: 'dev', expect: { event: 'msg', match: { text: 'hi' }, within: '10s' } }], { clock }),
      );
      expect(report.steps[0]).toMatchObject({ status: 'passed', timeoutMs: 10_000 });
    });

    it('fails an event expect at the deadline with the last event of that kind', async () => {
      const clock = fakeClock();
      const dev = full({
        observe: batches([[{ seq: 1, kind: 'msg', data: { text: 'a' } }, { seq: 2, kind: 'other', data: {} }], [{ seq: 3, kind: 'msg', data: { text: 'b' } }]]),
      });
      const pending = runPackage(
        withRoles({ dev: role(dev) }, [{ id: 'e', role: 'dev', expect: { event: 'msg', match: { text: 'z' }, within: '2s' } }], { clock }),
      );
      for (let i = 0; i < 3; i++) {
        await flush();
        clock.advance(1000);
      }
      const report = await pending;
      expect(report.steps[0]).toMatchObject({ status: 'failed', observed: { last: { text: 'b' } } });
      expect(report.status).toBe('failed');
    });

    it('reports last as null when no event of the kind arrived', async () => {
      const clock = fakeClock();
      const pending = runPackage(
        withRoles({ dev: role(full({})) }, [{ id: 'e', role: 'dev', expect: { event: 'msg', match: {}, within: '1s' } }], { clock }),
      );
      await flush();
      clock.advance(1000);
      const report = await pending;
      expect(report.steps[0]).toMatchObject({ status: 'failed', observed: { last: null } });
    });

    it('stops polling when aborted and the run is stopped', async () => {
      const clock = fakeClock();
      const abort = new AbortController();
      const pending = runPackage(
        withRoles({ dev: role(full({})) }, [{ id: 'e', role: 'dev', expect: { event: 'msg', match: {}, within: '60s' } }], {
          clock,
          signal: abort.signal,
        }),
      );
      await flush();
      abort.abort();
      const report = await pending;
      expect(report.status).toBe('stopped');
      expect(report.steps[0].status).toBe('failed');
    });

    it('passes a state expect through matchesState on a list, with substituted args', async () => {
      const queries: [string, Record<string, unknown>][] = [];
      const dev = full({
        query: async (name, args) => {
          queries.push([name, args]);
          return ok({ members: [{ id: 'a' }, { id: 'b' }] });
        },
      });
      const report = await runPackage(
        withRoles({ dev: role(dev) }, [
          { id: 'e', role: 'dev', expect: { state: 'members', args: { c: '${run}' }, match: { id: 'b' }, within: '5s' } },
        ]),
      );
      expect(queries).toEqual([['members', { c: 'r1' }]]);
      expect(report.steps[0].status).toBe('passed');
    });

    it('fails a state expect with the last query data', async () => {
      const clock = fakeClock();
      const dev = full({ query: async () => ok({ members: [{ id: 'a' }] }) });
      const pending = runPackage(
        withRoles({ dev: role(dev) }, [{ id: 'e', role: 'dev', expect: { state: 'members', args: {}, match: { id: 'q' }, within: '1s' } }], {
          clock,
        }),
      );
      await flush();
      clock.advance(1000);
      const report = await pending;
      expect(report.steps[0]).toMatchObject({ status: 'failed', observed: { members: [{ id: 'a' }] } });
    });

    it('skips an expect whose match names a missing variable', async () => {
      const report = await runPackage(
        withRoles({ dev: role(full({})) }, [{ id: 'e', role: 'dev', expect: { event: 'm', match: { x: '${nope}' }, within: '1s' } }]),
      );
      expect(report.steps[0]).toMatchObject({ status: 'skipped', error: 'missing ${nope}' });
    });

    it('keeps observe cursors per role across expects', async () => {
      const devSeen: number[] = [];
      const testSeen: number[] = [];
      const ev = (n: number): Ev[] => [{ seq: n, kind: 'm', data: { n } }];
      const dev = full({ observe: batches([ev(1), ev(2)], devSeen) });
      const tst = full({ observe: batches([ev(1)], testSeen) });
      const e = (id: string, r: string, n: number): TestStep => ({ id, role: r, expect: { event: 'm', match: { n }, within: '5s' } });
      const report = await runPackage(
        withRoles({ dev: role(dev), t: role(tst) }, [e('a', 'dev', 1), e('b', 't', 1), e('c', 'dev', 2)]),
      );
      expect(report.status).toBe('passed');
      expect(devSeen).toEqual([0, 1]);
      expect(testSeen).toEqual([0]);
    });

    it('leaves later events of a matched batch for the next expect', async () => {
      const all: Ev[] = [
        { seq: 1, kind: 'm', data: { n: 'A' } },
        { seq: 2, kind: 'm', data: { n: 'B' } },
      ];
      const seen: number[] = [];
      const dev = full({
        observe: async (since) => {
          seen.push(since);
          return { events: all.filter((e) => e.seq > since), next: 2 };
        },
      });
      const e = (id: string, n: string): TestStep => ({ id, role: 'dev', expect: { event: 'm', match: { n }, within: '5s' } });
      const report = await runPackage(withRoles({ dev: role(dev) }, [e('a', 'A'), e('b', 'B')]));
      expect(report.steps.map((x) => x.status)).toEqual(['passed', 'passed']);
      expect(seen).toEqual([0, 1]);
    });

    it('fails an approval with no one to ask, without running the action', async () => {
      const act = vi.fn(async () => ok());
      const report = await runPackage({
        ...withRoles({ dev: role(full({}, act)) }, [{ id: 'a', role: 'dev', action: 'x', approval: 'tester' }]),
      });
      expect(act).not.toHaveBeenCalled();
      expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'No one to approve this step.' });
      expect(report.status).toBe('failed');
    });

    const human: TestStep = { id: 'h', role: 'dev', human: { ask: 'Is ${run} ok?', answers: ['yes', 'no'], pass: 'yes' } };
    const asked = (answer: string | null) => {
      const cards: CardAsk[] = [];
      return { cards, executor: full({ ask: async (c) => (cards.push(c), answer) }) };
    };

    it('passes a human step on the pass answer, with a substituted card', async () => {
      const a = asked('yes');
      const report = await runPackage(withRoles({ dev: role(a.executor) }, [human]));
      expect(a.cards).toEqual([{ kind: 'question', step: 'h', ask: 'Is r1 ok?', answers: ['yes', 'no', 'Not sure'] }]);
      expect(report.steps[0]).toMatchObject({ kind: 'human', status: 'passed', answer: 'yes' });
    });

    it('records no timeout on a human step', async () => {
      const report = await runPackage(withRoles({ dev: role(asked('yes').executor) }, [human]));
      expect(report.steps[0]).not.toHaveProperty('timeoutMs');
    });

    it('fails a human step on another answer and records it', async () => {
      const report = await runPackage(withRoles({ dev: role(asked('no').executor) }, [human]));
      expect(report.steps[0]).toMatchObject({ status: 'failed', answer: 'no' });
    });

    it('Not sure records not-observed and the run passes', async () => {
      const report = await runPackage(withRoles({ dev: role(asked('Not sure').executor) }, [human]));
      expect(report.steps[0]).toMatchObject({ status: 'not-observed', answer: 'Not sure' });
      expect(report.notObserved).toBe(1);
      expect(report.status).toBe('passed');
    });

    it('a question with no pass answer passes on any of its answers', async () => {
      const info: TestStep = { id: 'h', role: 'dev', human: { ask: 'Which chat opened?', answers: ['General', 'Other'] } };
      for (const answer of ['General', 'Other']) {
        const report = await runPackage(withRoles({ dev: role(asked(answer).executor) }, [info]));
        expect(report.steps[0]).toMatchObject({ status: 'passed', answer });
        expect(report.status).toBe('passed');
      }
    });

    it('keeps the note an answer carries, cut to 500 characters', async () => {
      const ask = async (): Promise<{ answer: string; note: string }> => ({ answer: 'no', note: 'x'.repeat(600) });
      const report = await runPackage(withRoles({ dev: role(full({ ask })) }, [human]));
      expect(report.steps[0]).toMatchObject({ status: 'failed', answer: 'no' });
      expect(report.steps[0].note).toBe('x'.repeat(500));
    });

    it('fails a human step with No answer on null', async () => {
      const report = await runPackage(withRoles({ dev: role(asked(null).executor) }, [human]));
      expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'No answer' });
      expect(report.steps[0].answer).toBeUndefined();
    });

    it('asks both roles of a both approval at once and runs the action on allowed', async () => {
      const order: string[] = [];
      const releases: (() => void)[] = [];
      const asker = (name: string) =>
        full(
          {
            ask: (card) => {
              order.push(`ask ${name} ${card.kind}`);
              return new Promise<string | null>((r) => releases.push(() => (order.push(`answer ${name}`), r('allowed'))));
            },
          },
          async (a) => (order.push(`act ${a}`), ok()),
        );
      const pending = runPackage(
        withRoles({ dev: role(asker('dev')), t: role(asker('t')) }, [{ id: 's', role: 'dev', action: 'go', approval: 'both', why: 'because' }]),
      );
      await flush();
      expect(order).toEqual(['ask dev approval', 'ask t approval']);
      releases.forEach((r) => r());
      const report = await pending;
      expect(order).toEqual(['ask dev approval', 'ask t approval', 'answer dev', 'answer t', 'act go']);
      expect(report.steps[0]).toMatchObject({ status: 'passed', approvals: { dev: 'allowed', t: 'allowed' } });
    });

    it('records an approval allowed at start as allowed-at-start and runs the step', async () => {
      const acts: string[] = [];
      const dev = full({ ask: async () => ({ answer: 'allowed', atStart: true }) }, async (a) => (acts.push(a), ok()));
      const tst = full({ ask: async () => 'allowed' });
      const report = await runPackage(withRoles({ dev: role(dev), t: role(tst) }, [{ id: 's', role: 'dev', action: 'go', approval: 'both' }]));
      expect(acts).toEqual(['go']);
      expect(report.steps[0]).toMatchObject({ status: 'passed', approvals: { dev: 'allowed-at-start', t: 'allowed' } });
    });

    it('asks only the roles the approval names', async () => {
      const cards: string[] = [];
      const mk = (n: string) => full({ ask: async () => (cards.push(n), 'allowed') });
      const run = (approval: 'tester' | 'host') =>
        runPackage(withRoles({ dev: role(mk('dev')), t: role(mk('t')) }, [{ id: 's', role: 'dev', action: 'go', approval }]));
      await run('tester');
      await run('host');
      expect(cards).toEqual(['t', 'dev']);
    });

    it('marks a step declined on one decline, skips its action, runs cleanup and ends declined', async () => {
      const acts: string[] = [];
      const dev = full({ ask: async () => 'allowed' }, async (a) => (acts.push(a), ok()));
      const tst = full({ ask: async () => 'declined' });
      const report = await runPackage(
        withRoles({ dev: role(dev), t: role(tst) }, [
          { id: 'a', role: 'dev', action: 'risky', approval: 'both' },
          { id: 'b', role: 'dev', action: 'next' },
          { id: 'z', role: 'dev', action: 'clean', always: true },
        ]),
      );
      expect(acts).toEqual(['clean']);
      expect(report.steps.map((s) => [s.id, s.status, s.error])).toEqual([
        ['a', 'declined', undefined],
        ['b', 'skipped', 'Not run'],
        ['z', 'passed', undefined],
      ]);
      expect(report.steps[0].approvals).toEqual({ dev: 'allowed', t: 'declined' });
      expect(report.status).toBe('declined');
    });

    it('records an approval with no answer as no-answer and halts', async () => {
      const report = await runPackage(
        withRoles({ tester: role(full({ ask: async () => null })) }, [
          { id: 'a', role: 'tester', action: 'x', approval: 'both' },
          { id: 'b', role: 'tester', action: 'next' },
        ]),
      );
      expect(report.steps[0]).toMatchObject({ status: 'no-answer', approvals: { tester: 'no-answer' } });
      expect(report.steps[1]).toMatchObject({ id: 'b', status: 'skipped', error: 'Not run' });
      expect(report.status).toBe('no-answer');
    });

    it('still records a Decline as declined', async () => {
      const report = await runPackage(
        withRoles({ tester: role(full({ ask: async () => 'declined' })) }, [
          { id: 'a', role: 'tester', action: 'x', approval: 'both' },
        ]),
      );
      expect(report.steps[0]).toMatchObject({ status: 'declined', approvals: { tester: 'declined' } });
      expect(report.status).toBe('declined');
    });

    it('fails, not declines, a step whose approval ask throws', async () => {
      const acts: string[] = [];
      const dev = full({ ask: async () => 'allowed' }, async (a) => (acts.push(a), ok()));
      const tst = full({
        ask: async () => {
          throw new Error('No reply from T.');
        },
      });
      const report = await runPackage(
        withRoles({ dev: role(dev), t: role(tst) }, [{ id: 'a', role: 'dev', action: 'risky', approval: 'both' }]),
      );
      expect(acts).toEqual([]);
      expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'No reply from T.' });
      expect(report.status).toBe('failed');
    });

    it('names a step’s approvers by its approval setting, whatever role owns it', () => {
      const p: TestPackage = {
        format: 'f/1',
        id: 'p',
        title: 'P',
        roles: { host: { who: 'developer' }, member: { who: 'tester' } },
        logs: [],
        steps: [],
      };
      const step = (approval?: TestStep['approval']): TestStep => ({ id: 's', role: 'host', action: 'go', ...(approval ? { approval } : {}) });
      expect(stepApprovers(p, step('both'))).toEqual(['host', 'member']);
      expect(stepApprovers(p, step('tester'))).toEqual(['member']);
      expect(stepApprovers(p, step('host'))).toEqual(['host']);
      expect(stepApprovers(p, step('none'))).toEqual([]);
      expect(stepApprovers(p, step())).toEqual([]);
    });

    it('does not ask for approval none', async () => {
      const ask = vi.fn(async () => 'declined');
      const report = await runPackage(
        withRoles({ dev: role(full({ ask })) }, [{ id: 'a', role: 'dev', action: 'x', approval: 'none' }]),
      );
      expect(ask).not.toHaveBeenCalled();
      expect(report.steps[0].status).toBe('passed');
    });

    it('refuses a package with an agent step before any executor call', async () => {
      const act = vi.fn(async () => ok());
      const o = options([{ id: 'g', role: 'dev', agent: { instruction: 'do', tools: [] } }], act, { statusAction: 'status' });
      await expect(runPackage(o)).rejects.toThrow('Agent steps need guest agents (test runs T5).');
      expect(act).not.toHaveBeenCalled();
    });
  });

  describe('supervised steps and cleanup order', () => {
    const NOT_SEEN_LABEL = 'I didn’t see it';
    type Answers = Partial<Record<CardAsk['kind'], string | null>>;
    /** Records every call as `act|ask <name or kind> (<role>)` and answers asks by card kind. */
    function recorder(log: string[], role: string, answers: Answers = {}, fail: string[] = []): RoleExecutor {
      return {
        ...executor(async (name) => {
          log.push(`${name} (${role})`);
          return fail.includes(name) ? { ok: false, error: 'boom' } : ok();
        }),
        ask: async (card) => {
          log.push(`ask ${card.kind} (${role})`);
          return answers[card.kind] ?? null;
        },
      };
    }
    function twoRoles(
      steps: TestStep[],
      host: RoleExecutor,
      member: RoleExecutor,
      extra: Partial<RunOptions> = {},
    ): RunOptions {
      return {
        ...options(steps, async () => ok()),
        pkg: { ...pkg(steps), roles: { host: { who: 'developer' }, member: { who: 'tester' } } },
        roles: { host: { identity: 'h', name: 'H', executor: host }, member: { identity: 'm', name: 'M', executor: member } },
        ...extra,
      };
    }
    const ready: TestStep = { id: 'r', role: 'member', ready: { where: 'Open the chat', watch: 'Messages move' } };
    const question: TestStep = {
      id: 'q',
      role: 'member',
      human: { ask: 'Did they move?', answers: [{ label: 'No', means: 'The messages stayed where they were.' }, 'Yes'], pass: 'Yes', after: 'r' },
    };

    it('ready then human: Ready asks the question with the extra answer and meanings', async () => {
      const cards: CardAsk[] = [];
      const member: RoleExecutor = {
        ...executor(async () => ok()),
        ask: async (card) => (cards.push(card), card.kind === 'ready' ? 'ready' : 'Yes'),
      };
      const report = await runPackage(twoRoles([ready, question], recorder([], 'host'), member));
      expect(cards[0]).toEqual({
        kind: 'ready',
        step: 'r',
        where: 'Open the chat',
        watch: 'Messages move',
        questions: [{ step: 'q', ask: 'Did they move?', answers: ['No', 'Yes', NOT_SEEN_LABEL, 'Not sure'] }],
      });
      expect(cards[1]).toMatchObject({ kind: 'question', step: 'q', after: 'r' });
      const ask = cards[1] as Extract<CardAsk, { kind: 'question' }>;
      expect(ask.answers).toEqual(['No', 'Yes', NOT_SEEN_LABEL, 'Not sure']);
      expect(ask.means).toEqual({ No: 'The messages stayed where they were.' });
      expect(report.steps.map((s) => [s.id, s.kind, s.status])).toEqual([
        ['r', 'ready', 'passed'],
        ['q', 'human', 'passed'],
      ]);
      expect(report.status).toBe('passed');
      expect(report.notObserved).toBeUndefined();
    });

    describe('part fields', () => {
      const r1: TestStep = {
        id: 'r1',
        role: 'member',
        ready: { where: 'Chat', watch: 'The card', title: 'One question', do: ['Pick Green'] },
      };
      const q = (id: string, ask: string, extra: Partial<Extract<TestStep, { human: unknown }>['human']> = {}): TestStep => ({
        id,
        role: 'member',
        human: { ask, answers: ['Yes', 'No'], pass: 'Yes', after: 'r1', ...extra },
      });
      function memberRecording(cards: CardAsk[]): RoleExecutor {
        return {
          ...executor(async () => ok({ id: 'C1' })),
          ask: async (card) => (cards.push(card), card.kind === 'ready' ? 'ready' : 'Yes'),
        };
      }

      it('ready card carries title, do and the questions that wait on it', async () => {
        const cards: CardAsk[] = [];
        const q3: TestStep = { id: 'q3', role: 'member', human: { ask: 'Other?', answers: ['Yes'], pass: 'Yes' } };
        await runPackage(twoRoles([r1, q('q1', 'Saw it?'), q('q2', 'Closed?'), q3], recorder([], 'host'), memberRecording(cards)));
        expect(cards[0]).toEqual({
          kind: 'ready',
          step: 'r1',
          where: 'Chat',
          watch: 'The card',
          title: 'One question',
          do: ['Pick Green'],
          questions: [
            { step: 'q1', ask: 'Saw it?', answers: ['Yes', 'No', NOT_SEEN_LABEL, 'Not sure'] },
            { step: 'q2', ask: 'Closed?', answers: ['Yes', 'No', NOT_SEEN_LABEL, 'Not sure'] },
          ],
        });
      });

      it('question card carries after and do', async () => {
        const cards: CardAsk[] = [];
        await runPackage(twoRoles([r1, q('q1', 'Saw it?', { do: ['Press Send'] })], recorder([], 'host'), memberRecording(cards)));
        expect(cards[1]).toMatchObject({ kind: 'question', step: 'q1', after: 'r1', do: ['Press Send'] });
      });

      it('a question preview with an unsaved variable is left out', async () => {
        const cards: CardAsk[] = [];
        const mk: TestStep = { id: 'mk', role: 'member', action: 'mk', save: { chat1: 'id' } };
        const report = await runPackage(
          twoRoles([r1, q('q1', 'Saw it?'), mk, q('q2', 'Saw ${chat1}?')], recorder([], 'host'), memberRecording(cards)),
        );
        const readyCard = cards[0] as Extract<CardAsk, { kind: 'ready' }>;
        expect(readyCard.questions?.map((x) => x.step)).toEqual(['q1']);
        expect(report.steps[0]).toMatchObject({ id: 'r1', status: 'passed' });
      });

      it('onStepStart fires before each step with its kind', async () => {
        const starts: [{ id: string; role: string; kind: string }, number][] = [];
        const reports: StepReport[] = [];
        const order: string[] = [];
        const steps: TestStep[] = [{ id: 'a', role: 'host', action: 'a' }, r1, q('q1', 'Saw it?')];
        await runPackage(
          twoRoles(steps, recorder([], 'host'), memberRecording([]), {
            onStepStart: (step, start) => (starts.push([step, start]), order.push(`start ${step.id}`)),
            onStep: (r) => (reports.push(r), order.push(`done ${r.id}`)),
          }),
        );
        expect(starts.map(([s]) => s)).toEqual([
          { id: 'a', role: 'host', kind: 'action' },
          { id: 'r1', role: 'member', kind: 'ready' },
          { id: 'q1', role: 'member', kind: 'human' },
        ]);
        expect(order).toEqual(['start a', 'done a', 'start r1', 'done r1', 'start q1', 'done q1']);
        for (const [s, start] of starts) {
          expect(start).toBe(1000);
          expect(reports.find((r) => r.id === s.id)?.start).toBe(start);
        }
      });

      it('old packages ask as before', async () => {
        const cards: CardAsk[] = [];
        const plain: TestStep = { id: 'r9', role: 'member', ready: { where: 'Chat', watch: 'The card' } };
        await runPackage(twoRoles([plain], recorder([], 'host'), memberRecording(cards)));
        expect(cards[0]).toEqual({ kind: 'ready', step: 'r9', where: 'Chat', watch: 'The card' });
      });
    });

    it('Not now marks the covered human step not-observed without asking', async () => {
      const ask = vi.fn(async (card: CardAsk) => (card.kind === 'ready' ? 'not-now' : 'Yes'));
      const member: RoleExecutor = { ...executor(async () => ok()), ask };
      const report = await runPackage(twoRoles([ready, question], recorder([], 'host'), member));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(report.steps[0]).toMatchObject({ id: 'r', status: 'not-observed' });
      expect(report.steps[1]).toMatchObject({ id: 'q', status: 'not-observed', error: 'Not watched' });
      expect(report.status).toBe('passed');
      expect(report.notObserved).toBe(2);
    });

    it('a ready card with no answer counts as Not now', async () => {
      const ask = vi.fn(async () => null);
      const member: RoleExecutor = { ...executor(async () => ok()), ask };
      const report = await runPackage(twoRoles([ready, question], recorder([], 'host'), member));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(report.steps.map((s) => s.status)).toEqual(['not-observed', 'not-observed']);
      expect(report.status).toBe('passed');
    });

    it('I didn’t see it records not-observed and the run passes', async () => {
      const member: RoleExecutor = {
        ...executor(async () => ok()),
        ask: async (card) => (card.kind === 'ready' ? 'ready' : NOT_SEEN_LABEL),
      };
      const report = await runPackage(twoRoles([ready, question], recorder([], 'host'), member));
      expect(report.steps[1]).toMatchObject({ id: 'q', status: 'not-observed', answer: NOT_SEEN_LABEL });
      expect(report.status).toBe('passed');
      expect(report.notObserved).toBe(1);
    });

    it('asks an object answer by its label', async () => {
      const cards: CardAsk[] = [];
      const member: RoleExecutor = { ...executor(async () => ok()), ask: async (card) => (cards.push(card), 'Yes') };
      const step: TestStep = {
        id: 'q',
        role: 'member',
        human: { ask: 'Ok?', answers: ['Yes', { label: 'No', means: 'It broke.' }], pass: 'Yes' },
      };
      await runPackage(twoRoles([step], recorder([], 'host'), member));
      expect(cards).toEqual([{ kind: 'question', step: 'q', ask: 'Ok?', answers: ['Yes', 'No', 'Not sure'], means: { No: 'It broke.' } }]);
    });

    it('a ready ask that throws fails the step without halting, and its question is not-observed', async () => {
      const log: string[] = [];
      const member: RoleExecutor = {
        ...recorder(log, 'member'),
        ask: async () => {
          throw new Error('A card is already open.');
        },
      };
      const report = await runPackage(
        twoRoles([ready, question, { id: 'next', role: 'host', action: 'next' }], recorder(log, 'host'), member),
      );
      expect(report.steps.map((s) => [s.id, s.status])).toEqual([
        ['r', 'failed'],
        ['q', 'not-observed'],
        ['next', 'passed'],
      ]);
      expect(report.steps[0].error).toBe('A card is already open.');
      expect(report.status).toBe('failed');
    });

    it('I didn’t see it on a question with no after is an unknown answer and fails', async () => {
      const member: RoleExecutor = { ...executor(async () => ok()), ask: async () => NOT_SEEN_LABEL };
      const step: TestStep = { id: 'q', role: 'member', human: { ask: 'Ok?', answers: ['Yes', 'No'], pass: 'Yes' } };
      const report = await runPackage(twoRoles([step], recorder([], 'host'), member));
      expect(report.steps[0]).toMatchObject({ id: 'q', status: 'failed', answer: NOT_SEEN_LABEL });
      expect(report.notObserved).toBeUndefined();
      expect(report.status).toBe('failed');
    });

    const plainQuestion = (halt?: boolean): TestStep => ({
      id: 'q',
      role: 'member',
      human: { ask: 'Ok?', answers: ['Yes', 'No'], pass: 'Yes' },
      ...(halt !== undefined ? { halt } : {}),
    });

    it('a failed human answer fails the run but later steps run', async () => {
      const log: string[] = [];
      const report = await runPackage(
        twoRoles([plainQuestion(), { id: 'next', role: 'host', action: 'next' }], recorder(log, 'host'), recorder(log, 'member', { question: 'No' })),
      );
      expect(report.steps[0]).toMatchObject({ id: 'q', status: 'failed', answer: 'No' });
      expect(report.steps[1]).toMatchObject({ id: 'next', status: 'passed' });
      expect(report.status).toBe('failed');
    });

    it('a failed human answer with halt stops the run', async () => {
      const log: string[] = [];
      const report = await runPackage(
        twoRoles([plainQuestion(true), { id: 'next', role: 'host', action: 'next' }], recorder(log, 'host'), recorder(log, 'member', { question: 'No' })),
      );
      expect(log).not.toContain('next (host)');
      expect(report.steps[1]).toMatchObject({ id: 'next', status: 'skipped', error: 'Not run' });
      expect(report.status).toBe('failed');
    });

    const cleanupSteps: TestStep[] = [
      { id: 'boom', role: 'host', action: 'boom' },
      { id: 'middle', role: 'host', action: 'middle' },
      { id: 'delete', role: 'host', action: 'circle.delete', always: true },
      { id: 'logs-host', role: 'host', action: 'logs.collect' },
      { id: 'logs-member', role: 'member', action: 'logs.collect' },
    ];

    it('after a halt, log steps run in cleanup before endTesters, then developer always steps', async () => {
      const log: string[] = [];
      const endTesters = vi.fn(async () => {
        log.push('endTesters');
      });
      const report = await runPackage(
        twoRoles(cleanupSteps, recorder(log, 'host', {}, ['boom']), recorder(log, 'member'), { logsAction: 'logs.collect', endTesters }),
      );
      expect(log).toEqual(['boom (host)', 'logs.collect (host)', 'logs.collect (member)', 'endTesters', 'circle.delete (host)']);
      expect(endTesters).toHaveBeenCalledTimes(1);
      expect(report.steps.map((s) => [s.id, s.status, s.error])).toEqual([
        ['boom', 'failed', 'boom'],
        ['middle', 'skipped', 'Not run'],
        ['logs-host', 'passed', undefined],
        ['logs-member', 'passed', undefined],
        ['delete', 'passed', undefined],
      ]);
      expect(report.status).toBe('failed');
    });

    it('runs tester always steps before endTesters', async () => {
      const log: string[] = [];
      const steps: TestStep[] = [
        { id: 'boom', role: 'host', action: 'boom' },
        { id: 'delete', role: 'host', action: 'circle.delete', always: true },
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
      ];
      await runPackage(
        twoRoles(steps, recorder(log, 'host', {}, ['boom']), recorder(log, 'member'), {
          endTesters: async () => {
            log.push('endTesters');
          },
        }),
      );
      expect(log).toEqual(['boom (host)', 'circle.leave (member)', 'endTesters', 'circle.delete (host)']);
    });

    it('after the developer’s stop before any log step, the developer’s log steps run and the tester’s are skipped', async () => {
      const abort = new AbortController();
      const log: string[] = [];
      const host: RoleExecutor = {
        ...recorder(log, 'host'),
        act: async (name) => {
          log.push(`${name} (host)`);
          if (name === 'boom') abort.abort();
          return name === 'logs.collect' ? ok({ bundles: [{ from: 'host' }] }) : ok();
        },
      };
      const endTesters = vi.fn(async () => {
        log.push('endTesters');
      });
      const report = await runPackage(
        twoRoles(cleanupSteps, host, recorder(log, 'member'), { logsAction: 'logs.collect', endTesters, signal: abort.signal }),
      );
      expect(log).toEqual(['boom (host)', 'logs.collect (host)', 'endTesters', 'circle.delete (host)']);
      expect(endTesters).toHaveBeenCalledTimes(1);
      expect(report.steps.filter((s) => s.id.startsWith('logs')).map((s) => [s.id, s.status, s.error])).toEqual([
        ['logs-member', 'skipped', 'Not run'],
        ['logs-host', 'passed', undefined],
      ]);
      expect(report.logs).toEqual({ host: [{ from: 'host' }] });
      expect(report.status).toBe('stopped');
    });

    it('after a tester’s Mac stops the run mid-step, the developer’s pending log steps run in cleanup order', async () => {
      const clock = fakeClock();
      const abort = new AbortController();
      const log: string[] = [];
      const host: RoleExecutor = {
        ...recorder(log, 'host'),
        act: async (name, args) => {
          log.push(`${name} (host)`);
          return name === 'logs.collect' ? ok({ bundles: [{ step: args.tag }] }) : ok();
        },
      };
      // The conductor halts when the tester's Mac misses its presence checks, which aborts the
      // run while that tester's step is still waiting; the step then fails as stopped.
      const member: RoleExecutor = {
        ...recorder(log, 'member'),
        act: (name) => {
          log.push(`${name} (member)`);
          if (name !== 'call.start') return Promise.resolve(ok());
          return new Promise<ExecResult>((resolve) => {
            abort.signal.addEventListener('abort', () => resolve({ ok: false, error: 'Stopped' }), { once: true });
            void clock.sleep(60_000, new AbortController().signal).then(() => abort.abort());
          });
        },
      };
      const steps: TestStep[] = [
        { id: 'make', role: 'host', action: 'circle.create' },
        { id: 'logs-host-a1', role: 'host', action: 'logs.collect', args: { tag: 'a1' } },
        { id: 'call', role: 'member', action: 'call.start', timeout: '120s' },
        { id: 'logs-host-a2', role: 'host', action: 'logs.collect', args: { tag: 'a2' } },
        { id: 'logs-member-a2', role: 'member', action: 'logs.collect' },
        { id: 'second', role: 'host', action: 'call.again' },
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
        { id: 'logs-left', role: 'member', action: 'logs.collect', always: true },
        { id: 'logs-host-gone', role: 'host', action: 'logs.collect', always: true, args: { tag: 'gone' } },
        { id: 'delete', role: 'host', action: 'circle.delete', always: true },
        { id: 'logs-host', role: 'host', action: 'logs.collect', args: { tag: 'end' } },
        { id: 'logs-member', role: 'member', action: 'logs.collect' },
      ];
      const running = runPackage(
        twoRoles(steps, host, member, {
          clock,
          logsAction: 'logs.collect',
          endTesters: async () => {
            log.push('endTesters');
          },
          signal: abort.signal,
        }),
      );
      await flush();
      expect(log).toEqual(['circle.create (host)', 'logs.collect (host)', 'call.start (member)']);
      clock.advance(60_000);
      const report = await running;
      expect(log).toEqual([
        'circle.create (host)',
        'logs.collect (host)',
        'call.start (member)',
        // Cleanup: the early developer log step, tester always steps, the trailing developer log
        // step, endTesters, then developer always steps with their log step in package order.
        'logs.collect (host)',
        'circle.leave (member)',
        'logs.collect (host)',
        'endTesters',
        'logs.collect (host)',
        'circle.delete (host)',
      ]);
      expect(report.steps.map((s) => [s.id, s.status])).toEqual([
        ['make', 'passed'],
        ['logs-host-a1', 'passed'],
        ['call', 'failed'],
        ['logs-member-a2', 'skipped'],
        ['second', 'skipped'],
        ['logs-left', 'skipped'],
        ['logs-member', 'skipped'],
        ['logs-host-a2', 'passed'],
        ['leave', 'passed'],
        ['logs-host', 'passed'],
        ['logs-host-gone', 'passed'],
        ['delete', 'passed'],
      ]);
      expect(report.logs).toEqual({ host: [{ step: 'a1' }, { step: 'a2' }, { step: 'end' }, { step: 'gone' }] });
      expect(report.status).toBe('stopped');
    });

    describe('developer checks after a tester halt', () => {
      /** A developer whose queries, observes, acts and cards are all logged; `match` decides each query's answer. */
      function host(log: string[], match: (name: string) => boolean = () => true): RoleExecutor {
        return {
          act: async (name) => {
            log.push(`${name} (host)`);
            return name === 'logs.collect' ? ok({ bundles: [{ from: 'host' }] }) : name === 'circle.create' ? ok({ id: 'C1' }) : ok();
          },
          query: async (name) => {
            log.push(`query ${name} (host)`);
            return ok({ registered: !match(name) });
          },
          observe: async () => {
            log.push('observe (host)');
            return { events: [{ seq: 1, kind: 'call.ended', data: {} }], next: 1 };
          },
          ask: async (card) => {
            log.push(`ask ${card.kind} (host)`);
            return 'Yes';
          },
        };
      }
      /** A tester whose `call.start` holds until the run aborts. */
      function member(log: string[], halt: AbortController): RoleExecutor {
        return {
          ...recorder(log, 'member'),
          act: (name) => {
            log.push(`${name} (member)`);
            if (name !== 'call.start') return Promise.resolve(ok());
            return new Promise<ExecResult>((resolve) => {
              halt.signal.addEventListener('abort', () => resolve({ ok: false, error: 'Stopped' }), { once: true });
            });
          },
          query: async (name) => {
            log.push(`query ${name} (member)`);
            return ok();
          },
        };
      }
      const unregistered = (id: string, extra: Partial<TestStep> = {}, args: Record<string, unknown> = { circle: '${circle}' }): TestStep =>
        ({ id, role: 'host', expect: { state: 'service.registration', args, match: { registered: false }, within: '10s' }, ...extra }) as TestStep;
      const steps: TestStep[] = [
        { id: 'make', role: 'host', action: 'circle.create', save: { circle: 'id' } },
        { id: 'call', role: 'member', action: 'call.start', timeout: '120s' },
        unregistered('unregistered'),
        { id: 'logs-a', role: 'host', action: 'logs.collect' },
        { id: 'poke', role: 'host', action: 'poke' },
        { id: 'ask', role: 'host', human: { ask: 'Did it?', answers: ['Yes', 'No'], pass: 'Yes' } },
        { id: 'ended', role: 'host', expect: { event: 'call.ended', match: {}, within: '10s' } },
        unregistered('missing', {}, { circle: '${never}' }),
        { id: 'member-check', role: 'member', expect: { state: 'service.registration', args: {}, match: {}, within: '10s' } },
        unregistered('approved', { approval: 'host', why: 'Asks first' }),
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
        { id: 'delete', role: 'host', action: 'circle.delete', always: true },
      ];
      const halted = async (stop: AbortController, halt: AbortController, log: string[], hostExec = host(log)) => {
        const clock = fakeClock();
        const running = runPackage(
          twoRoles(steps, hostExec, member(log, halt), {
            clock,
            logsAction: 'logs.collect',
            endTesters: async () => {
              log.push('endTesters');
            },
            signal: halt.signal,
            stopSignal: stop.signal,
          }),
        );
        await flush();
        return { clock, running };
      };

      it('runs the developer’s pending expect steps in package order, and skips actions, cards and tester steps', async () => {
        const log: string[] = [];
        const stop = new AbortController();
        const halt = new AbortController();
        const { running } = await halted(stop, halt, log);
        halt.abort();
        const report = await running;
        expect(log).toEqual([
          'circle.create (host)',
          'call.start (member)',
          'query service.registration (host)',
          'logs.collect (host)',
          'observe (host)',
          'circle.leave (member)',
          'endTesters',
          'circle.delete (host)',
        ]);
        const by = Object.fromEntries(report.steps.map((s) => [s.id, [s.status, s.error]]));
        expect(by).toEqual({
          make: ['passed', undefined],
          call: ['failed', 'Stopped'],
          unregistered: ['passed', undefined],
          'logs-a': ['passed', undefined],
          poke: ['skipped', 'Not run'],
          ask: ['skipped', 'Not run'],
          ended: ['passed', undefined],
          missing: ['skipped', 'missing ${never}'],
          'member-check': ['skipped', 'Not run'],
          approved: ['skipped', 'Not run'],
          leave: ['passed', undefined],
          delete: ['passed', undefined],
        });
        expect(report.status).toBe('stopped');
      });

      it('runs none of them after the developer’s own stop', async () => {
        const log: string[] = [];
        const stop = new AbortController();
        const halt = new AbortController();
        const { running } = await halted(stop, halt, log);
        stop.abort();
        halt.abort();
        const report = await running;
        expect(log).toEqual(['circle.create (host)', 'call.start (member)', 'logs.collect (host)', 'circle.leave (member)', 'endTesters', 'circle.delete (host)']);
        expect(report.steps.find((s) => s.id === 'unregistered')).toMatchObject({ status: 'skipped', error: 'Not run' });
        expect(report.steps.find((s) => s.id === 'ended')).toMatchObject({ status: 'skipped', error: 'Not run' });
      });

      it('runs none of them when the caller gives no stop signal', async () => {
        const log: string[] = [];
        const halt = new AbortController();
        const running = runPackage(
          twoRoles(steps, host(log), member(log, halt), { clock: fakeClock(), logsAction: 'logs.collect', signal: halt.signal }),
        );
        await flush();
        halt.abort();
        const report = await running;
        expect(log).not.toContain('query service.registration (host)');
        expect(report.steps.find((s) => s.id === 'unregistered')).toMatchObject({ status: 'skipped', error: 'Not run' });
      });

      it('a stop during the checks ends the one running, skips the rest and still cleans up', async () => {
        const log: string[] = [];
        const stop = new AbortController();
        const halt = new AbortController();
        // The registration never clears, so the first check polls until the stop.
        const { clock, running } = await halted(stop, halt, log, host(log, () => false));
        halt.abort();
        await flush();
        clock.advance(3_000);
        await flush();
        stop.abort();
        const report = await running;
        expect(log.filter((l) => l === 'query service.registration (host)').length).toBeGreaterThan(1);
        expect(log).not.toContain('observe (host)');
        expect(log.slice(-3)).toEqual(['circle.leave (member)', 'endTesters', 'circle.delete (host)']);
        const by = Object.fromEntries(report.steps.map((s) => [s.id, [s.status, s.error]]));
        expect(by.unregistered).toEqual(['failed', 'Stopped']);
        expect(by['logs-a']).toEqual(['passed', undefined]);
        expect(by.ended).toEqual(['skipped', 'Not run']);
        expect(report.status).toBe('stopped');
      });
    });

    it('runs developer always steps when endTesters throws', async () => {
      const log: string[] = [];
      const report = await runPackage(
        twoRoles([cleanupSteps[0], cleanupSteps[2]], recorder(log, 'host', {}, ['boom']), recorder(log, 'member'), {
          endTesters: async () => {
            throw new Error('gone');
          },
        }),
      );
      expect(log).toEqual(['boom (host)', 'circle.delete (host)']);
      expect(report.steps[1]).toMatchObject({ id: 'delete', status: 'passed' });
    });

    it('reads tester end status before endTesters and developer end status after developer always steps', async () => {
      const log: string[] = [];
      const steps: TestStep[] = [
        { id: 'boom', role: 'host', action: 'boom' },
        { id: 'delete', role: 'host', action: 'circle.delete', always: true },
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
      ];
      const report = await runPackage(
        twoRoles(steps, recorder(log, 'host', {}, ['boom']), recorder(log, 'member'), {
          statusAction: 'status',
          endTesters: async () => {
            log.push('endTesters');
          },
        }),
      );
      expect(log).toEqual([
        'status (host)',
        'status (member)',
        'boom (host)',
        'circle.leave (member)',
        'status (member)',
        'endTesters',
        'circle.delete (host)',
        'status (host)',
      ]);
      expect(report.appStatus).toEqual({ host: { start: {}, end: {} }, member: { start: {}, end: {} } });
    });

    it('a clean run calls endTesters once, after the last step', async () => {
      const log: string[] = [];
      const endTesters = vi.fn(async () => {
        log.push('endTesters');
      });
      const report = await runPackage(
        twoRoles(cleanupSteps.slice(1), recorder(log, 'host'), recorder(log, 'member'), { logsAction: 'logs.collect', endTesters }),
      );
      expect(log).toEqual(['middle (host)', 'logs.collect (host)', 'logs.collect (member)', 'endTesters', 'circle.delete (host)']);
      expect(endTesters).toHaveBeenCalledTimes(1);
      expect(report.status).toBe('passed');
      expect(report.steps.map((s) => s.id)).toEqual(['middle', 'logs-host', 'logs-member', 'delete']);
    });

    it('runs trailing log steps after tester always steps', async () => {
      const log: string[] = [];
      const steps: TestStep[] = [
        { id: 'make', role: 'host', action: 'circle.create' },
        { id: 'delete', role: 'host', action: 'circle.delete', always: true },
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
        { id: 'logs-host', role: 'host', action: 'logs.collect' },
        { id: 'logs-member', role: 'member', action: 'logs.collect' },
      ];
      await runPackage(
        twoRoles(steps, recorder(log, 'host'), recorder(log, 'member'), {
          logsAction: 'logs.collect',
          endTesters: async () => {
            log.push('endTesters');
          },
        }),
      );
      expect(log).toEqual([
        'circle.create (host)',
        'circle.leave (member)',
        'logs.collect (host)',
        'logs.collect (member)',
        'endTesters',
        'circle.delete (host)',
      ]);
    });

    it('after a halt before trailing log steps: early logs, tester always, trailing logs, endTesters, developer always', async () => {
      const log: string[] = [];
      const steps: TestStep[] = [
        { id: 'boom', role: 'host', action: 'boom' },
        { id: 'logs-early', role: 'member', action: 'logs.collect' },
        { id: 'next', role: 'host', action: 'next' },
        { id: 'delete', role: 'host', action: 'circle.delete', always: true },
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
        { id: 'logs-host', role: 'host', action: 'logs.collect' },
        { id: 'logs-member', role: 'member', action: 'logs.collect' },
      ];
      const report = await runPackage(
        twoRoles(steps, recorder(log, 'host', {}, ['boom']), recorder(log, 'member'), {
          logsAction: 'logs.collect',
          endTesters: async () => {
            log.push('endTesters');
          },
        }),
      );
      expect(log).toEqual([
        'boom (host)',
        'logs.collect (member)',
        'circle.leave (member)',
        'logs.collect (host)',
        'logs.collect (member)',
        'endTesters',
        'circle.delete (host)',
      ]);
      expect(report.steps.map((s) => s.id)).toEqual(['boom', 'next', 'logs-early', 'leave', 'logs-host', 'logs-member', 'delete']);
    });

    it('runs a mid-run log step in place', async () => {
      const log: string[] = [];
      const steps: TestStep[] = [
        { id: 'make', role: 'host', action: 'circle.create' },
        { id: 'logs-host', role: 'host', action: 'logs.collect' },
        { id: 'next', role: 'host', action: 'next' },
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
      ];
      await runPackage(twoRoles(steps, recorder(log, 'host'), recorder(log, 'member'), { logsAction: 'logs.collect' }));
      expect(log).toEqual(['circle.create (host)', 'logs.collect (host)', 'next (host)', 'circle.leave (member)']);
    });

    it('on a clean run, tester always steps run before endTesters and developer ones after', async () => {
      const log: string[] = [];
      const steps: TestStep[] = [
        { id: 'delete', role: 'host', action: 'circle.delete', always: true },
        { id: 'leave', role: 'member', action: 'circle.leave', always: true },
        { id: 'make', role: 'host', action: 'circle.create' },
      ];
      const report = await runPackage(
        twoRoles(steps, recorder(log, 'host'), recorder(log, 'member'), {
          endTesters: async () => {
            log.push('endTesters');
          },
        }),
      );
      expect(log).toEqual(['circle.create (host)', 'circle.leave (member)', 'endTesters', 'circle.delete (host)']);
      expect(report.status).toBe('passed');
    });

    const leaveThenLogs: TestStep[] = [
      { id: 'make', role: 'host', action: 'circle.create' },
      { id: 'logs-member', role: 'member', action: 'logs.collect' },
      { id: 'leave', role: 'member', action: 'circle.leave', always: true },
      { id: 'logs-left', role: 'member', action: 'logs.collect', always: true },
      { id: 'delete', role: 'host', action: 'circle.delete', always: true },
    ];

    it('an always log step runs after the always steps before it, ahead of the trailing log steps and endTesters', async () => {
      const log: string[] = [];
      const endTesters = async (): Promise<void> => {
        log.push('endTesters');
      };
      const report = await runPackage(
        twoRoles(leaveThenLogs, recorder(log, 'host'), recorder(log, 'member'), { logsAction: 'logs.collect', endTesters }),
      );
      expect(log).toEqual([
        'circle.create (host)',
        'circle.leave (member)',
        'logs.collect (member)',
        'logs.collect (member)',
        'endTesters',
        'circle.delete (host)',
      ]);
      // logs-member is a trailing log step, so it runs after the tester always steps.
      expect(report.steps.map((s) => s.id)).toEqual(['make', 'leave', 'logs-left', 'logs-member', 'delete']);
      expect(report.status).toBe('passed');
    });

    it('runs an always log step among the tester always steps and the trailing log steps after them', async () => {
      const log: string[] = [];
      const steps: TestStep[] = [
        ...leaveThenLogs,
        { id: 'logs-host', role: 'host', action: 'logs.collect' },
      ];
      const report = await runPackage(
        twoRoles(steps, recorder(log, 'host'), recorder(log, 'member'), {
          logsAction: 'logs.collect',
          endTesters: async () => {
            log.push('endTesters');
          },
        }),
      );
      expect(log).toEqual([
        'circle.create (host)',
        'circle.leave (member)',
        'logs.collect (member)',
        'logs.collect (member)',
        'logs.collect (host)',
        'endTesters',
        'circle.delete (host)',
      ]);
      expect(report.steps.map((s) => s.id)).toEqual(['make', 'leave', 'logs-left', 'logs-member', 'logs-host', 'delete']);
    });

    it('after an abort, a tester’s always log step is not run', async () => {
      const abort = new AbortController();
      const log: string[] = [];
      const host: RoleExecutor = {
        ...recorder(log, 'host'),
        act: async (name) => {
          log.push(`${name} (host)`);
          abort.abort();
          return ok();
        },
      };
      const report = await runPackage(
        twoRoles(leaveThenLogs, host, recorder(log, 'member'), { logsAction: 'logs.collect', signal: abort.signal }),
      );
      expect(log).toEqual(['circle.create (host)', 'circle.leave (member)', 'circle.delete (host)']);
      expect(report.steps.find((s) => s.id === 'logs-left')).toMatchObject({ status: 'skipped', error: 'Not run' });
    });
  });

  describe('refused steps', () => {
    const step = (extra: Partial<TestStep> = {}): TestStep => ({ id: 'r', role: 'dev', action: 'demote', refused: 'last-admin', ...extra }) as TestStep;

    it('refused step passes on the named code', async () => {
      const report = await runPackage(options([step()], async () => ({ ok: false, error: 'x', code: 'last-admin' })));
      expect(report.steps[0]).toMatchObject({ status: 'passed', observed: { code: 'last-admin', error: 'x' } });
      expect(report.status).toBe('passed');
    });

    it('refused step fails on another code', async () => {
      const report = await runPackage(options([step()], async () => ({ ok: false, error: 'y', code: 'not-admin' })));
      expect(report.steps[0]).toMatchObject({ status: 'failed', observed: { code: 'not-admin', error: 'y' } });
    });

    it('refused step fails when the action succeeds', async () => {
      const report = await runPackage(options([step()], async () => ok({ done: true })));
      expect(report.steps[0]).toMatchObject({ status: 'failed', observed: { done: true } });
      expect(report.status).toBe('failed');
    });

    it('refused step fails with no code', async () => {
      const report = await runPackage(options([step()], async () => ({ ok: false, error: 'boom' })));
      expect(report.steps[0]).toMatchObject({ status: 'failed', observed: { error: 'boom' } });
      expect(report.steps[0].observed).not.toHaveProperty('code');
    });

    it('a failed action keeps its code in the report', async () => {
      const report = await runPackage(
        options([{ id: 'a', role: 'dev', action: 'a' }], async () => ({ ok: false, error: 'nope', code: 'no-such-circle' })),
      );
      expect(report.steps[0]).toMatchObject({ status: 'failed', error: 'nope', observed: { code: 'no-such-circle' } });
    });
  });

  describe('hold on state expects', () => {
    const holdStep = (hold: string, within: string): TestStep => ({
      id: 'h',
      role: 'dev',
      expect: { state: 'flag', args: {}, match: { on: true }, within, hold },
    });
    /** Runs the step, advancing the clock one poll at a time; returns the clock time it settled at and the report. */
    async function drive(answers: boolean[], hold: string, within: string, maxPolls = 40) {
      const clock = fakeClock();
      let calls = 0;
      const query: RoleExecutor['query'] = async () => {
        const on = answers[Math.min(calls, answers.length - 1)];
        calls += 1;
        return ok({ on });
      };
      let done = false;
      const pending = runPackage(
        options([holdStep(hold, within)], async () => ok(), {
          clock,
          pollMs: 1000,
          roles: { dev: { identity: 'i', name: 'N', executor: executor(async () => ok(), query) } },
        }),
      ).then((r) => {
        done = true;
        return r;
      });
      const started = clock.now();
      let polls = 0;
      await flush();
      while (!done && polls < maxPolls) {
        clock.advance(1000);
        polls += 1;
        await flush();
      }
      const report = await pending;
      return { report, elapsed: clock.now() - started };
    }

    it('hold passes after the match holds that long', async () => {
      const { report, elapsed } = await drive([true], '20s', '60s');
      expect(report.steps[0].status).toBe('passed');
      expect(elapsed).toBe(20_000);
    });

    it('hold restarts after a mismatch', async () => {
      // Polls at 0 s and 1 s match, 2 s doesn't, then matches from 3 s: the run restarts at 3 s.
      const { report, elapsed } = await drive([true, true, false, true], '5s', '60s');
      expect(report.steps[0].status).toBe('passed');
      expect(elapsed).toBe(8_000);
    });

    it('hold fails when the state keeps flipping until within runs out', async () => {
      const flip = [true, true, true, false, true, true, true, false, true, true, true, false];
      const { report } = await drive(flip, '5s', '12s');
      expect(report.steps[0].status).toBe('failed');
      expect(report.steps[0].observed).toEqual({ on: false });
    });
  });

  it('stamps start and duration from the clock', async () => {
    const clock = fakeClock();
    const report = await runPackage(
      options([{ id: 'a', role: 'dev', action: 'a' }], async () => {
        clock.advance(250);
        return ok();
      }, { clock }),
    );
    expect(report.steps[0]).toMatchObject({ start: 1000, duration: 250 });
    expect(report).toMatchObject({ start: 1000, stop: 1250 });
  });
});

describe('runPackage checkpoints and resume', () => {
  const step = (id: string, extra: Partial<TestStep> = {}): TestStep => ({ id, role: 'dev', action: id, ...extra }) as TestStep;
  const relaunch = step('quit-now', { action: 'app.relaunch', args: { end: 'quit' } } as Partial<TestStep>);
  const base = { relaunchAction: 'app.relaunch' };

  /** A checkpoint as a first process leaves it just before `ending`, built by running one. */
  async function firstProcess(steps: TestStep[], extra: Partial<RunOptions> = {}): Promise<RunCheckpoint[]> {
    const saved: RunCheckpoint[] = [];
    await runPackage(
      options(steps, async () => ok({ id: 'C1' }), {
        ...base,
        onCheckpoint: (c) => void saved.push(c),
        ...extra,
      }),
    );
    return saved;
  }

  it('onCheckpoint is called after every main-loop step with next, vars and the report so far', async () => {
    const saved: RunCheckpoint[] = [];
    await runPackage(
      options([make, step('b'), step('c')], async () => ok({ id: 'C9' }), { onCheckpoint: (c) => void saved.push(c) }),
    );
    expect(saved.map((c) => c.next)).toEqual([1, 2, 3]);
    expect(saved[0].vars).toMatchObject({ run: 'r1', circle: 'C9' });
    expect(saved[1].report.steps.map((s) => s.id)).toEqual(['make', 'b']);
    expect(saved[0].report.steps).toHaveLength(1);
    expect(saved[0].ran).toEqual(['make']);
  });

  it('before a relaunch step the checkpoint carries ending, then the act runs, and a passing act leaves that checkpoint on file', async () => {
    const order: string[] = [];
    await runPackage(
      options(
        [step('a'), relaunch],
        async (name) => {
          order.push(`act:${name}`);
          return ok();
        },
        {
          ...base,
          onCheckpoint: (c) => void order.push(`cp:${c.next}:${c.ending ?? '-'}`),
        },
      ),
    );
    expect(order).toEqual(['act:a', 'cp:1:-', 'cp:1:quit-now', 'act:app.relaunch']);
  });

  it('a resume whose checkpoint ends at a step the package lacks throws', async () => {
    const [, atEnd] = await firstProcess([make, relaunch, step('after'), cleanup]);
    await expect(
      runPackage(
        options([make, step('after'), cleanup], async () => ok(), {
          ...base,
          resume: { checkpoint: atEnd, ended: { status: 'passed' } },
        }),
      ),
    ).rejects.toThrow(/quit-now/);
  });

  it('resume skips the steps before next, records the relaunch step from ended and continues', async () => {
    const [, atEnd] = await firstProcess([make, relaunch, step('after'), cleanup]);
    expect(atEnd.ending).toBe('quit-now');
    const acts: string[] = [];
    let statusQueries = 0;
    const clock = fakeClock();
    const relaunchRecord = { step: 'quit-now', end: 'quit' as const, endedAt: 1100, backAt: 6100, downMs: 5000 };
    const report = await runPackage(
      options(
        [make, relaunch, step('after'), cleanup],
        async (name, args) => {
          if (name === 'status') statusQueries++;
          else acts.push(`${name}:${JSON.stringify(args)}`);
          return ok();
        },
        {
          ...base,
          clock,
          statusAction: 'status',
          resume: {
            checkpoint: atEnd,
            ended: { status: 'passed', observed: { end: 'quit', downMs: 5000 }, relaunch: relaunchRecord },
          },
        },
      ),
    );
    expect(acts).toEqual(['after:{}', 'drop:{"circle":"C1"}']);
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['make', 'passed'],
      ['quit-now', 'passed'],
      ['after', 'passed'],
      ['drop', 'passed'],
    ]);
    expect(report.steps[1]).toMatchObject({ observed: { end: 'quit', downMs: 5000 }, start: 6100, duration: 0 });
    expect(report.relaunches).toEqual([relaunchRecord]);
    // Only the end status is taken again; the start status came from the first process.
    expect(statusQueries).toBe(1);
    expect(report.status).toBe('passed');
  });

  it('resume keeps vars, skippingFrom, halted and the cleanup pass', async () => {
    const steps = [step('x'), step('part2', { skipPart: true } as Partial<TestStep>), step('y'), step('z'), cleanup];
    const first = (await firstProcess(steps))[1];
    const acts: string[] = [];
    const run = (checkpoint: RunCheckpoint) =>
      runPackage(
        options(steps, async (name) => (acts.push(name), ok()), {
          resume: { checkpoint, ended: { status: 'passed' } },
        }),
      );
    // skippingFrom: steps until the next ready are skipped.
    const skipping = await run({ ...first, next: 2, skippingFrom: 'part2', vars: { run: 'r1', circle: 'C7' } });
    expect(skipping.steps.slice(-3).map((s) => [s.id, s.status, s.error])).toEqual([
      ['y', 'skipped', 'Skipped: part2 failed'],
      ['z', 'skipped', 'Skipped: part2 failed'],
      ['drop', 'passed', undefined],
    ]);
    expect(acts).toEqual(['drop']);
    // halted: only always steps run, and the saved variable resolves.
    acts.length = 0;
    const halted = await run({ ...first, next: 2, halted: true, vars: { run: 'r1', circle: 'C7' } });
    expect(acts).toEqual(['drop']);
    expect(halted.steps.map((s) => s.id)).toEqual(['x', 'part2', 'y', 'z', 'drop']);
    expect(halted.steps.find((s) => s.id === 'y')).toMatchObject({ status: 'skipped', error: 'Not run' });
  });

  it('resume with an aborted signal runs only the cleanup pass and reports stopped', async () => {
    const steps = [make, relaunch, step('after'), cleanup];
    const [, atEnd] = await firstProcess(steps);
    const acts: string[] = [];
    const stop = new AbortController();
    stop.abort();
    const report = await runPackage(
      options(steps, async (name) => (acts.push(name), ok()), {
        ...base,
        signal: stop.signal,
        resume: { checkpoint: atEnd, ended: { status: 'passed' } },
      }),
    );
    expect(acts).toEqual(['drop']);
    expect(report.status).toBe('stopped');
    expect(report.steps.find((s) => s.id === 'after')).toMatchObject({ status: 'skipped' });
  });

  it('a relaunch step whose act fails is recorded like any failed action and the next checkpoint has no ending', async () => {
    const saved: RunCheckpoint[] = [];
    const report = await runPackage(
      options(
        [step('a'), relaunch, step('b')],
        async (name) => (name === 'app.relaunch' ? { ok: false, error: 'no relauncher' } : ok()),
        { ...base, onCheckpoint: (c) => void saved.push(c) },
      ),
    );
    expect(report.steps[1]).toMatchObject({ id: 'quit-now', status: 'failed', error: 'no relauncher' });
    expect(saved.at(-1)?.ending).toBeUndefined();
    expect(saved.at(-1)?.next).toBe(2);
  });

  it('a throwing onCheckpoint before a relaunch fails the step, halts, and the app is not ended', async () => {
    const acts: string[] = [];
    const report = await runPackage(
      options([relaunch, step('b')], async (name) => (acts.push(name), ok()), {
        ...base,
        onCheckpoint: (c) => {
          if (c.ending !== undefined) throw new Error('disk full');
        },
      }),
    );
    expect(acts).toEqual([]);
    expect(report.steps[0]).toMatchObject({ id: 'quit-now', status: 'failed', error: 'Couldn’t save the run: disk full' });
    expect(report.status).toBe('failed');
  });

  it('without onCheckpoint the runner behaves as today', async () => {
    const report = await runPackage(options([step('a'), relaunch], async () => ok(), base));
    expect(report.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
    expect(report.relaunches).toBeUndefined();
  });
});
