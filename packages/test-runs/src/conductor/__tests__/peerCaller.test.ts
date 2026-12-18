import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeerCaller } from '../peerCaller';
import { CALL_RESEND_MS, CARD_ANSWER_MS, HEARTBEAT_MS, QUERY_TIMEOUT_MS, START_ANSWER_MS } from '../../protocol';
import { ReplyAssembler, type ToTester } from '../../protocol';

const RUN = '0123456789abcdef';
const TESTER = 'tester-identity';

function setup(partCards?: boolean, maxPayloadBytes = 4096) {
  const sent: ToTester[] = [];
  let n = 0;
  const transport = {
    maxPayloadBytes,
    send: (_to: unknown, p: unknown) => {
      sent.push(p as ToTester);
      return true;
    },
    subscribe: (): (() => void) => () => undefined,
    isOnline: () => true,
  };
  const caller = new PeerCaller({
    ...(partCards !== undefined ? { partCards } : {}),
    to: { channel: 'a'.repeat(64), peer: TESTER },
    transport,
    run: RUN,
    name: 'Sam',
    clock: { setTimeout, clearTimeout, setInterval, clearInterval },
    newId: () => (++n).toString(16).padStart(16, '0'),
  });
  const reply = (id: string, body: unknown, from = TESTER): void => {
    const text = JSON.stringify(body);
    const size = Math.ceil(text.length / 3);
    const parts = [text.slice(0, size), text.slice(size, size * 2), text.slice(size * 2)];
    parts.forEach((chunk, part) => caller.receive({ t: 'reply', run: RUN, id, part, of: 3, chunk }, from));
  };
  const calls = (): (ToTester & { t: 'call' })[] => sent.filter((m): m is ToTester & { t: 'call' } => m.t === 'call');
  return { caller, sent, reply, calls };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('PeerCaller.request', () => {
  it('resolves once a reply arrives in three parts', async () => {
    const { caller, reply, calls } = setup();
    const p = caller.request('call', { name: 'circle.make', args: { x: 1 } }, 30_000);
    expect(calls()[0]).toMatchObject({ t: 'call', run: RUN, op: 'call', name: 'circle.make', args: { x: 1 } });
    reply(calls()[0].id, { ok: true, data: { a: 1 } });
    await expect(p).resolves.toEqual({ ok: true, data: { a: 1 } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls()).toHaveLength(1);
  });

  it('resends the same payload at 5 s and 10 s, then times out', async () => {
    const { caller, calls } = setup();
    const p = caller.request('query', { name: 'status' }, 12_000);
    const first = { ...calls()[0] };
    await vi.advanceTimersByTimeAsync(CALL_RESEND_MS);
    expect(calls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(CALL_RESEND_MS);
    expect(calls()).toHaveLength(3);
    expect(calls().every((c) => JSON.stringify(c) === JSON.stringify(first))).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(p).resolves.toEqual({ ok: false, error: 'No reply from Sam.' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls()).toHaveLength(3);
  });

  it('ignores a reply from another identity or run', async () => {
    const { caller, reply, calls } = setup();
    const p = caller.request('call', { name: 'x' }, 6_000);
    reply(calls()[0].id, { ok: true, data: {} }, 'someone-else');
    caller.receive({ t: 'reply', run: 'fedcba9876543210', id: calls()[0].id, part: 0, of: 1, chunk: '{"ok":true,"data":{}}' }, TESTER);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(p).resolves.toEqual({ ok: false, error: 'No reply from Sam.' });
  });

  it('forgets partial parts when a request times out', async () => {
    const { caller, calls } = setup();
    const forget = vi.spyOn(ReplyAssembler.prototype, 'forget');
    const p = caller.request('call', { name: 'x' }, 1_000);
    const id = calls()[0].id;
    caller.receive({ t: 'reply', run: RUN, id, part: 0, of: 2, chunk: '{"ok":' }, TESTER);
    await vi.advanceTimersByTimeAsync(1_000);
    await p;
    expect(forget).toHaveBeenCalledWith(id);
    forget.mockRestore();
  });

  it.each([['not json'], ['{"ok":"yes"}'], ['[1]'], ['{"ok":true}']])('treats bad reply %s as an error', async (text) => {
    const { caller, calls } = setup();
    const p = caller.request('call', { name: 'x' }, 30_000);
    caller.receive({ t: 'reply', run: RUN, id: calls()[0].id, part: 0, of: 1, chunk: text }, TESTER);
    await expect(p).resolves.toEqual({ ok: false, error: 'Bad reply from Sam.' });
  });

  it('times out a ping with no reply', async () => {
    const { caller } = setup();
    const p = caller.request('ping', {}, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toEqual({ ok: false, error: 'No reply from Sam.' });
  });
});

describe('end after the run ended', () => {
  it('resolves ended when end times out after stopped', async () => {
    const { caller, calls } = setup();
    caller.receive({ t: 'stopped', run: RUN, by: 'silence' }, TESTER);
    const p = caller.request('end', {}, 3_000);
    expect(calls()[0].op).toBe('end');
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toEqual({ ok: true, data: { removed: [], failed: [], ended: 'silence' } });
  });

  it('resolves ended no reply when end times out and stopped was never seen', async () => {
    const { caller } = setup();
    const p = caller.request('end', {}, 3_000);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toEqual({ ok: true, data: { removed: [], failed: [], ended: 'no reply' } });
  });

  it('does not rewrite other ops after stopped', async () => {
    const { caller } = setup();
    caller.receive({ t: 'stopped', run: RUN, by: 'quit' }, TESTER);
    const p = caller.request('call', { name: 'x' }, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toMatchObject({ ok: false });
  });
});

describe('PeerCaller.start', () => {
  const msg = { pkg: { id: 'p', hash: 'h' }, role: 'r', title: 't', asks: 1, minutes: 2, from: 'Dev' };

  it('resolves ok on started', async () => {
    const { caller, sent } = setup();
    const p = caller.start(msg);
    expect(sent[0]).toEqual({ t: 'start', run: RUN, ...msg });
    caller.receive({ t: 'started', run: RUN, ok: true }, TESTER);
    await expect(p).resolves.toEqual({ ok: true });
  });

  it('passes on a refusal reason', async () => {
    const { caller } = setup();
    const p = caller.start(msg);
    caller.receive({ t: 'started', run: RUN, ok: false, reason: 'busy' }, TESTER);
    await expect(p).resolves.toEqual({ ok: false, reason: 'busy' });
  });

  it('ignores started from another identity and gives no answer on timeout', async () => {
    const { caller } = setup();
    const p = caller.start(msg);
    caller.receive({ t: 'started', run: RUN, ok: true }, 'other');
    await vi.advanceTimersByTimeAsync(START_ANSWER_MS + 10_000);
    await expect(p).resolves.toEqual({ ok: false, reason: 'no answer' });
  });
});

describe('stopped, heartbeat and executor', () => {
  it('fires onStopped for the bound identity only, and unsubscribes', () => {
    const { caller } = setup();
    const fn = vi.fn();
    const off = caller.onStopped(fn);
    caller.receive({ t: 'stopped', run: 'fedcba9876543210', by: 'tester' }, TESTER);
    caller.receive({ t: 'stopped', run: RUN, by: 'tester' }, 'someone-else');
    expect(fn).not.toHaveBeenCalled();
    caller.receive({ t: 'stopped', run: RUN, by: 'tester' }, TESTER);
    expect(fn).toHaveBeenCalledWith('tester');
    off();
    caller.receive({ t: 'stopped', run: RUN, by: 'quit' }, TESTER);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('pings every 30 s until stopped', async () => {
    const { caller, calls } = setup();
    const stop = caller.heartbeat();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    const ids = (): number => new Set(calls().map((c) => c.id)).size;
    expect(calls().every((c) => c.op === 'ping')).toBe(true);
    expect(ids()).toBe(1);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(ids()).toBe(2);
    stop();
    const before = calls().length;
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 3);
    expect(ids()).toBe(2);
    expect(calls().length - before).toBeLessThanOrEqual(2);
  });

  it('executor.ask sends a ready card and returns its answer', async () => {
    const { caller, reply, calls } = setup();
    const card = { kind: 'ready' as const, step: 'r', where: 'Open the chat', watch: 'The reply' };
    const p = caller.executor().ask(card);
    expect(calls()[0]).toMatchObject({ op: 'ask', card });
    reply(calls()[0].id, { ok: true, data: { answer: 'not-now' } });
    await expect(p).resolves.toBe('not-now');
  });

  it('executor.ask returns the answer string, null for a real null answer, and throws on a failed reply', async () => {
    const { caller, reply, calls } = setup();
    const card = { kind: 'question' as const, step: 's', ask: 'ok?', answers: ['yes', 'no'] };
    const p = caller.executor().ask(card);
    expect(calls()[0]).toMatchObject({ op: 'ask', card });
    reply(calls()[0].id, { ok: true, data: { answer: 'yes' } });
    await expect(p).resolves.toBe('yes');

    const unanswered = caller.executor().ask(card);
    reply(calls()[1].id, { ok: true, data: { answer: null } });
    await expect(unanswered).resolves.toBeNull();

    const refused = caller.executor().ask(card);
    reply(calls()[2].id, { ok: false, error: 'A card is already open.' });
    await expect(refused).rejects.toThrow('A card is already open.');

    const q = caller.executor().ask(card);
    const caught = q.catch((err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(CARD_ANSWER_MS + 10_000);
    await expect(caught).resolves.toBe('No reply from Sam.');
  });

  it('executor.ask passes on an approval the tester allowed at start', async () => {
    const { caller, reply, calls } = setup();
    const p = caller.executor().ask({ kind: 'approval', step: 's', action: 'circle.join', args: {} });
    reply(calls()[0].id, { ok: true, data: { answer: 'allowed', atStart: true } });
    await expect(p).resolves.toEqual({ answer: 'allowed', atStart: true });
  });

  it('fails a call too large for one signal at once, without sending it', async () => {
    const { caller, calls } = setup();
    const p = caller.request('call', { name: 'chat.post', args: { text: 'x'.repeat(5_000) } }, 30_000);
    await expect(p).resolves.toEqual({ ok: false, error: 'This step’s data is too large to send.' });
    expect(calls()).toEqual([]);
    const card = { kind: 'question' as const, step: 's', ask: 'é'.repeat(2_100), answers: ['yes'] };
    await expect(caller.executor().ask(card)).rejects.toThrow('This step’s data is too large to send.');
    expect(calls()).toEqual([]);
  });

  it('passes a tester’s code through to the runner', async () => {
    const { caller, reply, calls } = setup();
    const a = caller.executor().act('circle.demote', {}, 7_000);
    reply(calls()[0].id, { ok: false, error: 'Last admin', code: 'last-admin' });
    await expect(a).resolves.toEqual({ ok: false, error: 'Last admin', code: 'last-admin' });
  });

  it('executor.act, query and observe map to protocol ops', async () => {
    const { caller, reply, calls } = setup();
    const ex = caller.executor();
    const a = ex.act('circle.make', { n: 1 }, 7_000);
    expect(calls()[0]).toMatchObject({ op: 'call', name: 'circle.make', args: { n: 1 } });
    reply(calls()[0].id, { ok: true, data: { id: 'c' } });
    await expect(a).resolves.toEqual({ ok: true, data: { id: 'c' } });

    const q = ex.query('status', {});
    expect(calls()[1]).toMatchObject({ op: 'query', name: 'status', args: {} });
    reply(calls()[1].id, { ok: true, data: { up: true } });
    await expect(q).resolves.toEqual({ ok: true, data: { up: true } });

    const o = ex.observe(4);
    expect(calls()[2]).toMatchObject({ op: 'observe', since: 4 });
    reply(calls()[2].id, { ok: true, data: { events: [{ seq: 5, kind: 'k', data: {} }], next: 6 } });
    await expect(o).resolves.toEqual({ events: [{ seq: 5, kind: 'k', data: {} }], next: 6 });

    const f = ex.observe(9);
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
    await expect(f).resolves.toEqual({ events: [], next: 9 });
  });
});

describe('fix round 1', () => {
  const msg = { pkg: { id: 'p', hash: 'h' }, role: 'r', title: 't', asks: 1, minutes: 2, from: 'Dev' };

  it('resends the identical start every 5 s until started', async () => {
    const { caller, sent } = setup();
    const p = caller.start(msg);
    await vi.advanceTimersByTimeAsync(CALL_RESEND_MS);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    caller.receive({ t: 'started', run: RUN, ok: true }, TESTER);
    await expect(p).resolves.toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
  });

  it('stops resending the start once the start card has timed out on the tester, then waits out the rest', async () => {
    const { caller, sent } = setup();
    const p = caller.start(msg);
    let settled = false;
    void p.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(START_ANSWER_MS);
    const n = sent.length;
    // The first send and a resend every 5 s before the 120 s mark.
    expect(n).toBe(START_ANSWER_MS / CALL_RESEND_MS);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent.length).toBe(n);
    expect(settled).toBe(false);
    caller.receive({ t: 'started', run: RUN, ok: false, reason: 'declined' }, TESTER);
    await expect(p).resolves.toEqual({ ok: false, reason: 'declined' });
  });

  it('sends a fresh start after a timed-out start', async () => {
    const { caller, sent } = setup();
    const first = caller.start(msg);
    await vi.advanceTimersByTimeAsync(START_ANSWER_MS + 10_000);
    await expect(first).resolves.toEqual({ ok: false, reason: 'no answer' });
    const before = sent.length;
    const second = caller.start(msg);
    expect(second).not.toBe(first);
    expect(sent.length).toBe(before + 1);
    caller.receive({ t: 'started', run: RUN, ok: true }, TESTER);
    await expect(second).resolves.toEqual({ ok: true });
  });

  it('is single-flight', async () => {
    const { caller, sent } = setup();
    const a = caller.start(msg);
    const b = caller.start(msg);
    expect(b).toBe(a);
    expect(sent).toHaveLength(1);
    caller.receive({ t: 'started', run: RUN, ok: true }, TESTER);
    await expect(a).resolves.toEqual({ ok: true });
  });

  it('resolves pending requests except end when stopped arrives', async () => {
    const { caller, calls } = setup();
    const ask = caller.executor().ask({ kind: 'question', step: 's', ask: 'q', answers: ['a'] });
    const call = caller.request('call', { name: 'x' }, 30_000);
    const end = caller.request('end', {}, 3_000);
    caller.receive({ t: 'stopped', run: RUN, by: 'setting' }, TESTER);
    await expect(ask).rejects.toThrow('Sam’s machine stopped the run (setting).');
    await expect(call).resolves.toEqual({ ok: false, error: 'Sam’s machine stopped the run (setting).' });
    const n = calls().length;
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(end).resolves.toEqual({ ok: true, data: { removed: [], failed: [], ended: 'setting' } });
    expect(calls().length - n).toBeLessThanOrEqual(1);
  });

  it('sends no heartbeat pings after stopped', async () => {
    const { caller, calls } = setup();
    caller.heartbeat();
    caller.receive({ t: 'stopped', run: RUN, by: 'quit' }, TESTER);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 3);
    expect(calls()).toHaveLength(0);
  });
});

describe('PeerCaller.close', () => {
  it('resolves pending requests and a pending start at once and clears every timer', async () => {
    const { caller, sent } = setup();
    const start = caller.start({ pkg: { id: 'p', hash: 'h' }, role: 'member', title: 'T', asks: 0, minutes: 1, from: 'Dana' });
    const ask = caller.request('ask', {}, CARD_ANSWER_MS);
    const end = caller.request('end', {}, QUERY_TIMEOUT_MS);
    const stopHeartbeat = caller.heartbeat();
    caller.close();
    await expect(start).resolves.toEqual({ ok: false, reason: 'no answer' });
    await expect(ask).resolves.toEqual({ ok: false, error: 'The run ended.' });
    await expect(end).resolves.toEqual({ ok: false, error: 'The run ended.' });
    expect(vi.getTimerCount()).toBe(0);
    const count = sent.length;
    await vi.advanceTimersByTimeAsync(START_ANSWER_MS * 3);
    expect(sent).toHaveLength(count);
    stopHeartbeat();
  });

  it('resolves later requests and starts the same way without sending', async () => {
    const { caller, sent } = setup();
    caller.close();
    await expect(caller.request('call', { name: 'chat.post' }, 30_000)).resolves.toEqual({ ok: false, error: 'The run ended.' });
    await expect(
      caller.start({ pkg: { id: 'p', hash: 'h' }, role: 'member', title: 'T', asks: 0, minutes: 1, from: 'Dana' }),
    ).resolves.toEqual({ ok: false, reason: 'no answer' });
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts no heartbeat once closed', async () => {
    const { caller, sent } = setup();
    caller.close();
    caller.heartbeat();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2);
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('PeerCaller part cards', () => {
  const card = { kind: 'ready' as const, step: 'r1', where: 'Chat', watch: 'Card', title: 'One question', do: ['Pick Green'] };

  it('ask sends the card through cardForTester with the host’s part-cards decision', async () => {
    const old = setup(false);
    const a = old.caller.executor().ask(card).catch((): null => null);
    expect(old.calls()[0].card).toEqual({ kind: 'ready', step: 'r1', where: 'Chat', watch: 'Card' });

    const current = setup(true);
    const b = current.caller.executor().ask(card).catch((): null => null);
    expect(current.calls()[0].card).toEqual(card);
    old.caller.close();
    current.caller.close();
    await Promise.all([a, b]);
  });
});

describe('PeerCaller and the transport’s limit', () => {
  it('a call over the transport’s maxPayloadBytes fails its step without sending', async () => {
    const { caller, sent } = setup(undefined, 512);
    const r = await caller.executor().act('make', { text: 'x'.repeat(1000) }, 1_000);
    expect(r).toEqual({ ok: false, error: 'This step’s data is too large to send.' });
    expect(sent).toEqual([]);
  });

  it('the same call is sent on a transport that fits it', async () => {
    const { caller, calls } = setup(undefined, 4096);
    void caller.executor().act('make', { text: 'x'.repeat(1000) }, 1_000);
    expect(calls()).toHaveLength(1);
    caller.close();
  });
});

describe('PeerCaller stoppedError', () => {
  it('uses the host’s text for a call the tester’s machine stopped', async () => {
    const transport = { maxPayloadBytes: 4096, send: () => true, subscribe: (): (() => void) => () => undefined, isOnline: () => true };
    const caller = new PeerCaller({
      to: { channel: 'c', peer: TESTER },
      transport,
      run: RUN,
      name: 'Sam',
      clock: { setTimeout, clearTimeout, setInterval, clearInterval },
      newId: () => '0000000000000001',
      stoppedError: (name, by) => `${name}’s Mac stopped the run (${by}).`,
    });
    const call = caller.executor().act('make', {}, 1_000);
    caller.receive({ t: 'stopped', run: RUN, by: 'tester' }, TESTER);
    await expect(call).resolves.toEqual({ ok: false, error: 'Sam’s Mac stopped the run (tester).' });
  });
});
