import { createLockTable, createRuns, type Runs, type RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { crashMatrix, type EffectLedger } from 'durable-runs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answerHold,
  type HoldAnswer,
  type HoldChoice,
  type PlanRule,
  type PlanRunState,
  type PlanStep,
} from '../../../../../shared/stepPlans';
import {
  FATE_POLL_MS,
  holdResource,
  PLAN_RUN,
  planRunDefinition,
  STACK_RESOURCE,
  STEP_PLANS_ON_RESOURCE,
  type PlanRunDeps,
  type StepResult,
} from '../planRunKind';
import type { StepFate } from '../planRunTurn';

const RUN_ID = 'run12345';

const CHECK: PlanRule = { point: 'before_start', kind: 'check_with_me' };
const TELL: PlanRule = { point: 'before_start', kind: 'tell_me' };
const SHOW: PlanRule = { point: 'after_finish', kind: 'show_result' };
const CRITERIA: PlanRule = { point: 'after_finish', kind: 'success_criteria', settings: { text: 'Sent', retries: 2 } };

type Sent = Parameters<PlanRunDeps['send']>[0];
type Outcome = StepResult['outcome'];

/** The store, the gateway and the host's resources, which outlive an engine as they outlive the app. */
function world(rules: Record<string, PlanRule[]> = {}, count = 3) {
  const nodes: PlanStep[] = Array.from({ length: count }, (_, index) => {
    const id = `s${index + 1}`;
    return { type: 'step', id, title: `Step ${index + 1}`, detail: '', rules: rules[id] ?? [] };
  });
  const w = {
    nodes,
    run: {
      id: RUN_ID,
      status: 'running',
      sessionId: null,
      chatSummary: '',
      steps: Object.fromEntries(nodes.map((node) => [node.id, { state: 'waiting' }])),
    } as PlanRunState,
    sent: [] as Sent[],
    told: [] as string[],
    /** Every hold that opened, by id, in order. */
    holds: [] as string[],
    /** Outcomes of the sends to come, per step; `done` when there is none left. */
    outcomes: {} as Record<string, Outcome[]>,
    stackUp: true,
    flagOn: true,
    suspended: false,
    fate: (async () => ({ kind: 'not-sent' })) as PlanRunDeps['fate'],
    entry: (stepId: string) => w.run.steps[stepId],
    answer(answer: HoldAnswer): void {
      const next = answerHold(w.run, w.run.hold!.id, answer);
      if (!next) throw new Error('The answer was refused');
      w.run = next;
    },
  };
  return w;
}
type World = ReturnType<typeof world>;

function depsOf(w: World, over: Partial<PlanRunDeps> = {}): PlanRunDeps {
  return {
    suspended: () => w.suspended,
    step: (_runId, index) => w.nodes[index] ?? null,
    openSession: async () => {
      w.run = { ...w.run, sessionId: 'session-1' };
      return 'session-1';
    },
    notes: (_runId, stepId, attempt) => {
      const note = w.entry(stepId).notes?.[attempt];
      return note ? [note] : [];
    },
    send: async (input, _signal, onSubmitted) => {
      w.sent.push(input);
      await onSubmitted();
      const outcome = w.outcomes[input.stepId]?.shift() ?? 'done';
      const entry = w.entry(input.stepId);
      // What the host's send writes before it returns.
      if (outcome === 'blocked') entry.question = 'Which list?';
      if (outcome === 'error') entry.error = 'The model could not be reached.';
      if (outcome !== 'interrupted' && outcome !== 'error') entry.summary = `Did ${input.stepId}`;
      return { outcome };
    },
    fate: (...args) => w.fate(...args),
    tell: (_runId, stepId) => {
      w.told.push(stepId);
    },
    save: (_runId, change) => {
      const before = w.run.hold?.id;
      w.run = change(structuredClone(w.run));
      if (w.run.hold && w.run.hold.id !== before) w.holds.push(w.run.hold.id);
    },
    ...over,
  };
}

