/**
 * The plan run host with the real definition, engine, store and gateway client. Only Hermes is
 * faked (fakePlanChats.ts). A relaunch is a new host over the same journal and store.
 */
import type { RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const files = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('electron-store', () => ({
  default: class {
    private readonly name: string;
    constructor(opts: { name: string; defaults?: Record<string, unknown> }) {
      this.name = opts.name;
      if (!files.has(this.name)) files.set(this.name, structuredClone(opts.defaults ?? {}));
    }
    get(key: string): unknown {
      return structuredClone(files.get(this.name)![key]);
    }
    set(key: string, value: unknown): void {
      files.get(this.name)![key] = structuredClone(value);
    }
    delete(key: string): void {
      delete files.get(this.name)![key];
    }
  },
}));

import {
  PLAN_CHAT_SUMMARY_MAX,
  PLAN_NOTE_MAX,
  type PlanRule,
  type PlanRunChangedEvent,
  type PlanRunState,
  type StepChange,
  type StepOutcome,
} from '../../../../../shared/stepPlans';
import { resetHermesAgentsStoreForTests, setStoredSessionAlias } from '../hermesAgentStore';
import { CONTINUE_WAIT_MS } from '../planRunFate';
import { FATE_POLL_MS } from '../planRunKind';
import { createPlanRuns, type PlanRuns, type PlanRunsOptions } from '../planRuns';
import {
  attachRun,
  changeStepPlan,
  deleteStepPlans,
  moveStepPlans,
  openStepPlan,
  planOfRun,
  readStepPlan,
  reopenStepPlanStoreForTests,
  updateRun,
} from '../stepPlanStore';
import { fakePlanChats } from './fakePlanChats';

const CHAT = 'plan-chat';
const CALL = 'call_0';
const PROPOSAL = {
  title: 'Shed day',
  steps: [
    { title: 'Sweep', detail: 'Under the bench' },
    { title: 'Mop', detail: 'Twice' },
    { title: 'Dust', detail: 'Shelves' },
  ],
};
const CHECK: PlanRule = { point: 'before_start', kind: 'check_with_me' };
const TELL: PlanRule = { point: 'before_start', kind: 'tell_me' };

const hosts: PlanRuns[] = [];

/** One computer: its journal, stored plans, stack and settings, which outlive a launch of the app. */
function computer(store: RunStore = memoryStore()) {
  const hermes = fakePlanChats();
  const stackListeners = new Set<() => void>();
  const flagListeners = new Set<() => void>();
  let ids = 0;
  const state = {
    store,
    hermes,
    stackUp: true,
    flagOn: true,
    scope: 'plans:local:here',
    quitStopsStack: true,
    tearingDown: false,
    notices: [] as Array<{ title: string; body: string }>,
    events: [] as PlanRunChangedEvent[],
    logs: [] as unknown[],
    host: null as unknown as PlanRuns,
  };
  return Object.assign(state, {
    async launch(over: Partial<PlanRunsOptions> = {}): Promise<void> {
      reopenStepPlanStoreForTests();
      state.tearingDown = false;
      stackListeners.clear();
      flagListeners.clear();
      let quit = false;
      state.host = createPlanRuns({
        store,
        scope: () => state.scope,
        onStackChange: (listener) => {
          stackListeners.add(listener);
          return () => stackListeners.delete(listener);
        },
        stackReady: () => state.stackUp,
        quitStopsStack: () => state.quitStopsStack,
        tearingDown: () => quit || (quit = state.tearingDown),
        flagOn: () => state.flagOn,
        onFlagChange: (listener) => flagListeners.add(listener),
        chats: hermes.chats,
        notify: (notice) => state.notices.push(notice),
        onChanged: (event) => state.events.push(event),
        newRunId: () => `run0000${(ids += 1)}`,
        log: (...line) => state.logs.push(line),
        ...over,
      });
      hosts.push(state.host);
      state.host.open();
      await flush();
    },
    async stack(up: boolean, scope: string = state.scope): Promise<void> {
      state.stackUp = up;
      state.scope = scope;
      for (const listener of [...stackListeners]) listener();
      await flush();
    },
    async flag(on: boolean): Promise<void> {
      state.flagOn = on;
      for (const listener of [...flagListeners]) listener();
      await flush();
    },
    /** As quit.ts: the teardown begins, the hosts are suspended, and then the stack may stop. */
    async quit(down: 'stop' | 'kill' = 'stop'): Promise<void> {
      state.tearingDown = true;
      await flush();
      state.host.suspendForQuit();
      if (state.quitStopsStack) hermes.stackDown(down);
      hermes.relaunch();
      await flush();
    },
  });
}
type Computer = ReturnType<typeof computer>;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(0);
};
const poll = async (ms = FATE_POLL_MS): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};

async function start(c: Computer, chatSummary = 'The user has a shed.'): Promise<string> {
  const result = await c.host.run({ sessionId: CHAT, callId: CALL, chatSummary });
  if (!result.success || result.view?.state !== 'ok') throw new Error(JSON.stringify(result));
  await flush();
  return result.view.plan.run!.id;
}
const runOf = (id: string): PlanRunState => planOfRun(id)!.plan.run;
/** The tries sent, read from each prompt's last line. */
const sends = (c: Computer): string[] =>
  c.hermes.prompts.map((text) => /step (\S+), try (\d+)$/.exec(text)!.slice(1).join(':') + (text.includes('was interrupted') ? ':again' : ''));

/** The agent reports the step in flight and its turn ends. */
async function done(c: Computer, id: string, stepId: string, outcome: StepOutcome = 'done', question?: string): Promise<void> {
  const report = { runId: id, stepId, summary: `Did ${stepId}`, outcome, ...(question ? { question } : {}) };
  expect(c.host.report(report)).toEqual({ ok: true });
  c.hermes.finish();
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  files.delete('step-plans');
  resetHermesAgentsStoreForTests();
  reopenStepPlanStoreForTests();
  openStepPlan(CHAT, CALL, PROPOSAL);
});
afterEach(() => {
  hosts.splice(0);
  vi.useRealTimers();
});

