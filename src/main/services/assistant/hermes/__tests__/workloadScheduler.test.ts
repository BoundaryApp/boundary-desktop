import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesHeldTurn } from '../../../../../shared/types/hermesChat';

const logged = vi.hoisted(() => [] as Array<{ message: string; data: Record<string, unknown> }>);
vi.mock('../../../../persistDebugLog', () => ({
  persistDebugLog: (_area: string, message: string, data: Record<string, unknown> = {}) => {
    logged.push({ message, data });
  },
}));

import {
  admittedTurns,
  heldTurnRequestIdsForTests,
  holdLineForApply,
  joinTurnLine,
  resetWorkloadSchedulerForTests,
  runHeldTurnNow,
  setTurnLimit,
  turnApplyEnded,
  type TurnNeed,
  type TurnSlot,
} from '../workloadScheduler';

const LM = 'http://127.0.0.1:1234';
const OLLAMA = 'http://127.0.0.1:11434';
const NONE: TurnNeed = { kind: 'none' };
const local = (limit = 1, server = LM): TurnNeed => ({ kind: 'server', server, limit });
const change = (model = 'big'): TurnNeed => ({ kind: 'switch', model });

interface PlaceOptions {
  sentAt?: number;
  chat?: string;
  hidden?: boolean;
  alone?: boolean;
}

function place(requestId: string, opts: PlaceOptions = {}) {
  const controller = new AbortController();
  const turn = joinTurnLine({
    requestId,
    sessionIds: [opts.chat ?? `s-${requestId}`, `stored-${opts.chat ?? requestId}`],
    sentAt: opts.sentAt ?? Date.now(),
    signal: controller.signal,
    ...(opts.hidden ? { hidden: true } : {}),
    ...(opts.alone ? { alone: true } : {}),
  });
  return { controller, turn };
}

/** A send that has checked what it needs: it goes ahead, or waits and checks the same again. */
function send(requestId: string, need: TurnNeed, opts: PlaceOptions = {}) {
  const { controller, turn } = place(requestId, opts);
  const held: HermesHeldTurn[] = [];
  let slot: TurnSlot | null = null;
  expect(turn.enter()).toBe(true);
  const started = turn.claim(need);
  if (!started) void turn.wait((info) => held.push(info)).then((result) => (slot = result));
  return {
    controller,
    turn,
    held,
    started,
    slot: () => slot,
    end: () => turn.leave(),
    /** Its place in line came up, and it checked again. */
    goOn: (next: TurnNeed = need) => turn.claim(next),
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-12T10:00:00Z'));
  logged.length = 0;
});
afterEach(() => {
  resetWorkloadSchedulerForTests();
  vi.useRealTimers();
});

