import { createLockTable, createRuns, type Runs, type RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { crashMatrix, type EffectLedger } from 'durable-runs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalogEntry } from '../../../../shared/providerCatalog';
import type { SignupReport } from '../../../../shared/providerSignupRuns';
import type { SignupConnectOutcome } from '../../../../shared/types/hermesChat';
import type { TakeAndSaveResult } from '../connectCapture';
import {
  SIGNUP_RUN,
  SIGNUP_RUN_DEDUPE,
  signupDefinition,
  signupResource,
  type SignupEvent,
  type SignupRunDeps,
  type SignupRunInput,
} from '../signupRunKind';

const REPORT_ID = 'a'.repeat(32);
const CAPTURE = 'capture-1';
const FAKE_KEY = 'sk-fake-key-0123456789';
const NEVER_FOUND = 'Hermes no longer has the key. Ask the agent to create a new key.';

const input = (over: Partial<SignupRunInput> = {}): SignupRunInput => ({
  catalogId: 'venice',
  reportId: REPORT_ID,
  sessionId: 'session-1',
  profile: {},
  ...over,
});

const report = (step: SignupReport['step']): SignupReport => ({ step, status: 'working', at: '2026-12-18T00:00:00.000Z' });
const connect = (over: Partial<Extract<SignupEvent, { type: 'connect' }>> = {}): SignupEvent => ({
  type: 'connect',
  captureId: CAPTURE,
  slotHadKey: false,
  ...over,
});

function fakeDeps(over: Partial<SignupRunDeps> = {}): SignupRunDeps & { outcomes: SignupConnectOutcome[] } {
  const outcomes: SignupConnectOutcome[] = [];
  return {
    outcomes,
    consume: () => undefined,
    takeAndSave: async () => ({ ok: true, isDefault: false }),
    slotHasKey: () => false,
    probe: async (_entry, isDefault) => ({ health: 'reachable', isDefault }),
    onConnectOutcome: (_id, outcome) => {
      outcomes.push(outcome);
    },
    suspended: () => false,
    now: () => Date.parse('2026-12-18T12:00:00.000Z'),
    ...over,
  };
}

/** A host's event queue: `need` peeks the head, `consume` takes it, as the real host does. */
function queue(events: SignupEvent[]) {
  return {
    events,
    resource: () => events[0] ?? null,
    consume: () => {
      events.shift();
    },
  };
}

const engines: Runs[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.close();
});

function engine(store: RunStore, deps: SignupRunDeps, events: ReturnType<typeof queue>): Runs {
  const runs = createRuns({
    store,
    definitions: [signupDefinition({ ...deps, consume: (id) => { events.consume(); deps.consume(id); } })],
    resources: { [signupResource(REPORT_ID)]: events.resource },
    locks: createLockTable().locksFor('main'),
    bus: null,
  });
  engines.push(runs);
  return runs;
}

const start = (runs: Runs, runInput = input()) =>
  runs.start(SIGNUP_RUN, runInput, { dedupeKey: SIGNUP_RUN_DEDUPE, subjects: [runInput.catalogId] });

describe('engine pattern', () => {
  it('resumes a run parked inside a step with its journaled events', async () => {
    const store = memoryStore();
    const a = engine(store, fakeDeps(), queue([{ type: 'report', report: report('sign_up_page') }]));
    await a.ready;
    const run = await start(a);
    await a.settled();
    expect((await store.get(run.id))?.steps.map((s) => s.key)).toContain('event-2');
    a.close();

    const consume = vi.fn();
    const b = engine(store, fakeDeps({ consume }), queue([connect()]));
    await b.ready;
    const ended = await b.wait(run.id);
    expect(ended.status).toBe('completed');
    expect(consume).toHaveBeenCalledTimes(1);
    const stored = await b.get(run.id);
    const first = stored?.steps.find((s) => s.key === 'event-1');
    expect(JSON.stringify(first?.result)).toContain('sign_up_page');
  });
});

describe('crash matrix', () => {
  it('survives a crash at every journal write', async () => {
    const cases = await crashMatrix({
      definition: (ledger: EffectLedger) =>
        signupDefinition(
          fakeDeps({
            takeAndSave: async (_entry, captureId, onTakeSent) => {
              await onTakeSent();
              if (ledger.happened('take')) return { ok: false, error: NEVER_FOUND };
              ledger.hit('take', captureId);
              ledger.hit('save', captureId);
              return { ok: true, isDefault: false };
            },
            slotHasKey: () => ledger.happened('save'),
          })
        ),
      input: input(),
      resources: { [signupResource(REPORT_ID)]: () => connect() },
      exactlyOnce: ['take'],
    });
    expect(cases.length).toBeGreaterThan(0);
  });
});