const engines: Runs[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const e of engines.splice(0)) e.close();
  vi.useRealTimers();
});

const resourcesOf = (w: World) => ({
  [STACK_RESOURCE]: () => (w.stackUp ? true : null),
  [STEP_PLANS_ON_RESOURCE]: () => (w.flagOn ? true : null),
  [holdResource(RUN_ID)]: () => (w.run.hold && w.run.answer?.holdId === w.run.hold.id ? w.run.answer : null),
});

function engine(store: RunStore, w: World, over: Partial<PlanRunDeps> = {}): Runs {
  const runs = createRuns({
    store,
    definitions: [planRunDefinition(depsOf(w, over))],
    resources: resourcesOf(w),
    locks: createLockTable().locksFor('main'),
    bus: null,
  });
  engines.push(runs);
  return runs;
}

/** Starts a run and plays it until it ends or parks. */
async function begin(w: World, store: RunStore = memoryStore(), over: Partial<PlanRunDeps> = {}) {
  const runs = engine(store, w, over);
  await runs.ready;
  const { id } = await runs.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
  await runs.settled();
  return { runs, store, id };
}

async function reply(w: World, runs: Runs, answer: HoldAnswer | HoldChoice): Promise<void> {
  w.answer(typeof answer === 'string' ? { choice: answer } : answer);
  await runs.nudge(holdResource(RUN_ID));
  await runs.settled();
}

const sends = (w: World): string[] => w.sent.map((s) => `${s.stepId}:${s.attempt}${s.interrupted ? ':interrupted' : ''}`);
const statusOf = async (runs: Runs, id: string) => (await runs.get(id))?.run.status;