const rule = (stepId: string, value: PlanRule) =>
  changeStepPlan(CHAT, CALL, stepId, { point: value.point as 'before_start', rule: value });
const liveRows = async (c: Computer) => c.store.list({ live: true });

describe('running a plan', () => {
  it('sends each step in one chat of its own, the plan and the summary first, and ends as done', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    expect(runOf(id)).toMatchObject({ status: 'running', sessionId: 'run-chat-1', steps: { s1: { state: 'running' } } });
    expect(c.hermes.prompts[0]).toContain('The user has a shed.');
    expect(c.hermes.prompts[0]).toContain('Shed day');
    await done(c, id, 's1');
    expect(c.hermes.prompts[1]).not.toContain('The user has a shed.');
    await done(c, id, 's2');
    await done(c, id, 's3');
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id)).toMatchObject({ status: 'done', steps: { s1: { state: 'done', summary: 'Did s1' }, s3: { state: 'done' } } });
    expect(await liveRows(c)).toEqual([]);
  });

  it('puts no text of the plan in the journal or the log', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    await done(c, id, 's1', 'blocked', 'Which broom?');
    c.host.answer({ runId: id, holdId: runOf(id).hold!.id, answer: { choice: 'reply', note: 'The wide one.' } });
    await flush();
    c.hermes.finish('Swept with it.');
    await flush();
    const rows = await Promise.all((await c.store.list({})).map((row) => c.store.get(row.id)));
    const kept = JSON.stringify([rows, c.logs]);
    for (const text of ['Shed day', 'Sweep', 'bench', 'has a shed', 'Did s1', 'broom', 'wide one', 'Swept']) {
      expect(kept).not.toContain(text);
    }
  });

  it('gives the plan again when the first turn failed before anything was sent', async () => {
    const c = computer();
    const turn = c.hermes.chats.runTurn;
    c.hermes.chats.runTurn = async () => ({ end: 'failed', error: 'No model.' });
    await c.launch();
    const id = await start(c);
    expect(runOf(id)).toMatchObject({ status: 'held', hold: { kind: 'failed', text: 'No model.' } });
    c.hermes.chats.runTurn = turn;
    c.host.answer({ runId: id, holdId: runOf(id).hold!.id, answer: { choice: 'retry' } });
    await flush();
    expect(c.hermes.prompts[0]).toContain('The user has a shed.');
  });

  it('says a step is starting, and nothing of what it is', async () => {
    rule('s2', TELL);
    const c = computer();
    await c.launch();
    await done(c, await start(c), 's1');
    expect(c.notices).toEqual([{ title: 'Shed day', body: 'Step 2 of 3 is starting.' }]);
  });

  it('tells windows of every change, under each id of the chat', async () => {
    setStoredSessionAlias('plan-rt', CHAT);
    const c = computer();
    await c.launch();
    const id = await start(c);
    expect(c.events.at(-1)).toMatchObject({ callId: CALL, view: { state: 'ok', plan: { run: { id } } } });
    expect(c.events.at(-1)!.sessionIds).toEqual(expect.arrayContaining([CHAT, 'plan-rt']));
    const before = c.events.length;
    updateRun(id, (run) => ({ ...run }));
    expect(c.events).toHaveLength(before);
  });
});

describe('what a turn’s end means', () => {
  it('waits for the turn to end after the report, and takes the last of two', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    c.host.report({ runId: id, stepId: 's1', summary: 'Stuck', outcome: 'blocked', question: 'Which?' });
    c.host.report({ runId: id, stepId: 's1', summary: 'Found it', outcome: 'done' });
    await flush();
    expect(sends(c)).toEqual(['s1:1']);
    c.hermes.finish();
    await flush();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    expect(runOf(id).steps.s1).toMatchObject({ state: 'done', summary: 'Found it' });
    expect(runOf(id).steps.s1.question).toBeUndefined();
  });

  it.each([
    ['failed', { end: 'failed', error: 'Lost.' }],
    ['stopped', { end: 'stopped' }],
  ] as const)('goes by the report when the turn %s after it', async (_name, end) => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    c.host.report({ runId: id, stepId: 's1', summary: 'Did it', outcome: 'done' });
    c.hermes.session('run-chat-1').running = false;
    c.hermes.turn().end(end);
    await flush();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });

  it('moves on without a report, keeping the last reply', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    c.hermes.finish('Swept.');
    await flush();
    expect(runOf(id).steps.s1).toMatchObject({ state: 'done', unreported: true, summary: 'Swept.' });
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });

  it('holds a step the user stopped in the run’s chat', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    c.hermes.turn().end({ end: 'stopped' });
    await flush();
    expect(runOf(id)).toMatchObject({ status: 'held', hold: { kind: 'failed', stepId: 's1' } });
  });
});

describe('finish_step', () => {
  it('refuses another run’s id, names the step in flight and changes neither run', async () => {
    openStepPlan('other-chat', CALL, PROPOSAL);
    const c = computer();
    await c.launch();
    const id = await start(c);
    const other = await c.host.run({ sessionId: 'other-chat', callId: CALL, chatSummary: '' });
    await flush();
    const otherId = (other as { view: { plan: { run: PlanRunState } } }).view.plan.run.id;
    const before = [runOf(id), runOf(otherId)];
    const refused = c.host.report({ runId: 'zzzzzzzz', stepId: 's1', summary: 'x', outcome: 'done' });
    expect(refused.ok).toBe(false);
    const { message } = refused as { message: string };
    expect(message).toContain(`run_id "${id}", step_id "s1"`);
    expect(message).toContain(`run_id "${otherId}", step_id "s1"`);
    expect(c.host.report({ runId: id, stepId: 's2', summary: 'x', outcome: 'done' }).ok).toBe(false);
    expect([runOf(id), runOf(otherId)]).toEqual(before);
  });

  it('says so with no step in flight, and while the run is held', async () => {
    const report = (runId: string) => ({ runId, stepId: 's1', summary: 'x', outcome: 'done' as const });
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const none = { ok: false, message: 'No plan step is running.' };
    expect(c.host.report(report('run00001'))).toEqual(none);
    expect(c.host.report(report(await start(c)))).toEqual(none);
  });

  it('refuses a report for a step whose prompt has not gone', async () => {
    const c = computer();
    c.hermes.heldBack = true;
    await c.launch();
    const id = await start(c);
    expect(runOf(id).waitingFor).toBe('model');
    expect(c.host.report({ runId: id, stepId: 's1', summary: 'x', outcome: 'done' }).ok).toBe(false);
  });
});