describe('take-and-save reconcile', () => {
  /** Engine A checkpoints `takeSent` (or not) then never returns; engine B resumes the run. */
  async function resumeAfter(checkpoint: boolean, event: SignupEvent, deps: SignupRunDeps) {
    const store = memoryStore();
    let entered!: () => void;
    const inBody = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const a = engine(
      store,
      fakeDeps({
        takeAndSave: async (_entry, _id, onTakeSent) => {
          if (checkpoint) await onTakeSent();
          entered();
          return new Promise<never>(() => undefined);
        },
      }),
      queue([event])
    );
    await a.ready;
    const run = await start(a);
    await inBody;
    expect((await store.get(run.id))?.steps.find((s) => s.key === 'take-and-save-1')?.checkpoints.length).toBe(checkpoint ? 1 : 0);
    a.close();
    const b = engine(store, deps, queue([]));
    await b.ready;
    await b.settled();
    return { b, runId: run.id };
  }

  it('with no checkpoint the body runs again', async () => {
    const deps = fakeDeps();
    const take = vi.spyOn(deps, 'takeAndSave');
    const { b, runId } = await resumeAfter(false, connect(), deps);
    expect(take).toHaveBeenCalledTimes(1);
    expect((await b.get(runId))?.run.status).toBe('completed');
  });

  it('takeSent with a new key in the slot counts as saved, then probes', async () => {
    const deps = fakeDeps({ slotHasKey: () => true });
    const take = vi.spyOn(deps, 'takeAndSave');
    const { b, runId } = await resumeAfter(true, connect({ slotHadKey: false }), deps);
    expect(take).not.toHaveBeenCalled();
    expect(deps.outcomes).toMatchObject([{ ok: true }]);
    const stored = await b.get(runId);
    expect(stored?.run.status).toBe('completed');
    expect(stored?.run.output).toMatchObject({ connectedAt: '2026-12-18T12:00:00.000Z' });
  });

  it('takeSent with an empty slot runs the body again', async () => {
    const deps = fakeDeps({ slotHasKey: () => false });
    const take = vi.spyOn(deps, 'takeAndSave');
    await resumeAfter(true, connect({ slotHadKey: false }), deps);
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('takeSent when the slot already had a key runs the body again', async () => {
    const deps = fakeDeps({ slotHasKey: () => true });
    const take = vi.spyOn(deps, 'takeAndSave');
    await resumeAfter(true, connect({ slotHadKey: true }), deps);
    expect(take).toHaveBeenCalledTimes(1);
  });
});

describe('the loop', () => {
  it('consumes each event, then connects', async () => {
    const consume = vi.fn();
    const deps = fakeDeps({ consume });
    const runs = engine(memoryStore(), deps, queue([{ type: 'sent' }, { type: 'report', report: report('account_form') }, { type: 'report', report: report('verification') }, connect()]));
    await runs.ready;
    const run = await start(runs);
    const ended = await runs.wait(run.id);
    expect(ended.status).toBe('completed');
    expect(consume).toHaveBeenCalledTimes(4);
    expect(ended.output).toEqual({ connectedAt: '2026-12-18T12:00:00.000Z', health: 'reachable', isDefault: false });
    expect(deps.outcomes).toEqual([{ ok: true, catalogId: 'venice', displayName: catalogEntry('venice')!.displayName, health: 'reachable', isDefault: false }]);
  });

  it('a failed connect leaves the loop going; a second connect has its own step and outcome', async () => {
    const results: TakeAndSaveResult[] = [{ ok: false, error: NEVER_FOUND }, { ok: true, isDefault: true }];
    const deps = fakeDeps({ takeAndSave: async () => results.shift()! });
    const runs = engine(memoryStore(), deps, queue([connect({ captureId: 'c1' }), connect({ captureId: 'c2' })]));
    await runs.ready;
    const run = await start(runs);
    const ended = await runs.wait(run.id);
    expect(ended.status).toBe('completed');
    const stored = await runs.get(run.id);
    const result = (key: string) => stored?.steps.find((s) => s.key === key)?.result;
    expect(result('take-and-save-1')).toMatchObject({ ok: false });
    expect(result('take-and-save-2')).toMatchObject({ ok: true });
    expect(deps.outcomes).toHaveLength(2);
    expect(deps.outcomes[0]).toMatchObject({ ok: false, error: NEVER_FOUND });
    expect(deps.outcomes[1]).toMatchObject({ ok: true, isDefault: true });
  });

  it('an unknown catalog id fails the run', async () => {
    const runs = engine(memoryStore(), fakeDeps(), queue([]));
    await runs.ready;
    const run = await start(runs, input({ catalogId: 'nope' as never }));
    const ended = await runs.wait(run.id);
    expect(ended.status).toBe('failed');
    expect(JSON.stringify((await runs.get(run.id))?.run.error)).toContain('Unknown model source.');
  });

  it.each([
    ['a saved key', { ok: true, isDefault: false }],
    ['a failed save', { ok: false, error: NEVER_FOUND }],
  ])('journals no key after %s', async (_name, result) => {
    const deps = fakeDeps({
      takeAndSave: async (_e, _id, onTakeSent) => {
        await onTakeSent();
        return { ...result, key: FAKE_KEY } as unknown as TakeAndSaveResult;
      },
    });
    const runs = engine(memoryStore(), deps, queue([connect(), connect({ captureId: 'c2' })]));
    await runs.ready;
    const run = await start(runs);
    await runs.wait(run.id);
    expect(JSON.stringify(await runs.get(run.id))).not.toContain(FAKE_KEY);
    expect(JSON.stringify(deps.outcomes)).not.toContain(FAKE_KEY);
  });
});