/** Lets everything that isn't on a timer run. */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('order and rules', () => {
  it('sends the steps in order and ends as done', async () => {
    const w = world();
    const { runs, id } = await begin(w);
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(await runs.output(id)).toEqual({ ended: 'done' });
    expect(w.run).toMatchObject({ status: 'done', sessionId: 'session-1' });
    expect(Object.values(w.run.steps).map((entry) => entry.state)).toEqual(['done', 'done', 'done']);
  });

  it('holds before a step that says Check with me, and sends it only after Go ahead', async () => {
    const w = world({ s2: [CHECK] });
    const { runs, id } = await begin(w);
    expect(sends(w)).toEqual(['s1:1']);
    expect(w.run).toMatchObject({ status: 'held', hold: { stepId: 's2', kind: 'before_step', nextAttempt: 1 } });
    expect(w.entry('s2').state).toBe('waiting');

    await reply(w, runs, 'go');
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(await statusOf(runs, id)).toBe('completed');
    expect(w.run.hold).toBeUndefined();
    expect(w.run.answer).toBeUndefined();
  });

  it("sends a hold's note with its step and no other, and journals no text", async () => {
    const w = world({ s2: [CHECK] });
    w.outcomes.s3 = ['blocked'];
    const { runs, id } = await begin(w);
    await reply(w, runs, { choice: 'go', note: 'Use the blue bucket.' });
    expect(w.sent.map((s) => s.notes)).toEqual([[], ['Use the blue bucket.'], []]);
    const journal = JSON.stringify(await runs.get(id));
    for (const text of ['blue bucket', 'Which list?', 'Did s1', 'Step 1']) expect(journal).not.toContain(text);
  });

  it('moves on from a step with no report, and says so', async () => {
    const w = world();
    w.outcomes.s1 = ['unreported'];
    await begin(w);
    expect(w.entry('s1')).toMatchObject({ state: 'done', unreported: true });
    expect(w.entry('s2').unreported).toBeUndefined();
    expect(w.run.status).toBe('done');
  });

  it('shows the result, then continues', async () => {
    const w = world({ s1: [SHOW] });
    const { runs } = await begin(w);
    expect(w.run.hold).toMatchObject({ stepId: 's1', kind: 'after_step', text: 'Did s1' });
    expect(w.entry('s1').state).toBe('done');
    await reply(w, runs, 'go');
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
  });

  it('holds a step that has success criteria, and can try it again', async () => {
    const w = world({ s1: [CRITERIA] });
    const { runs } = await begin(w);
    expect(w.run.hold).toMatchObject({ stepId: 's1', kind: 'criteria', text: 'Did s1', nextAttempt: 2 });
    await reply(w, runs, { choice: 'retry', note: 'Send it too.' });
    expect(sends(w)).toEqual(['s1:1', 's1:2']);
    expect(w.sent[1].notes).toEqual(['Send it too.']);
    expect(w.run.hold).toMatchObject({ kind: 'criteria', nextAttempt: 3 });
    await reply(w, runs, 'go');
    expect(w.run.status).toBe('done');
  });

  it("doesn't send a skipped step", async () => {
    const w = world({ s2: [CHECK] });
    w.nodes[1].skip = true;
    await begin(w);
    expect(sends(w)).toEqual(['s1:1', 's3:1']);
    expect(w.entry('s2').state).toBe('skipped');
    expect(w.holds).toEqual([]);
  });

  it.each([
    { point: 'before_start', kind: 'ask_a_friend' },
    { point: 'after_finish', kind: 'weigh_it' },
    { point: 'halfway', kind: 'tell_me' },
  ])('holds once before a step with a rule it does not know: $point $kind', async (unknown) => {
    const w = world({ s2: [CHECK, unknown] });
    const { runs } = await begin(w);
    expect(sends(w)).toEqual(['s1:1']);
    expect(w.run.hold).toMatchObject({ stepId: 's2', kind: 'unknown_rule' });
    await reply(w, runs, 'go');
    expect(w.holds).toHaveLength(1);
    expect(w.run.status).toBe('done');
  });

  it("isn't changed by a rule edited after its step started", async () => {
    const w = world({ s1: [SHOW] });
    const { runs } = await begin(w);
    // The answer replays the run from the top, past the start of s1.
    w.nodes[0].rules = [CHECK];
    w.nodes[0].skip = true;
    await reply(w, runs, 'go');
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(w.holds).toHaveLength(1);
    expect(w.entry('s1').state).toBe('done');
  });

  it('still takes Stop plan at a hold whose rule was removed since', async () => {
    const w = world({ s1: [SHOW] });
    const { runs } = await begin(w);
    w.nodes[0].rules = [];
    await reply(w, runs, 'stop');
    expect(sends(w)).toEqual(['s1:1']);
    expect(w.run.status).toBe('stopped');
  });

  it('holds before and after the same step', async () => {
    const w = world({ s1: [CHECK, SHOW] });
    const { runs } = await begin(w);
    await reply(w, runs, 'go');
    expect(w.run.hold).toMatchObject({ stepId: 's1', kind: 'after_step' });
    await reply(w, runs, 'go');
    expect(w.holds).toEqual(['s1:1:before_step', 's1:1:after_step']);
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
  });

  it('reads a rule the user set while an earlier step was held', async () => {
    const w = world({ s1: [SHOW] });
    const { runs } = await begin(w);
    w.nodes[1].rules = [CHECK];
    await reply(w, runs, 'go');
    expect(w.run.hold).toMatchObject({ stepId: 's2', kind: 'before_step' });
  });
});

describe('Tell me', () => {
  it('notifies once across a resume', async () => {
    const w = world({ s2: [TELL, SHOW] });
    const { runs } = await begin(w);
    expect(w.told).toEqual(['s2']);
    await reply(w, runs, 'go');
    expect(w.told).toEqual(['s2']);
    expect(w.run.status).toBe('done');
  });

  it('carries on when the notification fails', async () => {
    const w = world({ s1: [TELL] });
    await begin(w, memoryStore(), {
      tell: () => {
        throw new Error('No notifications');
      },
    });
    expect(w.run.status).toBe('done');
  });
});