describe('turns on a local model server', () => {
  it('start up to the limit, and the rest wait in order', async () => {
    const a = send('a', local());
    const b = send('b', local());
    const c = send('c', local());
    expect([a.started, b.started, c.started]).toEqual([true, false, false]);
    expect(b.held.at(-1)).toEqual({ position: 1, ahead: 1, limit: 1, runningSessionIds: ['s-a'], waitingFor: 'server' });
    expect(c.held.at(-1)).toEqual({ position: 2, ahead: 2, limit: 1, runningSessionIds: ['s-a'], waitingFor: 'server' });
    expect(heldTurnRequestIdsForTests()).toEqual(['b', 'c']);

    vi.advanceTimersByTime(4_000);
    a.end();
    await flush();
    expect(b.slot()).toMatchObject({ kind: 'admitted', waitedMs: 4_000 });
    expect(b.goOn()).toBe(true);
    expect(c.slot()).toBeNull();
    expect(c.held.at(-1)).toMatchObject({ position: 1, ahead: 1, runningSessionIds: ['s-b'] });
    b.end();
    await flush();
    expect(c.slot()?.kind).toBe('admitted');
  });

  it('free their slot once, however often they end', async () => {
    const a = send('a', local());
    const b = send('b', local());
    const c = send('c', local());
    a.end();
    a.end();
    await flush();
    expect(b.slot()?.kind).toBe('admitted');
    expect(c.slot()).toBeNull();
  });

  it('are withdrawn when stopped, and the next one moves up', async () => {
    const a = send('a', local());
    const b = send('b', local());
    const c = send('c', local());
    b.controller.abort('stopped');
    await flush();
    expect(b.slot()).toMatchObject({ kind: 'withdrawn', reason: 'stopped' });
    expect(c.held.at(-1)).toMatchObject({ position: 1, ahead: 1 });
    expect(heldTurnRequestIdsForTests()).toEqual(['c']);
    // Its own end changes nothing more.
    b.end();
    expect(c.slot()).toBeNull();
    a.end();
    await flush();
    expect(c.slot()?.kind).toBe('admitted');
  });

  it('are withdrawn at once when they were stopped before they had to wait', async () => {
    send('a', local());
    const b = place('b');
    b.controller.abort('stopped');
    b.turn.enter();
    expect(b.turn.claim(local())).toBe(false);
    expect((await b.turn.wait()).kind).toBe('withdrawn');
    expect(heldTurnRequestIdsForTests()).toEqual([]);
  });

  it('count each server apart, and take the limit the newest send carries', async () => {
    const a = send('a', local());
    expect(send('b', local(1, OLLAMA)).started).toBe(true);
    const c = send('c', local());
    const d = send('d', local(2));
    await flush();
    // The raised limit lets the oldest one through, not the one that brought it.
    expect(c.slot()?.kind).toBe('admitted');
    expect(d.slot()).toBeNull();
    a.end();
    await flush();
    c.goOn(local(2));
    await flush();
    expect(d.slot()?.kind).toBe('admitted');
  });

  it('don’t hold back a turn that needs no server', () => {
    send('a', local());
    send('b', local());
    expect(send('cloud', NONE).started).toBe(true);
  });

  it('start as soon as the limit is raised in Settings, with no new send', async () => {
    send('a', local());
    const b = send('b', local());
    const c = send('c', local());
    setTurnLimit(LM, 2);
    await flush();
    expect(b.slot()).toMatchObject({ kind: 'admitted' });
    expect(c.slot()).toBeNull();
  });

  it('start in send order though their limit lookups finish out of order', async () => {
    const first = place('first');
    const second = place('second');
    first.turn.enter();
    second.turn.enter();
    expect(second.turn.claim(local())).toBe(false);
    let slot: TurnSlot | null = null;
    void second.turn.wait().then((result) => (slot = result));
    expect(first.turn.claim(local())).toBe(true);
    await flush();
    expect(slot).toBeNull();
    first.turn.leave();
    await flush();
    expect(slot).toMatchObject({ kind: 'admitted' });
  });

  it('take a place by when they were sent, not by when they joined', async () => {
    const running = send('a', local());
    const newer = send('newer', local());
    const older = send('older', local(), { sentAt: Date.now() - 60_000 });
    running.end();
    await flush();
    expect(older.slot()?.kind).toBe('admitted');
    expect(newer.slot()).toBeNull();
  });

  it('don’t wait for an earlier send that was refused before it needed anything', async () => {
    const first = place('first');
    const second = send('second', local());
    expect(second.started).toBe(false);
    first.turn.leave();
    await flush();
    expect(second.slot()?.kind).toBe('admitted');
  });
});