/** A run whose step 2 is in flight. */
async function atStep2(c: Computer): Promise<string> {
  await c.launch();
  const id = await start(c);
  await done(c, id, 's1');
  expect(sends(c)).toEqual(['s1:1', 's2:1']);
  return id;
}

describe('quitting with the stack still running', () => {
  it('starts step 3 when step 2’s turn ended meanwhile, and sends step 2 once', async () => {
    const c = computer();
    c.quitStopsStack = false;
    const id = await atStep2(c);
    await c.quit();
    c.hermes.reportRow('run-chat-1', id, 's2');
    c.hermes.session('run-chat-1').rows.push({ role: 'assistant', text: 'Mopped.' });
    c.hermes.session('run-chat-1').running = false;
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).steps.s2).toMatchObject({ state: 'done', summary: 'Row says s2' });
    expect(runOf(id).cutOff).toBeUndefined();
  });

  it('waits out a turn that still runs, takes its report, and asks for its approvals', async () => {
    const c = computer();
    c.quitStopsStack = false;
    const id = await atStep2(c);
    await c.quit();
    await c.launch();
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    expect(c.hermes.replayed).toContain('rt-run-chat-1');
    expect(c.host.report({ runId: id, stepId: 's2', summary: 'Mopped', outcome: 'done' })).toEqual({ ok: true });
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    c.hermes.session('run-chat-1').running = false;
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).steps.s2.summary).toBe('Mopped');
  });

  it('waits for the turn to end when its transcript already has the report', async () => {
    const c = computer();
    c.quitStopsStack = false;
    const id = await atStep2(c);
    await c.quit();
    c.hermes.reportRow('run-chat-1', id, 's2');
    await c.launch();
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    c.hermes.session('run-chat-1').running = false;
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
  });

  it('interrupts the turn of a step that a relaunch took over when the plan is stopped', async () => {
    const c = computer();
    c.quitStopsStack = false;
    const id = await atStep2(c);
    await c.quit();
    await c.launch();
    c.host.stop(id);
    await poll();
    expect(c.hermes.interrupted).toEqual(['run-chat-1']);
    expect(runOf(id).status).toBe('stopped');
    expect(await liveRows(c)).toEqual([]);
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });
});

describe('quitting with the stack on this computer', () => {
  it('sends the step once more, says it was interrupted, and holds after a second quit', async () => {
    const c = computer();
    const id = await atStep2(c);
    // What Hermes keeps of a reply it was part way through, which reads like a finished one.
    c.hermes.session('run-chat-1').rows.push({ role: 'assistant', text: 'I will start by' });
    await c.quit();
    expect(runOf(id).cutOff).toEqual({ stepId: 's2', attempt: 1 });
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's2:2:again']);
    expect(runOf(id).cutOff).toBeUndefined();
    await c.quit();
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's2:2:again']);
    expect(runOf(id)).toMatchObject({ status: 'held', hold: { kind: 'interrupted', stepId: 's2' } });
  });

  it('keeps a report that came before the quit', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.host.report({ runId: id, stepId: 's2', summary: 'Mopped', outcome: 'done' });
    await c.quit();
    expect(runOf(id).cutOff).toBeUndefined();
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).steps.s2.summary).toBe('Mopped');
  });

  it('keeps a report that comes once quit has begun', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.tearingDown = true;
    c.host.suspendForQuit();
    expect(c.host.report({ runId: id, stepId: 's2', summary: 'Mopped', outcome: 'done' })).toEqual({ ok: true });
    c.hermes.stackDown('stop');
    c.hermes.relaunch();
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
  });

  it('sends a step normally that quit withdrew while it waited for the model', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    c.hermes.heldBack = true;
    let withdraw: () => void = () => undefined;
    c.hermes.chats.runTurn = ((real) => async (input) => {
      if (!c.hermes.heldBack) return real(input);
      input.onHeld(true);
      await new Promise<void>((resolve) => (withdraw = resolve));
      return { end: 'stopped' };
    })(c.hermes.chats.runTurn);
    await done(c, id, 's1');
    expect(runOf(id).waitingFor).toBe('model');
    // Held turns are withdrawn before the host is suspended.
    c.tearingDown = true;
    withdraw();
    await flush();
    expect(runOf(id).status).toBe('running');
    await c.quit();
    expect(runOf(id).cutOff).toBeUndefined();
    c.hermes.heldBack = false;
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    expect(runOf(id).waitingFor).toBeUndefined();
  });

  it('does not note a step as cut off whose prompt never went', async () => {
    const c = computer();
    c.hermes.heldBack = true;
    await c.launch();
    const id = await start(c);
    c.host.suspendForQuit();
    expect(runOf(id).cutOff).toBeUndefined();
  });

  it('takes nothing from a turn that is cut off while the stack is stopping', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.tearingDown = true;
    c.host.suspendForQuit();
    c.hermes.session('run-chat-1').rows.push({ role: 'assistant', text: 'I will start by' });
    c.hermes.turn().end({ end: 'stopped' });
    await c.quit();
    expect(runOf(id).steps.s2.summary).toBeUndefined();
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's2:2:again']);
  });

  it('does not send a step twice when quit comes before the journal has its prompt', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    const write = c.store.write.bind(c.store);
    // The checkpoint that says the prompt went never lands.
    c.store.write = async (runId, claim, next) =>
      next.step?.checkpoints.length && next.step.key.startsWith('send:s2') ? new Promise<never>(() => undefined) : write(runId, claim, next);
    await done(c, id, 's1');
    c.quitStopsStack = false;
    await c.quit();
    c.store.write = write;
    c.hermes.reportRow('run-chat-1', id, 's2');
    c.hermes.session('run-chat-1').running = false;
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
  });
});