describe('a step that did not finish', () => {
  it("sends a blocked step's reply as a note and runs the same step again", async () => {
    const w = world();
    w.outcomes.s1 = ['blocked'];
    const { runs } = await begin(w);
    expect(w.run.hold).toMatchObject({ stepId: 's1', kind: 'blocked', text: 'Which list?' });
    await reply(w, runs, { choice: 'reply', note: 'The short one.' });
    expect(sends(w)).toEqual(['s1:1', 's1:2', 's2:1', 's3:1']);
    expect(w.sent[1].notes).toEqual(['The short one.']);
    expect(w.entry('s1').question).toBeUndefined();
  });

  it.each<Outcome>(['failed', 'error', 'stopped'])('holds a step that ended as %s, and tries it again', async (outcome) => {
    const w = world();
    w.outcomes.s1 = [outcome];
    const { runs } = await begin(w);
    expect(w.run.hold).toMatchObject({ stepId: 's1', kind: 'failed' });
    expect(w.run.hold?.text).toBe(outcome === 'error' ? 'The model could not be reached.' : 'Did s1');
    expect(w.entry('s1').state).toBe('failed');
    await reply(w, runs, 'retry');
    expect(sends(w)).toEqual(['s1:1', 's1:2', 's2:1', 's3:1']);
    expect(w.entry('s1')).toMatchObject({ state: 'done' });
    expect(w.entry('s1').error).toBeUndefined();
  });

  it('skips a failed step', async () => {
    const w = world();
    w.outcomes.s1 = ['failed'];
    const { runs } = await begin(w);
    await reply(w, runs, 'skip');
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(w.entry('s1').state).toBe('skipped');
    expect(w.run.status).toBe('done');
  });

  it('stops the plan', async () => {
    const w = world();
    w.outcomes.s1 = ['failed'];
    const { runs, id } = await begin(w);
    await reply(w, runs, 'stop');
    expect(sends(w)).toEqual(['s1:1']);
    expect(await runs.output(id)).toEqual({ ended: 'stopped' });
    expect(w.run.status).toBe('stopped');
    expect(w.run.hold).toBeUndefined();
    expect(w.run.answer).toBeUndefined();
  });

  it('sends a cut-off step once more by itself, then holds, and Try again allows one more', async () => {
    const w = world();
    w.outcomes.s1 = ['interrupted', 'interrupted', 'interrupted', 'interrupted'];
    const { runs } = await begin(w);
    expect(sends(w)).toEqual(['s1:1', 's1:2:interrupted']);
    expect(w.run.hold).toMatchObject({ stepId: 's1', kind: 'interrupted', nextAttempt: 3 });
    await reply(w, runs, 'retry');
    expect(sends(w)).toEqual(['s1:1', 's1:2:interrupted', 's1:3:interrupted', 's1:4:interrupted']);
    expect(w.run.hold).toMatchObject({ kind: 'interrupted', nextAttempt: 5 });
  });
});

describe('answers', () => {
  it('ignores a second answer to a hold', async () => {
    const w = world({ s2: [CHECK], s3: [CHECK] });
    const { runs } = await begin(w);
    const first = w.run.hold!.id;
    w.answer({ choice: 'go' });
    expect(answerHold(w.run, first, { choice: 'stop' })).toBeNull();
    await runs.nudge(holdResource(RUN_ID));
    await runs.settled();
    // The next hold is another one, so the late answer doesn't reach it either.
    expect(w.run.hold).toMatchObject({ stepId: 's3' });
    expect(answerHold(w.run, first, { choice: 'stop' })).toBeNull();
    await runs.nudge(holdResource(RUN_ID));
    await runs.settled();
    expect(sends(w)).toEqual(['s1:1', 's2:1']);
  });

  it('finds an answer saved before a crash', async () => {
    const w = world({ s2: [CHECK] });
    const { runs, store, id } = await begin(w);
    w.answer({ choice: 'go' });
    runs.close();
    const next = engine(store, w);
    await next.settled();
    expect(await statusOf(next, id)).toBe('completed');
    expect(w.holds).toHaveLength(1);
  });

  it('stops from a hold while the stack is down', async () => {
    const w = world({ s2: [CHECK] });
    const { runs } = await begin(w);
    w.stackUp = false;
    await reply(w, runs, 'stop');
    expect(w.run.status).toBe('stopped');
  });
});

