import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Each store's file, which outlives the Store object as it does across a restart. */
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

import { resetHermesAgentsStoreForTests, setStoredSessionAlias } from '../hermesAgentStore';
import {
  attachRun,
  changeStepPlan,
  deleteStepPlans,
  detachRun,
  moveStepPlans,
  onPlanChatsDeleted,
  onPlanRunChanged,
  openStepPlan,
  planOfRun,
  plansWithRuns,
  readStepPlan,
  reopenStepPlanStoreForTests,
  updateRun,
} from '../stepPlanStore';
import { newStoredPlan, type PlanRunState } from '../../../../../shared/stepPlans';

const PROPOSAL = {
  title: 'Newsletter',
  steps: [
    { title: 'Read notes', detail: 'Six files' },
    { title: 'Send it', detail: 'Garden club list' },
  ],
};
const CHECK = { point: 'before_start', kind: 'check_with_me' };
const SHOW = { point: 'after_finish', kind: 'show_result' };
const RUN: PlanRunState = {
  id: 'k3j9x2ab',
  status: 'running',
  sessionId: null,
  chatSummary: '',
  steps: { s1: { state: 'running' }, s2: { state: 'waiting' } },
};
/** A plan as the version before runs stored it. */
const format1 = () => ({ ...newStoredPlan(PROPOSAL), format: 1 });

type Chats = Record<string, Record<string, unknown>>;
const chats = () => files.get('step-plans')!.chats as Chats;
const rulesOf = (sessionId: string, callId = 'call_0') => {
  const view = openStepPlan(sessionId, callId, PROPOSAL);
  return view.state === 'ok' ? view.plan.nodes.map((n) => n.rules) : view.state;
};

beforeEach(() => {
  files.delete('step-plans');
  reopenStepPlanStoreForTests();
  resetHermesAgentsStoreForTests();
});