describe('a turn that needs another model', () => {
  it('waits for every running turn and every earlier one, and later turns wait behind it', async () => {
    const a = send('a', local());
    const cloud = send('cloud', NONE);
    const b = send('b', local());
    const s = send('s', change('big'));
    const later = send('later', NONE);
    const laterLocal = send('later-local', local());
    expect([b.started, s.started, later.started, laterLocal.started]).toEqual([false, false, false, false]);
    expect(s.held.at(-1)).toMatchObject({ waitingFor: 'switch', model: 'big', ahead: 3, position: 2 });
    expect(later.held.at(-1)).toMatchObject({ waitingFor: 'switch', model: 'big', ahead: 4 });
    cloud.end();
    a.end();
    await flush();
    expect(b.slot()?.kind).toBe('admitted');
    expect(s.slot()).toBeNull();
    b.goOn();
    b.end();
    await flush();
    expect(s.slot()?.kind).toBe('admitted');
    expect(later.slot()).toBeNull();
    // It applies, and only then do the others get their turn.
    expect(s.goOn()).toBe(true);
    await flush();
    expect(later.slot()).toBeNull();
    expect(s.goOn(local())).toBe(true);
    await flush();
    expect(later.slot()?.kind).toBe('admitted');
    expect(laterLocal.slot()).toBeNull();
    later.goOn();
    s.end();
    await flush();
    expect(laterLocal.slot()?.kind).toBe('admitted');
  });

  it('starts at once when nothing runs, and no turn starts until it has applied', async () => {
    const s = send('s', change());
    expect(s.started).toBe(true);
    const next = place('next');
    expect(next.turn.enter()).toBe(false);
    const restarting = vi.fn();
    const ended = vi.fn();
    void next.turn.applyEnded(restarting).then(ended);
    s.turn.restarting();
    await flush();
    expect(restarting).toHaveBeenCalledOnce();
    expect(ended).not.toHaveBeenCalled();
    s.goOn(NONE);
    await flush();
    expect(ended).toHaveBeenCalledOnce();
    expect(next.turn.enter()).toBe(true);
  });

  it('lets others start when its apply fails', async () => {
    const s = send('s', change());
    const next = place('next');
    const ended = vi.fn();
    void next.turn.applyEnded().then(ended);
    s.end();
    await flush();
    expect(ended).toHaveBeenCalledOnce();
  });

  it('waits for a turn that is still checking what it needs', async () => {
    const p = place('p');
    p.turn.enter();
    const s = send('s', change());
    expect(s.started).toBe(false);
    expect(p.turn.claim(NONE)).toBe(true);
    await flush();
    expect(s.slot()).toBeNull();
    p.turn.leave();
    await flush();
    expect(s.slot()?.kind).toBe('admitted');
  });

  it('frees the turns behind it when it is cancelled', async () => {
    const a = send('a', NONE);
    const s = send('s', change());
    const later = send('later', NONE);
    s.controller.abort('stopped');
    await flush();
    expect(s.slot()?.kind).toBe('withdrawn');
    expect(later.slot()?.kind).toBe('admitted');
    a.end();
  });

  it('two of them take turns, the second checking again after the first', async () => {
    const s1 = send('s1', change('one'));
    s1.goOn(NONE);
    const s2 = send('s2', change('two'));
    const s3 = send('s3', change('three'));
    expect(s3.held.at(-1)).toMatchObject({ waitingFor: 'switch', model: 'three', ahead: 2 });
    s1.end();
    await flush();
    expect(s2.slot()?.kind).toBe('admitted');
    expect(s3.slot()).toBeNull();
    // Another send made the switch it needed: nothing to apply.
    expect(s2.goOn(NONE)).toBe(true);
    s2.end();
    await flush();
    expect(s3.slot()?.kind).toBe('admitted');
  });

  it('goes back to its own place when its check finds it needs a switch after all', async () => {
    const a = send('a', local());
    const b = send('b', local());
    const c = send('c', local());
    a.end();
    await flush();
    expect(b.goOn(change())).toBe(true);
    b.end();
    await flush();
    expect(c.slot()?.kind).toBe('admitted');

    const d = send('d', local());
    const e = send('e', NONE);
    c.goOn();
    c.end();
    await flush();
    expect(d.slot()?.kind).toBe('admitted');
    expect(d.goOn(change())).toBe(false);
    let again: TurnSlot | null = null;
    void d.turn.wait().then((slot) => (again = slot));
    const f = send('f', NONE);
    expect(f.started).toBe(false);
    e.end();
    await flush();
    expect(again).toMatchObject({ kind: 'admitted' });
    expect(f.slot()).toBeNull();
  });
});

describe('turns that share a key at the router', () => {
  it('wait for the running one they would take the chain from, and no longer', async () => {
    const parent = send('parent', local());
    const running = () => admittedTurns().filter((t) => t.requestId === 'parent').map((t) => t.requestId);
    const branch = send('branch', { kind: 'chat', model: 'wide', turns: running });
    expect(branch.started).toBe(false);
    expect(branch.held.at(-1)).toMatchObject({ waitingFor: 'switch', model: 'wide', ahead: 1, runningSessionIds: ['s-parent'] });
    // It holds nobody else back.
    expect(send('other', NONE).started).toBe(true);
    parent.end();
    await flush();
    expect(branch.slot()?.kind).toBe('admitted');
  });

  it('don’t wait for each other while both wait', async () => {
    const parent = send('parent', local());
    const need = (self: string): TurnNeed => ({
      kind: 'chat',
      model: 'm',
      turns: () => admittedTurns().filter((t) => t.requestId !== self && t.decided).map((t) => t.requestId),
    });
    const b1 = send('b1', need('b1'));
    const b2 = send('b2', need('b2'));
    parent.end();
    await flush();
    expect(b1.slot()?.kind).toBe('admitted');
    b1.goOn(NONE);
    b1.end();
    await flush();
    expect(b2.slot()?.kind).toBe('admitted');
  });
});