describe('what a step waits for', () => {
  it.each([
    ['the stack', STACK_RESOURCE, 'stackUp'],
    ['the feature flag', STEP_PLANS_ON_RESOURCE, 'flagOn'],
  ] as const)('pauses before the next step without %s', async (_name, resource, key) => {
    const w = world();
    const deps = depsOf(w);
    const { runs, id } = await begin(w, memoryStore(), {
      send: async (...args) => {
        if (args[0].stepId === 's1') w[key] = false;
        return deps.send(...args);
      },
    });
    expect(sends(w)).toEqual(['s1:1']);
    expect(w.entry('s1').state).toBe('done');
    expect((await runs.get(id))?.run).toMatchObject({ status: 'waiting', waitingFor: resource });

    w[key] = true;
    await runs.nudge(resource);
    await runs.settled();
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
  });

  it('pauses a step whose hold was answered while the flag was off', async () => {
    const w = world({ s2: [CHECK] });
    const { runs } = await begin(w);
    w.flagOn = false;
    await reply(w, runs, 'go');
    expect(sends(w)).toEqual(['s1:1']);
    expect(w.run.hold).toBeUndefined();
    w.flagOn = true;
    await runs.nudge(STEP_PLANS_ON_RESOURCE);
    await runs.settled();
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
  });
});