describe('a turn Hermes continues after its crash', () => {
  it('is waited for, with nothing sent, through the time it takes to start', async () => {
    const c = computer();
    const id = await atStep2(c);
    await c.quit('kill');
    await c.launch();
    // The first answer named the continuation. These see neither it nor a running turn.
    await poll();
    await poll(60_000);
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    const session = c.hermes.session('run-chat-1');
    session.rows.push({ role: 'user', display_kind: 'auto_continue', text: `[System note]\n\n${c.hermes.prompts[1]}` });
    session.running = true;
    await poll();
    expect(runOf(id).cutOff).toBeUndefined();
    session.rows.push({ role: 'assistant', text: 'Mopped.' });
    session.running = false;
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).steps.s2).toMatchObject({ unreported: true, summary: 'Mopped.' });
  });

  it('is not sent again when the continued turn started and ended between two looks', async () => {
    const c = computer();
    const id = await atStep2(c);
    await c.quit('kill');
    await c.launch();
    c.hermes.session('run-chat-1').rows.push(
      { role: 'user', display_kind: 'auto_continue', text: `[System note]\n\n${c.hermes.prompts[1]}` },
      { role: 'assistant', text: 'Mopped.' }
    );
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).steps.s2).toMatchObject({ unreported: true, summary: 'Mopped.' });
  });

  it('is waited for when the chat screen’s resume was the one told', async () => {
    const c = computer();
    await atStep2(c);
    await c.quit('kill');
    await c.hermes.gateway.resumeSession('run-chat-1');
    await c.launch();
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });

  it('is waited for when an earlier Boundary was the one told', async () => {
    const c = computer();
    await atStep2(c);
    c.quitStopsStack = false;
    await c.quit();
    // Hermes crashed and came back, and a Boundary that has quit since opened the session.
    c.hermes.stackDown('kill');
    c.hermes.connected = true;
    await c.hermes.gateway.resumeSession('run-chat-1');
    c.hermes.relaunch();
    await c.launch();
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });

  it('is sent again once it is clear that nothing continued', async () => {
    const c = computer();
    await atStep2(c);
    await c.quit('kill');
    await c.launch();
    await poll(CONTINUE_WAIT_MS + FATE_POLL_MS);
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's2:2:again']);
  });
});

describe('waiting', () => {
  it('marks a run whose stack stopped between steps, and carries on when it returns', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.stackUp = false;
    await done(c, id, 's2');
    expect(runOf(id)).toMatchObject({ status: 'running', waitingFor: 'stack' });
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    await c.stack(true);
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).waitingFor).toBeUndefined();
  });

  it('marks an approval waiting in the run’s chat, and clears it with the answer', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    c.hermes.approval('other-chat', true);
    expect(runOf(id).waitingFor).toBeUndefined();
    c.hermes.approval('run-chat-1', true);
    expect(runOf(id).waitingFor).toBe('approval');
    expect(c.events.at(-1)?.view).toMatchObject({ plan: { run: { waitingFor: 'approval' } } });
    c.hermes.approval('run-chat-1', false);
    expect(runOf(id).waitingFor).toBeUndefined();
  });

  it('pauses after the current step when the flag goes off, and goes on when it is back', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    await c.flag(false);
    await done(c, id, 's1');
    expect(sends(c)).toEqual(['s1:1']);
    expect(runOf(id)).toMatchObject({ status: 'running', steps: { s1: { state: 'done' } } });
    await c.flag(true);
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });

  it('leaves a run alone while Boundary is on another stack', async () => {
    const c = computer();
    const id = await atStep2(c);
    // The location changes while the step before is still executing.
    await c.stack(true, 'plans:ssh:there');
    await done(c, id, 's2');
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    expect(runOf(id)).toMatchObject({ status: 'running', waitingFor: 'stack' });
    await c.stack(true, 'plans:local:here');
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).waitingFor).toBeUndefined();
  });
});

describe('answers', () => {
  it('takes one answer to a hold, and refuses what the hold does not offer', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    await done(c, id, 's1', 'blocked', 'Which broom?');
    const hold = runOf(id).hold!;
    expect(hold.text).toBe('Which broom?');
    const answer = (choice: 'reply' | 'go' | 'skip', note?: string, holdId = hold.id) =>
      c.host.answer({ runId: id, holdId, answer: { choice, ...(note ? { note } : {}) } });
    expect(answer('reply')).toEqual({ success: false, error: 'Write a reply first.' });
    expect(answer('reply', '   ')).toMatchObject({ success: false });
    expect(answer('reply', 'x'.repeat(PLAN_NOTE_MAX + 1))).toMatchObject({ success: false });
    expect(answer('go')).toMatchObject({ success: false });
    expect(answer('skip', undefined, 'other')).toMatchObject({ success: false });
    expect(answer('reply', 'The wide one.')).toMatchObject({ success: true });
    expect(answer('skip')).toMatchObject({ success: false });
    await flush();
    expect(sends(c)).toEqual(['s1:1', 's1:2']);
    expect(c.hermes.prompts[1]).toContain('The wide one.');
  });

  it('acts on an answer given the moment the hold shows, before the run has parked', async () => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch({
      onChanged: ({ view }) => {
        const run = view.state === 'ok' ? view.plan.run : undefined;
        if (run?.hold && !run.answer) c.host.answer({ runId: run.id, holdId: run.hold.id, answer: { choice: 'go' } });
      },
    });
    await start(c);
    expect(sends(c)).toEqual(['s1:1']);
  });

  it('acts on an answer that came while the app was closing', async () => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const id = await start(c);
    c.tearingDown = true;
    c.host.answer({ runId: id, holdId: runOf(id).hold!.id, answer: { choice: 'go' } });
    await c.quit();
    await c.launch();
    expect(sends(c)).toEqual(['s1:1']);
  });
});