describe('step plan store', () => {
  it('keeps changes to different steps across a restart', () => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    changeStepPlan('chat', 'call_0', 's1', { point: 'after_finish', rule: SHOW });
    changeStepPlan('chat', 'call_0', 's2', { point: 'before_start', rule: CHECK });
    reopenStepPlanStoreForTests();
    expect(rulesOf('chat')).toEqual([[SHOW], [CHECK]]);
    expect(chats().chat.call_0).toMatchObject({ format: 2, title: 'Newsletter' });
  });

  it('keeps the same call id in two chats apart', () => {
    openStepPlan('one', 'call_0', PROPOSAL);
    openStepPlan('two', 'call_0', PROPOSAL);
    changeStepPlan('one', 'call_0', 's1', { point: 'before_start', rule: CHECK });
    expect(rulesOf('two')).toEqual([[], []]);
  });

  it('finds a plan saved under a runtime id by the stored id, and moves it there', () => {
    openStepPlan('runtime', 'call_0', PROPOSAL);
    changeStepPlan('runtime', 'call_0', 's1', { point: 'before_start', rule: CHECK });
    setStoredSessionAlias('runtime', 'stored');
    expect(rulesOf('stored')).toEqual([[CHECK], []]);
    expect(Object.keys(chats())).toEqual(['stored']);
    expect(rulesOf('runtime')).toEqual([[CHECK], []]);
  });

  it('leaves a plan from a newer format as it is', () => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    const newer = { format: 3, title: 'Newsletter', nodes: [{ type: 'group' }] };
    files.get('step-plans')!.chats = { chat: { call_0: newer } };
    expect(openStepPlan('chat', 'call_0', PROPOSAL)).toEqual({ state: 'newer' });
    expect(changeStepPlan('chat', 'call_0', 's1', { skip: true })).toEqual({ state: 'newer' });
    expect(chats().chat.call_0).toEqual(newer);
  });

  it('opens a format 1 plan as it is, and writes it as 2 when it gains a run', () => {
    files.set('step-plans', { chats: { chat: { call_0: format1() } } });
    expect(openStepPlan('chat', 'call_0', PROPOSAL)).toEqual({ state: 'ok', plan: format1() });
    expect(chats().chat.call_0).toEqual(format1());
    expect(attachRun('chat', 'call_0', RUN)).toBe(true);
    reopenStepPlanStoreForTests();
    expect(chats().chat.call_0).toMatchObject({ format: 2, run: RUN });
  });

  it('writes a format 1 plan as 2 on a rule change', () => {
    files.set('step-plans', { chats: { chat: { call_0: format1() } } });
    changeStepPlan('chat', 'call_0', 's1', { point: 'before_start', rule: CHECK });
    expect(chats().chat.call_0).toMatchObject({ format: 2 });
  });

  it('gives a plan one run, and none to a plan it does not have or cannot read', () => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    expect(attachRun('chat', 'other', RUN)).toBe(false);
    expect(attachRun('chat', 'call_0', RUN)).toBe(true);
    expect(attachRun('chat', 'call_0', { ...RUN, id: 'second00' })).toBe(false);
    files.get('step-plans')!.chats = { chat: { call_0: { format: 3, nodes: [], run: RUN } } };
    expect(attachRun('chat', 'call_0', RUN)).toBe(false);
    expect(planOfRun(RUN.id)).toBeNull();
  });

  it('finds and updates a run’s plan after the plans move to another chat', () => {
    openStepPlan('old', 'call_0', PROPOSAL);
    attachRun('old', 'call_0', RUN);
    moveStepPlans('old', 'new');
    expect(planOfRun(RUN.id)).toMatchObject({ chatKey: 'new', callId: 'call_0', plan: { run: RUN } });
    updateRun(RUN.id, (run) => ({ ...run, status: 'held' }));
    reopenStepPlanStoreForTests();
    expect(planOfRun(RUN.id)?.plan.run).toEqual({ ...RUN, status: 'held' });
    expect(planOfRun('nobody00')).toBeNull();
  });

  it('keeps the plan that has a run when both chats hold one under the same call', () => {
    openStepPlan('old', 'call_0', PROPOSAL);
    attachRun('old', 'call_0', RUN);
    openStepPlan('new', 'call_0', { ...PROPOSAL, title: 'Other' });
    moveStepPlans('old', 'new');
    expect(planOfRun(RUN.id)).toMatchObject({ chatKey: 'new', plan: { title: 'Newsletter' } });
  });

  it('leaves the store alone when no plan has the run', () => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    const change = vi.fn((run: PlanRunState) => run);
    updateRun('nobody00', change);
    expect(change).not.toHaveBeenCalled();
  });

  it.each([
    { point: 'before_start' as const, rule: CHECK },
    { note: 'Be brief' },
    { model: { slot: 'local' as const } },
    { skip: true },
  ])('refuses %j on a step that has started, and takes it on one still waiting', (change) => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    attachRun('chat', 'call_0', RUN);
    expect(changeStepPlan('chat', 'call_0', 's1', change)).toBeNull();
    expect(changeStepPlan('chat', 'call_0', 's2', change)).toMatchObject({ state: 'ok' });
  });

  it('refuses a change to a step or plan it does not have', () => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    expect(changeStepPlan('chat', 'call_0', 's9', { skip: true })).toBeNull();
    expect(changeStepPlan('chat', 'other', 's1', { skip: true })).toBeNull();
  });

  it('moves plans to the session that replaces the chat’s', () => {
    openStepPlan('old', 'call_0', PROPOSAL);
    changeStepPlan('old', 'call_0', 's1', { point: 'before_start', rule: CHECK });
    moveStepPlans('old', 'new');
    expect(Object.keys(chats())).toEqual(['new']);
    expect(rulesOf('new')).toEqual([[CHECK], []]);
    moveStepPlans('none', 'new');
    expect(Object.keys(chats())).toEqual(['new']);
  });

  it('removes a deleted chat’s plans under either id, and no other chat’s', () => {
    openStepPlan('runtime', 'call_0', PROPOSAL);
    openStepPlan('other', 'call_0', PROPOSAL);
    setStoredSessionAlias('runtime', 'stored');
    deleteStepPlans(['stored']);
    expect(Object.keys(chats())).toEqual(['other']);
  });

  it('says so when a run changes, and not when a change leaves it as it was', () => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    const changed = vi.fn();
    onPlanRunChanged(changed);
    changeStepPlan('chat', 'call_0', 's1', { skip: true });
    expect(changed).not.toHaveBeenCalled();
    attachRun('chat', 'call_0', RUN);
    updateRun(RUN.id, (run) => ({ ...run }));
    expect(changed).toHaveBeenCalledTimes(1);
    updateRun(RUN.id, (run) => ({ ...run, status: 'held' }));
    expect(changed).toHaveBeenLastCalledWith({
      sessionIds: ['chat'],
      callId: 'call_0',
      view: { state: 'ok', plan: expect.objectContaining({ run: { ...RUN, status: 'held' } }) },
    });
    detachRun(RUN.id);
    expect(changed.mock.lastCall![0].view.plan).not.toHaveProperty('run');
    expect(plansWithRuns()).toEqual([]);
    expect(attachRun('chat', 'call_0', RUN)).toBe(true);
  });

  it('reads a stored plan without making one', () => {
    expect(readStepPlan('chat', 'call_0')).toBeNull();
    openStepPlan('chat', 'call_0', PROPOSAL);
    expect(readStepPlan('chat', 'call_0')).toMatchObject({ state: 'ok', plan: { title: 'Newsletter' } });
  });

  it('keeps a run on its own chat when another session replaces that chat’s', () => {
    openStepPlan('chat', 'call_0', PROPOSAL);
    attachRun('chat', 'call_0', { ...RUN, sessionId: 'run-old' });
    moveStepPlans('elsewhere', 'nowhere');
    expect(planOfRun(RUN.id)?.plan.run.sessionId).toBe('run-old');
    moveStepPlans('run-old', 'run-new');
    expect(planOfRun(RUN.id)).toMatchObject({ chatKey: 'chat', plan: { run: { sessionId: 'run-new' } } });
  });

  it('names every id of deleted chats while their plans are still there', () => {
    openStepPlan('stored', 'call_0', PROPOSAL);
    attachRun('stored', 'call_0', RUN);
    setStoredSessionAlias('runtime', 'stored');
    const seen: unknown[] = [];
    onPlanChatsDeleted((ids) => seen.push([...ids].sort(), planOfRun(RUN.id)?.chatKey));
    deleteStepPlans(['runtime']);
    expect(seen).toEqual([['runtime', 'stored'], 'stored']);
    expect(planOfRun(RUN.id)).toBeNull();
  });
});