describe('a step in flight when Boundary quit', () => {
  /** Plays until s1 is accepted, quits, and opens the app again with `fate`. */
  async function relaunch(w: World, fate: PlanRunDeps['fate'], accepted = true) {
    const store = memoryStore();
    const first = engine(store, w, {
      send: async (input, _signal, onSubmitted) => {
        w.sent.push(input);
        if (accepted) await onSubmitted();
        return new Promise<never>(() => undefined);
      },
    });
    await first.ready;
    const { id } = await first.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    await flush();
    first.close();
    w.fate = fate;
    const runs = engine(store, w);
    await runs.ready;
    await flush();
    return { runs, id };
  }

  const report = { runId: RUN_ID, stepId: 's1', summary: 'Did s1', outcome: 'done' as const };

  it.each<[string, StepFate, object]>([
    ['reported', { kind: 'reported', report }, { state: 'done' }],
    ['ended with no report', { kind: 'ended', text: 'Did s1' }, { state: 'done', unreported: true }],
  ])('carries on from a step that %s, without sending it again', async (_name, fate, entry) => {
    const w = world();
    const { runs, id } = await relaunch(w, async () => fate);
    await runs.settled();
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(w.entry('s1')).toMatchObject(entry);
    expect(await statusOf(runs, id)).toBe('completed');
  });

  it('holds on a reconciled report that says blocked', async () => {
    const w = world();
    const { runs } = await relaunch(w, async () => {
      w.entry('s1').question = 'Which list?';
      return { kind: 'reported', report: { ...report, outcome: 'blocked', question: 'Which list?' } };
    });
    await runs.settled();
    expect(w.run.hold).toMatchObject({ kind: 'blocked', text: 'Which list?' });
  });

  it('sends a step again that was never sent, as the same try', async () => {
    const w = world();
    const { runs } = await relaunch(w, async () => ({ kind: 'not-sent' }), false);
    await runs.settled();
    expect(sends(w)).toEqual(['s1:1', 's1:1', 's2:1', 's3:1']);
  });

  it('warns the agent when Hermes accepted a prompt the transcript lacks', async () => {
    const w = world();
    const { runs } = await relaunch(w, async () => ({ kind: 'not-sent' }));
    await runs.settled();
    expect(sends(w)).toEqual(['s1:1', 's1:1:interrupted', 's2:1', 's3:1']);
  });

  it('finishes a cut-off step with a second try', async () => {
    const w = world();
    const { runs } = await relaunch(w, async () => ({ kind: 'cut-off' }));
    await runs.settled();
    expect(sends(w)).toEqual(['s1:1', 's1:2:interrupted', 's2:1', 's3:1']);
  });

  it('waits for a turn that is still going, and asks again when the gateway is away', async () => {
    const w = world();
    const fate = vi
      .fn<PlanRunDeps['fate']>()
      .mockResolvedValueOnce({ kind: 'going' })
      .mockRejectedValueOnce(new Error('The gateway is away'))
      .mockResolvedValue({ kind: 'reported', report });
    const { runs } = await relaunch(w, fate);
    expect(fate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FATE_POLL_MS - 1);
    expect(fate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fate).toHaveBeenCalledTimes(2);
    expect(sends(w)).toEqual(['s1:1']);
    await vi.advanceTimersByTimeAsync(FATE_POLL_MS);
    await runs.settled();
    expect(fate).toHaveBeenCalledTimes(3);
    expect(sends(w)).toEqual(['s1:1', 's2:1', 's3:1']);
  });

  it('asks what became of the step only once the stack is up', async () => {
    const w = world();
    w.stackUp = true;
    const fate = vi.fn<PlanRunDeps['fate']>(async () => ({ kind: 'reported', report }));
    const store = memoryStore();
    const first = engine(store, w, { send: async (input) => (w.sent.push(input), new Promise<never>(() => undefined)) });
    await first.ready;
    const { id } = await first.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    first.close();
    w.stackUp = false;
    w.fate = fate;
    const runs = engine(store, w);
    await runs.settled();
    expect(fate).not.toHaveBeenCalled();
    expect((await runs.get(id))?.run.waitingFor).toBe(STACK_RESOURCE);
    w.stackUp = true;
    await runs.nudge(STACK_RESOURCE);
    await runs.settled();
    expect(fate).toHaveBeenCalledTimes(1);
    expect(w.run.status).toBe('done');
  });

  it('stops waiting when the plan is stopped', async () => {
    const w = world();
    const fate = vi.fn<PlanRunDeps['fate']>(async () => ({ kind: 'going' }));
    const { runs, id } = await relaunch(w, fate);
    await runs.stop(id);
    await runs.settled();
    expect(await statusOf(runs, id)).toBe('stopped');
    await vi.advanceTimersByTimeAsync(FATE_POLL_MS * 3);
    expect(fate).toHaveBeenCalledTimes(1);
  });
});

describe('quit and stop', () => {
  it('journals nothing a send returns once quit began', async () => {
    const w = world();
    const store = memoryStore();
    const first = engine(store, w, {
      send: async (input, _signal, onSubmitted) => {
        w.sent.push(input);
        await onSubmitted();
        w.suspended = true;
        return { outcome: 'error' };
      },
    });
    await first.ready;
    const { id } = await first.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.waitFor(() => expect(w.suspended).toBe(true));
    await flush();
    const step = (await store.get(id))?.steps.find((row) => row.key === 'send:s1:1');
    expect(step?.status).toBe('started');
    expect(w.run.hold).toBeUndefined();
  });

  it('leaves the stored run to the host when it is stopped during a step', async () => {
    const w = world();
    const runs = engine(memoryStore(), w, {
      send: (input, signal) => {
        w.sent.push(input);
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ outcome: 'stopped' })));
      },
    });
    await runs.ready;
    const { id } = await runs.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    await runs.stop(id);
    await runs.settled();
    expect(await statusOf(runs, id)).toBe('stopped');
    expect(w.run.status).toBe('running');
    expect(w.entry('s1').state).toBe('running');
    expect(w.holds).toEqual([]);
  });

  it('holds a step whose send threw', async () => {
    const w = world();
    await begin(w, memoryStore(), {
      send: async () => {
        throw new Error('Unexpected');
      },
    });
    expect(w.run.hold).toMatchObject({ stepId: 's1', kind: 'failed' });
  });
});