describe('stopping', () => {
  const stopped = async (c: Computer, id: string) => {
    await flush();
    expect(runOf(id)).toMatchObject({ status: 'stopped' });
    expect(runOf(id).hold).toBeUndefined();
    expect(runOf(id).waitingFor).toBeUndefined();
    expect(Object.values(runOf(id).steps).map((s) => s.state)).not.toContain('running');
    expect(await liveRows(c)).toEqual([]);
    expect(c.hermes.idle()).toBe(true);
  };

  it('stops a step in flight', async () => {
    const c = computer();
    const id = await atStep2(c);
    expect(c.host.stop(id)).toMatchObject({ success: true, view: { plan: { run: { status: 'stopped' } } } });
    await stopped(c, id);
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });

  it('stays stopped when the step’s turn ended at the same moment', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.hermes.finish('Mopped.');
    c.host.stop(id);
    const { interrupt: _interrupt, ...after } = runOf(id);
    await stopped(c, id);
    expect(runOf(id)).toEqual(after);
  });

  it('stops a run the moment its card shows it, before the journal has it', async () => {
    const c = computer();
    await c.launch({
      onChanged: ({ view }) => {
        if (view.state === 'ok' && view.plan.run?.status === 'running') c.host.stop(view.plan.run.id);
      },
    });
    const result = await c.host.run({ sessionId: CHAT, callId: CALL, chatSummary: '' });
    expect(result).toMatchObject({ success: true, view: { plan: { run: { status: 'stopped' } } } });
    await stopped(c, 'run00001');
    expect(sends(c)).toEqual([]);
  });

  it('stops a held run, by the button or by the hold’s answer', async () => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const id = await start(c);
    expect(c.host.answer({ runId: id, holdId: runOf(id).hold!.id, answer: { choice: 'stop' } })).toMatchObject({ success: true });
    await stopped(c, id);
  });

  it.each(['stack', 'flag'] as const)('stops a run that waits for the %s', async (what) => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    if (what === 'stack') await c.stack(false);
    else await c.flag(false);
    await done(c, id, 's1');
    c.host.stop(id);
    await stopped(c, id);
  });

  it('stops a run of another stack location', async () => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const id = await start(c);
    await c.stack(true, 'plans:ssh:there');
    c.host.stop(id);
    await stopped(c, id);
  });

  it('stops at once while the run’s chat is being created', async () => {
    const c = computer();
    c.hermes.createChat.mockReturnValue(new Promise<never>(() => undefined));
    await c.launch();
    const id = await start(c);
    c.host.stop(id);
    await stopped(c, id);
  });

  /** A journal whose writes take 5 ms, so a stop can fall inside any of them. */
  const slowStore = (): RunStore => {
    const store = memoryStore();
    const slow = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return call(...args);
    };
    return Object.assign(store, { create: slow(store.create.bind(store)), claim: slow(store.claim.bind(store)), write: slow(store.write.bind(store)) });
  };

  it('stops a run at any moment while it starts, parks and holds', async () => {
    rule('s1', CHECK);
    for (let ms = 0; ms <= 60; ms += 3) {
      const chat = `chat-${ms}`;
      openStepPlan(chat, CALL, PROPOSAL);
      changeStepPlan(chat, CALL, 's1', { point: 'before_start', rule: CHECK });
      const c = computer(slowStore());
      await c.launch({ newRunId: () => `run-${ms}` });
      const starting = c.host.run({ sessionId: chat, callId: CALL, chatSummary: '' });
      await vi.advanceTimersByTimeAsync(ms);
      c.host.stop(`run-${ms}`);
      await vi.advanceTimersByTimeAsync(200);
      await starting;
      expect(runOf(`run-${ms}`).status).toBe('stopped');
      expect({ ms, live: await liveRows(c) }).toEqual({ ms, live: [] });
      c.host.suspendForQuit();
    }
  });

  it('acts on an answer at any moment while the run parks', async () => {
    for (let ms = 0; ms <= 30; ms += 2) {
      const chat = `chat-${ms}`;
      openStepPlan(chat, CALL, PROPOSAL);
      changeStepPlan(chat, CALL, 's1', { point: 'before_start', rule: CHECK });
      const c = computer(slowStore());
      await c.launch({ newRunId: () => `run-${ms}` });
      const starting = c.host.run({ sessionId: chat, callId: CALL, chatSummary: '' });
      while (!planOfRun(`run-${ms}`)?.plan.run.hold) await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(ms);
      c.host.answer({ runId: `run-${ms}`, holdId: runOf(`run-${ms}`).hold!.id, answer: { choice: 'go' } });
      await vi.advanceTimersByTimeAsync(300);
      await starting;
      expect({ ms, sent: sends(c) }).toEqual({ ms, sent: ['s1:1'] });
      c.host.suspendForQuit();
    }
  });
});

describe('deleted chats', () => {
  it.each([
    ['the plan’s chat', CHAT],
    ['the run’s chat', 'run-chat-1'],
  ])('stops the run with %s', async (_name, chat) => {
    const c = computer();
    const id = await atStep2(c);
    deleteStepPlans([chat]);
    await flush();
    const last = c.events.at(-1)?.view;
    expect(last).toMatchObject({ plan: { run: { id, status: 'stopped' } } });
    expect(await liveRows(c)).toEqual([]);
    expect(c.hermes.idle()).toBe(true);
    expect(planOfRun(id)?.plan.run.status).toBe(chat === CHAT ? undefined : 'stopped');
  });

  it('follows the run’s chat to the session that replaces it', async () => {
    const c = computer();
    const id = await atStep2(c);
    moveStepPlans('run-chat-1', 'run-chat-9');
    expect(runOf(id).sessionId).toBe('run-chat-9');
    await done(c, id, 's2');
    expect(c.hermes.turn().sessionId).toBe('run-chat-9');
  });
});