describe('two sends of one chat', () => {
  it('go in send order, whatever each needs', async () => {
    const first = place('first', { chat: 'x' });
    first.turn.enter();
    const second = send('second', NONE, { chat: 'x' });
    expect(second.started).toBe(false);
    expect(send('other', NONE).started).toBe(true);
    expect(first.turn.claim(NONE)).toBe(true);
    await flush();
    // The first runs; its own chat's next send may be queued behind it at Hermes.
    expect(second.slot()?.kind).toBe('admitted');
  });

  it('are matched by the ids the first moved to', () => {
    const first = place('first', { chat: 'x' });
    first.turn.chat(['x-run', 'x-stored']);
    expect(send('second', NONE, { chat: 'x-run' }).started).toBe(false);
  });
});

describe('a turn stopped before it said what it needs', () => {
  it('lets the turns behind it go at once, and never starts itself', async () => {
    const finding = place('finding', { chat: 'x' });
    const checking = place('checking');
    checking.turn.enter();
    const sameChat = send('same-chat', NONE, { chat: 'x' });
    const s = send('s', change());
    finding.controller.abort('stopped');
    await flush();
    expect(sameChat.slot()?.kind).toBe('admitted');
    sameChat.end();
    checking.controller.abort('stopped');
    await flush();
    expect(s.slot()?.kind).toBe('admitted');
    s.goOn(NONE);
    // Its check ends late: it may not start, or its chain would replace that of a later send.
    expect(checking.turn.claim(NONE)).toBe(false);
    expect((await checking.turn.wait()).kind).toBe('withdrawn');
  });

  it('gives back the slot it was granted', async () => {
    const a = send('a', local());
    const b = send('b', local());
    const c = send('c', local());
    a.end();
    await flush();
    expect(b.slot()?.kind).toBe('admitted');
    b.controller.abort('stopped');
    await flush();
    expect(c.slot()?.kind).toBe('admitted');
  });
});

describe('Run now', () => {
  it('starts a turn over its server’s limit, and it keeps its slot when it checks again', async () => {
    const a = send('a', local());
    const b = send('b', local());
    const c = send('c', local());
    expect(runHeldTurnNow('c')).toBe(true);
    await flush();
    expect(c.slot()?.kind).toBe('admitted');
    expect(c.goOn()).toBe(true);
    expect(b.held.at(-1)).toMatchObject({ position: 1, ahead: 2, runningSessionIds: ['s-a', 's-c'] });
    expect(runHeldTurnNow('c')).toBe(false);
    a.end();
    await flush();
    // c still runs, at the limit of 1.
    expect(b.slot()).toBeNull();
    c.end();
    await flush();
    expect(b.slot()?.kind).toBe('admitted');
    expect(logged.find((l) => l.message === 'turn admitted' && l.data.requestId === 'c')?.data.how).toBe('run-now');
  });

  it('is refused for a switch, for a turn behind one, and for a shared key', async () => {
    send('a', local());
    send('k', { kind: 'chat', model: 'm', turns: () => ['a'] });
    send('s', change());
    const behind = send('behind', local());
    for (const id of ['s', 'behind', 'k', 'unknown']) expect(runHeldTurnNow(id)).toBe(false);
    await flush();
    expect(behind.slot()).toBeNull();
  });

  it('is refused while a model is being applied', async () => {
    const a = send('a', local());
    const b = send('b', local());
    const release = holdLineForApply({ always: true })!;
    expect(runHeldTurnNow('b')).toBe(false);
    release.release();
    expect(runHeldTurnNow('b')).toBe(true);
    a.end();
    b.end();
  });
});