describe('failures around a step', () => {
  it('journals no text from an error', async () => {
    const w = world();
    const store = memoryStore();
    const runs = engine(store, w, { openSession: () => Promise.reject(new Error("Title 'Garden club' is already in use")) });
    await runs.ready;
    const { id } = await runs.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.runAllTimersAsync();
    await runs.settled();
    expect(await statusOf(runs, id)).toBe('failed');
    expect(JSON.stringify(await store.get(id))).not.toContain('Garden club');

    const second = world();
    const secondStore = memoryStore();
    const stopping = engine(secondStore, second, {
      send: (input, signal) => {
        second.sent.push(input);
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Garden club'))));
      },
    });
    await stopping.ready;
    const started = await stopping.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    await stopping.stop(started.id);
    await stopping.settled();
    expect(JSON.stringify(await secondStore.get(started.id))).not.toContain('Garden club');
  });

  it('tells the chat being created that the plan was stopped', async () => {
    const w = world();
    let given: AbortSignal | undefined;
    const runs = engine(memoryStore(), w, {
      openSession: (_runId, signal) => {
        given = signal;
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Aborted'))));
      },
    });
    await runs.ready;
    const { id } = await runs.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.waitFor(() => expect(given).toBeDefined());
    await runs.stop(id);
    await runs.settled();
    expect(await statusOf(runs, id)).toBe('stopped');
  });

  it("tries again when the run's chat can't be created at first", async () => {
    const w = world();
    const openSession = vi.fn<PlanRunDeps['openSession']>().mockRejectedValueOnce(new Error('Away')).mockResolvedValue('session-1');
    const runs = engine(memoryStore(), w, { openSession });
    await runs.ready;
    await runs.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.advanceTimersByTimeAsync(1_000);
    await runs.settled();
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(w.run.status).toBe('done');
  });

  it("doesn't journal a step as failed when only its checkpoint couldn't be written", async () => {
    const w = world();
    const inner = memoryStore();
    let broken = false;
    const store: RunStore = Object.assign(Object.create(inner) as RunStore, {
      write: async (...args: Parameters<RunStore['write']>) => {
        const step = args[2].step;
        if (step?.key === 'send:s1:1' && step.checkpoints.length > 0 && !broken) throw new Error('Disk full');
        return inner.write(...args);
      },
    });
    const runs = engine(store, w, {
      send: async (_input, _signal, onSubmitted) => {
        try {
          await onSubmitted();
        } finally {
          broken = true;
        }
        return { outcome: 'done' };
      },
    });
    await runs.ready;
    const { id } = await runs.start(PLAN_RUN, { runId: RUN_ID, agentSlug: 'hob' });
    await vi.runAllTimersAsync();
    await runs.settled();
    expect((await inner.get(id))?.steps.find((row) => row.key === 'send:s1:1')?.status).toBe('started');
  });
});