describe('what can be run', () => {
  const run = (c: Computer, over = {}) => c.host.run({ sessionId: CHAT, callId: CALL, chatSummary: '', ...over });

  it('refuses with a sentence, and starts nothing', async () => {
    const c = computer();
    await c.launch();
    c.flagOn = false;
    expect(await run(c)).toEqual({ success: false, error: 'Step plans are switched off.' });
    c.flagOn = true;
    expect(await run(c, { callId: 'gone' })).toEqual({ success: false, error: 'This plan is no longer stored.' });
    c.hermes.agentHeld.mockReturnValueOnce(true);
    expect(await run(c)).toEqual({ success: false, error: 'This chat’s agent is being deleted.' });
    expect(await run(c, { chatSummary: 'x'.repeat(PLAN_CHAT_SUMMARY_MAX + 1) })).toMatchObject({ success: false });
    const chats = files.get('step-plans')!.chats as Record<string, Record<string, unknown>>;
    chats[CHAT].later = { format: 99 };
    expect(await run(c, { callId: 'later' })).toMatchObject({ success: false, error: expect.stringContaining('newer version') });
    expect(await liveRows(c)).toEqual([]);
  });

  it('runs a plan once', async () => {
    const c = computer();
    await c.launch();
    const both = await Promise.all([run(c), run(c)]);
    expect(both.map((result) => result.success)).toEqual([true, false]);
    expect(both[1]).toEqual({ success: false, error: 'This plan has already been run.' });
  });

  it('can be run again when the journal would not take it', async () => {
    const c = computer();
    await c.launch();
    const create = c.store.create;
    c.store.create = async () => {
      throw new Error('disk full');
    };
    expect(await run(c)).toMatchObject({ success: false });
    expect(readStepPlan(CHAT, CALL)).not.toHaveProperty('plan.run');
    c.store.create = create;
    expect(await run(c)).toMatchObject({ success: true });
  });

  it('stops a run whose chat could not be created, and says nothing of why in the journal or log', async () => {
    const c = computer();
    c.hermes.createChat.mockRejectedValue(new Error('Title "Shed day" is already in use'));
    await c.launch();
    const id = await start(c);
    await poll(10_000);
    expect(c.hermes.createChat).toHaveBeenCalledTimes(4);
    expect(runOf(id)).toMatchObject({ status: 'stopped', error: expect.stringContaining('chat couldn’t be created') });
    const rows = await Promise.all((await c.store.list({})).map((row) => c.store.get(row.id)));
    expect(JSON.stringify([rows, c.logs])).not.toContain('Shed day');
  });
});

describe('the summary', () => {
  const pending = (c: Computer) => {
    const signals: AbortSignal[] = [];
    c.hermes.summarise.mockImplementation(async (_id: string, signal: AbortSignal) => {
      signals.push(signal);
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      return { error: 'stopped' };
    });
    return signals;
  };

  it('is written for a plan, and its error is passed on', async () => {
    const c = computer();
    await c.launch();
    expect(await c.host.summarise({ sessionId: CHAT, callId: CALL })).toEqual({ success: true, summary: 'Tidy.' });
    c.hermes.summarise.mockResolvedValue({ error: 'No model.' });
    expect(await c.host.summarise({ sessionId: CHAT, callId: CALL })).toEqual({ success: false, error: 'No model.' });
  });

  it('is cancelled by another for the same plan, and by running the plan', async () => {
    const c = computer();
    await c.launch();
    const signals = pending(c);
    const first = c.host.summarise({ sessionId: CHAT, callId: CALL });
    const second = c.host.summarise({ sessionId: CHAT, callId: CALL });
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(await first).toMatchObject({ success: false });
    await start(c);
    expect(signals[1].aborted).toBe(true);
    expect(await second).toMatchObject({ success: false });
  });

  it('ends when it is cancelled', async () => {
    const c = computer();
    await c.launch();
    const signals = pending(c);
    const summary = c.host.summarise({ sessionId: CHAT, callId: CALL });
    c.host.cancelSummary({ sessionId: CHAT, callId: 'another' });
    expect(signals[0].aborted).toBe(false);
    c.host.cancelSummary({ sessionId: CHAT, callId: CALL });
    expect(await summary).toMatchObject({ success: false });
  });
});

describe('a launch after a crash', () => {
  const RUN: PlanRunState = {
    id: 'crash001',
    status: 'running',
    sessionId: null,
    chatSummary: '',
    steps: { s1: { state: 'waiting' }, s2: { state: 'waiting' }, s3: { state: 'waiting' } },
  };

  it('starts a run that was stored and never reached the journal', async () => {
    attachRun(CHAT, CALL, RUN);
    const c = computer();
    await c.launch();
    expect(sends(c)).toEqual(['s1:1']);
  });

  it('stops one the journal has lost part way', async () => {
    attachRun(CHAT, CALL, { ...RUN, status: 'held', sessionId: 'run-chat-1', hold: { id: 'h', stepId: 's1', kind: 'failed', nextAttempt: 2 } });
    const c = computer();
    await c.launch();
    expect(runOf(RUN.id).status).toBe('stopped');
    expect(sends(c)).toEqual([]);
  });

  it.each(['stopped', 'failed', 'interrupted'] as const)('stops one the journal has as %s', async (status) => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const id = await start(c);
    await c.quit();
    const [row] = await liveRows(c);
    await c.store.claim(row.id, row.claim);
    await c.store.write(row.id, row.claim + 1, { run: { status } });
    await c.launch();
    expect(runOf(id).status).toBe('stopped');
  });

  it('ends a durable run whose stored run was stopped, or whose plan is gone', async () => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const id = await start(c);
    await c.quit();
    updateRun(id, (run) => ({ ...run, status: 'stopped' }));
    await c.launch();
    expect(await liveRows(c)).toEqual([]);
    expect(sends(c)).toEqual([]);
    expect(runOf(id).status).toBe('stopped');
  });

  it('leaves a held run of another stack location held', async () => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const id = await start(c);
    await c.quit();
    c.scope = 'plans:ssh:there';
    await c.launch();
    expect(runOf(id).status).toBe('held');
    expect(await liveRows(c)).toHaveLength(1);
  });

  it('picks up a run whose journal write was refused', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    const write = c.store.write.bind(c.store);
    c.store.write = async () => {
      throw new Error('disk full');
    };
    c.host.report({ runId: id, stepId: 's1', summary: 'Did it', outcome: 'done' });
    c.hermes.finish();
    await poll(120_000);
    c.store.write = write;
    await poll(120_000);
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
  });
});