describe('an apply from Settings', () => {
  it('is refused while a turn runs or checks, and not for turns that only wait', async () => {
    const p = place('p');
    // Its chat is still being opened: nothing was decided from the model in use.
    holdLineForApply()!.release();
    p.turn.enter();
    expect(holdLineForApply()).toBeNull();
    p.turn.claim(NONE);
    expect(holdLineForApply()).toBeNull();
    const s = send('s', change());
    p.turn.leave();
    s.end();
    expect(holdLineForApply()).not.toBeNull();
  });

  it('keeps every turn from starting until it ends', async () => {
    const hold = holdLineForApply()!;
    const p = place('p');
    expect(p.turn.enter()).toBe(false);
    const ended = vi.fn();
    const restarting = vi.fn();
    void p.turn.applyEnded(restarting).then(ended);
    const second = holdLineForApply({ always: true })!;
    hold.restarting();
    hold.release();
    hold.release();
    await flush();
    expect(restarting).toHaveBeenCalledOnce();
    expect(ended).not.toHaveBeenCalled();
    second.release();
    await flush();
    expect(ended).toHaveBeenCalledOnce();
  });

  it('makes a turn check again when it ran during the check, though it is over by the claim', async () => {
    const p = place('p');
    p.turn.enter();
    holdLineForApply({ always: true })!.release();
    expect(p.turn.claim(NONE)).toBe(false);
    // Nothing holds it any more, so it may check again at once, and that check stands.
    expect((await p.turn.wait()).kind).toBe('admitted');
    expect(p.turn.claim(NONE)).toBe(true);
    expect(p.turn.checkStands()).toBe(true);
    holdLineForApply({ always: true })!.release();
    expect(p.turn.checkStands()).toBe(false);
  });

  it('makes a turn check again when it ran during the turn’s own apply', async () => {
    const s = send('s', change());
    holdLineForApply({ always: true })!.release();
    expect(s.goOn(NONE)).toBe(false);
    expect((await s.turn.wait()).kind).toBe('admitted');
    expect(s.goOn(NONE)).toBe(true);
  });

  it('can wait for a turn’s own apply to end', async () => {
    await turnApplyEnded();
    const s = send('s', change());
    const ended = vi.fn();
    void turnApplyEnded().then(ended);
    await flush();
    expect(ended).not.toHaveBeenCalled();
    s.goOn(NONE);
    await flush();
    expect(ended).toHaveBeenCalledOnce();
  });
});

it('counts a hidden session ahead of a turn without naming it', () => {
  send('calibration', local(2), { hidden: true });
  send('a', local(2));
  const b = send('b', local(2));
  expect(b.held.at(-1)).toMatchObject({ ahead: 2, limit: 2, runningSessionIds: ['s-a'] });
});

it('logs ids, the server, counts and times only', async () => {
  send('a', local());
  send('b', local());
  send('s', change('secret-model-name'));
  expect(logged.find((l) => l.message === 'turn held')?.data).toEqual({
    requestId: 'b',
    sessionId: 's-b',
    need: 'server',
    server: LM,
    limit: 1,
    running: 1,
    position: 1,
  });
  expect(logged[0].data).toEqual({
    requestId: 'a',
    sessionId: 's-a',
    need: 'server',
    server: LM,
    limit: 1,
    running: 1,
    waitedMs: 0,
    how: 'free',
  });
  expect(logged.some((l) => JSON.stringify(l.data).includes('secret-model-name'))).toBe(false);
});

describe('a plan step’s turn', () => {
  it('has its chat to itself until it ends, and holds back no other chat', async () => {
    const step = send('step', NONE, { chat: 'run', alone: true });
    const message = send('message', NONE, { chat: 'run' });
    expect([step.started, message.started]).toEqual([true, false]);
    expect(message.held.at(-1)).toMatchObject({ waitingFor: 'step', ahead: 1, runningSessionIds: ['run'] });
    expect(runHeldTurnNow('message')).toBe(false);
    expect(send('other', NONE).started).toBe(true);
    step.end();
    await vi.waitFor(() => expect(message.slot()?.kind).toBe('admitted'));
    expect(message.goOn()).toBe(true);
  });

  it('holds back a message that joins ahead of it while it runs', async () => {
    const step = send('step', NONE, { chat: 'run', alone: true, sentAt: 2_000 });
    const stored = send('stored', NONE, { chat: 'run', sentAt: 1_000 });
    expect(stored.started).toBe(false);
    step.end();
    await vi.waitFor(() => expect(stored.slot()?.kind).toBe('admitted'));
  });

  it('lets a message sent before it go first when it hasn’t started', async () => {
    const { turn: step } = place('step', { chat: 'run', alone: true, sentAt: 2_000 });
    expect(step.enter()).toBe(true);
    const stored = send('stored', NONE, { chat: 'run', sentAt: 1_000 });
    expect(stored.started).toBe(false);
    expect(step.claim(NONE)).toBe(false);
    let slot: TurnSlot | null = null;
    void step.wait().then((result) => (slot = result));
    await vi.waitFor(() => expect(stored.slot()?.kind).toBe('admitted'));
    expect(stored.goOn()).toBe(true);
    // Its message is already in, and Hermes queues the step behind it.
    await vi.waitFor(() => expect(slot?.kind).toBe('admitted'));
  });
});