describe('crash matrix', () => {
  it('sends each step once whatever write the crash falls on, and ends with the same stored run', async () => {
    const worlds: World[] = [];
    // The hold resource is asked for the run being played, which is the last one built.
    const latest = () => worlds.at(-1)!;
    const cases = await crashMatrix({
      definition: (ledger: EffectLedger) => {
        const w = world({ s2: [CHECK], s3: [TELL] });
        worlds.push(w);
        const deps = depsOf(w);
        return planRunDefinition({
          ...deps,
          send: async (input, signal, onSubmitted) => {
            ledger.hit(`send:${input.stepId}`, `${input.attempt}`);
            return deps.send(input, signal, onSubmitted);
          },
          fate: async (_runId, stepId) => {
            if (!ledger.happened(`send:${stepId}`)) return { kind: 'not-sent' };
            // As the host does: a reconciled report leaves the store as the live send would.
            w.entry(stepId).summary = `Did ${stepId}`;
            return { kind: 'reported', report: { runId: RUN_ID, stepId, summary: `Did ${stepId}`, outcome: 'done' } };
          },
          tell: (_runId, stepId) => {
            ledger.hit('tell', stepId);
          },
        });
      },
      input: { runId: RUN_ID, agentSlug: 'hob' },
      resources: {
        [STACK_RESOURCE]: () => true,
        [STEP_PLANS_ON_RESOURCE]: () => true,
        [holdResource(RUN_ID)]: () => {
          const w = latest();
          if (w.run.hold && !w.run.answer) w.answer({ choice: 'go', note: 'Use the blue bucket.' });
          return w.run.answer ?? null;
        },
      },
      exactlyOnce: ['send:s1', 'send:s2', 'send:s3', 'tell'],
    });
    const labels = cases.map((c) => c.label);
    expect(labels).toContain('before send:s2:1:checkpoint');
    expect(labels).toContain('after answer:s2:1:completed');
    expect(worlds).toHaveLength(cases.length + 1);
    for (const w of worlds) {
      expect(w.run).toEqual(worlds[0].run);
      expect(w.sent.map((s) => s.stepId)).toEqual(['s1', 's2', 's3']);
    }
    expect(worlds[0].run.status).toBe('done');
  });

  it('does the same through a cut-off, the try after it and a blocked round', async () => {
    const worlds: World[] = [];
    const outcomes: Record<string, Outcome> = { 's1:1': 'interrupted', 's1:2': 'blocked' };
    /** Ends a try, live or found by a reconcile, with the same store writes. */
    const settle = (w: World, stepId: string, attempt: number): Outcome => {
      const outcome = outcomes[`${stepId}:${attempt}`] ?? 'done';
      if (outcome === 'blocked') w.entry(stepId).question = 'Which list?';
      if (outcome === 'done') w.entry(stepId).summary = `Did ${stepId}`;
      return outcome;
    };
    const cases = await crashMatrix({
      definition: (ledger: EffectLedger) => {
        const w = world({}, 2);
        worlds.push(w);
        return planRunDefinition({
          ...depsOf(w),
          send: async (input, _signal, onSubmitted) => {
            ledger.hit(`send:${input.stepId}:${input.attempt}`, 'sent');
            w.sent.push(input);
            await onSubmitted();
            return { outcome: settle(w, input.stepId, input.attempt) };
          },
          fate: async (_runId, stepId, attempt) => {
            if (!ledger.happened(`send:${stepId}:${attempt}`)) return { kind: 'not-sent' };
            const outcome = settle(w, stepId, attempt);
            if (outcome === 'interrupted') return { kind: 'cut-off' };
            const report = { runId: RUN_ID, stepId, summary: '', outcome: outcome === 'blocked' ? outcome : ('done' as const) };
            return { kind: 'reported', report };
          },
        });
      },
      input: { runId: RUN_ID, agentSlug: 'hob' },
      resources: {
        [STACK_RESOURCE]: () => true,
        [STEP_PLANS_ON_RESOURCE]: () => true,
        [holdResource(RUN_ID)]: () => {
          const w = worlds.at(-1)!;
          if (w.run.hold && !w.run.answer) w.answer({ choice: 'reply', note: 'The short one.' });
          return w.run.answer ?? null;
        },
      },
      exactlyOnce: ['send:s1:1', 'send:s1:2', 'send:s1:3', 'send:s2:1'],
    });
    expect(cases.map((c) => c.label)).toContain('after send:s1:1:completed');
    for (const w of worlds) {
      expect(w.run).toEqual(worlds[0].run);
      expect(sends(w)).toEqual(['s1:1', 's1:2:interrupted', 's1:3', 's2:1']);
      expect(w.sent[2].notes).toEqual(['The short one.']);
    }
  });
});