describe('an answer given while the step can’t be sent', () => {
  const pause = (c: Computer, what: string, paused: boolean) => (what === 'stack' ? c.stack(!paused) : c.flag(!paused));

  it.each(
    (['stack', 'flag'] as const).flatMap((what) =>
      (['reply', 'retry'] as const).flatMap((choice) => [false, true].map((relaunch) => ({ what, choice, relaunch })))
    )
  )('sends a $choice given while the $what is off once it is back (relaunch: $relaunch)', async ({ what, choice, relaunch }) => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    await done(c, id, 's1', choice === 'reply' ? 'blocked' : 'failed', choice === 'reply' ? 'Which broom?' : undefined);
    await pause(c, what, true);
    const given = { choice, ...(choice === 'reply' ? { note: 'The wide one.' } : {}) };
    c.host.answer({ runId: id, holdId: runOf(id).hold!.id, answer: given });
    await flush();
    expect(sends(c)).toEqual(['s1:1']);
    if (relaunch) {
      await c.quit();
      await c.launch();
    }
    await pause(c, what, false);
    expect(sends(c)).toEqual(['s1:1', 's1:2']);
    expect(runOf(id)).toMatchObject({ status: 'running', steps: { s1: { state: 'running' } } });
    if (choice === 'reply') expect(c.hermes.prompts[1]).toContain('The wide one.');
  });
});

describe('changing a step whose start the run has read', () => {
  it('refuses a skip or start rule from then on, and still takes a finish rule and a note', async () => {
    rule('s1', CHECK);
    const c = computer();
    await c.launch();
    const id = await start(c);
    const change = (stepId: string, to: StepChange) => changeStepPlan(CHAT, CALL, stepId, to);
    expect(change('s1', { skip: true })).toBeNull();
    expect(change('s2', { skip: true })).toMatchObject({ state: 'ok' });
    await c.stack(false);
    c.host.answer({ runId: id, holdId: runOf(id).hold!.id, answer: { choice: 'go' } });
    await flush();
    expect(runOf(id).steps.s1.state).toBe('waiting');
    expect(change('s1', { skip: true })).toBeNull();
    expect(change('s1', { point: 'before_start', rule: null })).toBeNull();
    expect(change('s1', { point: 'after_finish', rule: { point: 'after_finish', kind: 'show_result' } })).toMatchObject({ state: 'ok' });
    expect(change('s1', { note: 'Use the wide broom.' })).toMatchObject({ state: 'ok' });
    await c.stack(true);
    expect(sends(c)).toEqual(['s1:1']);
    expect(c.hermes.prompts[0]).toContain('Use the wide broom.');
    await done(c, id, 's1');
    expect(runOf(id).hold).toMatchObject({ stepId: 's1', kind: 'after_step' });
  });
});

describe('stopping a step that Hermes still has', () => {
  /** Step 2 in flight when Boundary quit, and a launch that finds the stack not ready yet. */
  async function relaunched(c: Computer, down?: 'kill'): Promise<string> {
    const id = await atStep2(c);
    c.quitStopsStack = down !== undefined;
    await c.quit(down);
    c.stackUp = false;
    await c.launch();
    return id;
  }

  it.each([false, true])('interrupts it once the stack is ready (after another quit: %s)', async (again) => {
    const c = computer();
    const id = await relaunched(c);
    c.host.stop(id);
    await flush();
    expect(c.hermes.interrupted).toEqual([]);
    if (again) {
      await c.quit();
      await c.launch();
    }
    await c.stack(true);
    expect(c.hermes.interrupted).toEqual(['run-chat-1']);
    expect(c.hermes.session('run-chat-1').running).toBe(false);
    expect(runOf(id).status).toBe('stopped');
    expect(runOf(id)).not.toHaveProperty('interrupt');
    await c.stack(true);
    expect(c.hermes.interrupted).toHaveLength(1);
  });

  it('keeps Hermes from continuing it after a crash', async () => {
    const c = computer();
    const id = await relaunched(c, 'kill');
    c.host.stop(id);
    await c.stack(true);
    // The chat screen opens the run's chat.
    await c.hermes.gateway.resumeSession('run-chat-1');
    c.hermes.continueTurn('run-chat-1', c.hermes.prompts[1]);
    expect(c.hermes.session('run-chat-1').running).toBe(false);
  });

  it('asks again until Hermes has been told', async () => {
    const c = computer();
    const id = await relaunched(c);
    c.hermes.connected = false;
    c.host.stop(id);
    await c.stack(true);
    expect(runOf(id)).toHaveProperty('interrupt', true);
    c.hermes.connected = true;
    await poll();
    expect(c.hermes.interrupted).toEqual(['run-chat-1']);
    expect(runOf(id)).not.toHaveProperty('interrupt');
  });

  it('leaves a turn of the user’s in the run’s chat alone', async () => {
    const c = computer();
    const id = await relaunched(c);
    c.host.stop(id);
    c.hermes.session('run-chat-1').rows.push({ role: 'assistant', text: 'Mopped.' }, { role: 'user', text: 'And the roof?' });
    await c.stack(true);
    expect(c.hermes.interrupted).toEqual([]);
    expect(runOf(id)).not.toHaveProperty('interrupt');
  });

  it('interrupts a turn whose prompt has no row yet', async () => {
    const c = computer();
    const id = await relaunched(c);
    c.hermes.gateway.readTranscript = vi.fn(async () => ({
      runtimeId: 'rt-run-chat-1',
      rows: [{ role: 'assistant', text: 'Hello.' }],
      running: true,
      continuedAt: null,
      liveBefore: true,
    }));
    c.host.stop(id);
    await c.stack(true);
    expect(c.hermes.interrupted).toEqual(['run-chat-1']);
  });

  it('waits for the run’s own stack', async () => {
    const c = computer();
    const id = await relaunched(c);
    c.host.stop(id);
    await c.stack(true, 'plans:ssh:there');
    expect(c.hermes.interrupted).toEqual([]);
    await c.stack(true, 'plans:local:here');
    expect(c.hermes.interrupted).toEqual(['run-chat-1']);
  });

  it('interrupts a turn sent by this launch when the connection was down at Stop', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.hermes.connected = false;
    c.host.stop(id);
    await flush();
    expect(c.hermes.session('run-chat-1').running).toBe(true);
    c.hermes.connected = true;
    await poll();
    expect(c.hermes.session('run-chat-1').running).toBe(false);
  });

  it('interrupts it when the plan’s chat is deleted, though the plan goes with it', async () => {
    const c = computer();
    c.quitStopsStack = false;
    await atStep2(c);
    await c.quit();
    await c.launch();
    deleteStepPlans([CHAT]);
    await flush();
    expect(c.hermes.interrupted).toEqual(['run-chat-1']);
  });

  it('has nothing to interrupt for a held run', async () => {
    const c = computer();
    await c.launch();
    const id = await start(c);
    await done(c, id, 's1', 'blocked', 'Which broom?');
    c.host.stop(id);
    await flush();
    expect(c.hermes.interrupted).toEqual([]);
    expect(runOf(id)).not.toHaveProperty('interrupt');
  });
});

describe('losing Hermes while Boundary stays open', () => {
  it.each([false, true])('waits for the turn Hermes continues after a crash (seen as down: %s)', async (seen) => {
    const c = computer();
    const id = await atStep2(c);
    c.hermes.stackDown('kill');
    if (seen) await c.stack(false);
    await poll();
    expect(runOf(id)).toMatchObject({ status: 'running', ...(seen ? { waitingFor: 'stack' } : {}) });
    c.hermes.connected = true;
    if (seen) await c.stack(true);
    await poll();
    await poll(60_000);
    expect(sends(c)).toEqual(['s1:1', 's2:1']);
    c.hermes.continueTurn('run-chat-1', c.hermes.prompts[1]);
    await poll();
    expect(c.host.report({ runId: id, stepId: 's2', summary: 'Mopped', outcome: 'done' })).toEqual({ ok: true });
    c.hermes.session('run-chat-1').running = false;
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).steps.s2).toMatchObject({ state: 'done', summary: 'Mopped' });
  });

  it('takes the end of a turn that finished while the connection was down', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.hermes.loseTurn();
    c.hermes.reportRow('run-chat-1', id, 's2');
    c.hermes.session('run-chat-1').running = false;
    await poll();
    c.hermes.connected = true;
    await poll();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).steps.s2).toMatchObject({ state: 'done', summary: 'Row says s2' });
  });

  it('resends a turn that is over with no reply once, and then holds', async () => {
    const c = computer();
    const id = await atStep2(c);
    const silent = async () => {
      c.hermes.session('run-chat-1').running = false;
      c.hermes.turn().end({ end: 'unknown' });
      await flush();
    };
    await silent();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's2:2:again']);
    await silent();
    expect(sends(c)).toHaveLength(3);
    expect(runOf(id)).toMatchObject({ status: 'held', hold: { kind: 'interrupted', stepId: 's2' } });
  });

  it('sends a prompt that was lost on its way again, and gives up after a second loss', async () => {
    const c = computer();
    const id = await atStep2(c);
    const runTurn = vi.fn(async (): Promise<{ end: 'unknown' }> => ({ end: 'unknown' }));
    c.hermes.chats.runTurn = runTurn;
    await done(c, id, 's2');
    await poll();
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(runOf(id)).toMatchObject({ status: 'held', hold: { kind: 'failed', stepId: 's3' } });
  });

  it('stops while it waits to hear of the turn', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.hermes.loseTurn();
    await poll();
    c.host.stop(id);
    await flush();
    expect(await liveRows(c)).toEqual([]);
    c.hermes.connected = true;
    await poll();
    expect(c.hermes.interrupted).toEqual(['run-chat-1']);
  });

  it('notes a cut-off when it quits before it heard of the turn', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.hermes.loseTurn();
    await flush();
    await c.quit();
    expect(runOf(id).cutOff).toEqual({ stepId: 's2', attempt: 1 });
  });
});

describe('what a quit says of the step in flight', () => {
  it('is nothing for a run on another stack', async () => {
    const c = computer();
    const id = await atStep2(c);
    await c.stack(true, 'plans:ssh:there');
    c.tearingDown = true;
    c.host.suspendForQuit();
    expect(runOf(id).cutOff).toBeUndefined();
  });

  it('is nothing for a prompt accepted on another stack', async () => {
    const c = computer();
    const id = await atStep2(c);
    const run = c.hermes.chats.runTurn;
    let accept: () => void = () => undefined;
    c.hermes.chats.runTurn = async (input) => {
      await new Promise<void>((resolve) => (accept = resolve));
      return run(input);
    };
    await done(c, id, 's2');
    await c.stack(true, 'plans:ssh:there');
    c.tearingDown = true;
    c.host.suspendForQuit();
    accept();
    await flush();
    expect(c.hermes.prompts).toHaveLength(3);
    expect(runOf(id).cutOff).toBeUndefined();
  });

  it('is that it was cut off when the prompt was lost on its way as the stack stopped', async () => {
    const c = computer();
    const id = await atStep2(c);
    let lose: (end: { end: 'unknown' }) => void = () => undefined;
    c.hermes.chats.runTurn = () => new Promise((resolve) => (lose = resolve));
    await done(c, id, 's2');
    c.tearingDown = true;
    c.host.suspendForQuit();
    expect(runOf(id).cutOff).toBeUndefined();
    lose({ end: 'unknown' });
    await flush();
    expect(runOf(id).cutOff).toEqual({ stepId: 's3', attempt: 1 });
  });

  it('is taken back when the turn finishes before the stack stops', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.tearingDown = true;
    c.host.suspendForQuit();
    expect(runOf(id).cutOff).toBeDefined();
    c.hermes.finish('Mopped.');
    await flush();
    expect(runOf(id).cutOff).toBeUndefined();
    await c.quit();
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
  });

  it('does not count when the stack outlived the quit', async () => {
    const c = computer();
    const id = await atStep2(c);
    c.tearingDown = true;
    c.host.suspendForQuit();
    expect(runOf(id).cutOff).toBeDefined();
    c.hermes.relaunch();
    c.hermes.session('run-chat-1').rows.push({ role: 'assistant', text: 'Mopped.' });
    c.hermes.session('run-chat-1').running = false;
    await c.launch();
    expect(sends(c)).toEqual(['s1:1', 's2:1', 's3:1']);
    expect(runOf(id).cutOff).toBeUndefined();
  });
});
