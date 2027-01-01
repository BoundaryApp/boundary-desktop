import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createModelGate, type GateRequest, type GateSlot, type ModelGate } from '../modelGate';

const SERVER = 'http://127.0.0.1:1234';
const OTHER = 'http://127.0.0.1:11434';

let clock = 0;
let gate: ModelGate;

beforeEach(() => {
  clock = 1_000;
  gate = createModelGate(() => clock);
});

/** Sends one request and records what its caller has seen so far. */
function send(options: Partial<Omit<GateRequest, 'signal'>> = {}) {
  const controller = new AbortController();
  const sent = {
    slot: null as GateSlot | null,
    abort: () => controller.abort(),
    release: () => {
      if (sent.slot?.kind !== 'granted') throw new Error('no slot to release');
      sent.slot.release();
    },
  };
  void gate
    .acquire({ server: SERVER, limit: 1, sessionKey: null, signal: controller.signal, ...options })
    .then((slot) => {
      sent.slot = slot;
    });
  return sent;
}

/** Lets every pending promise callback run. No timers are involved. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** Releases the running request, then each one admitted after it, and returns the order. */
async function admissionOrder(
  running: ReturnType<typeof send>,
  line: Record<string, ReturnType<typeof send>>,
): Promise<string[]> {
  const order: string[] = [];
  let current = running;
  for (;;) {
    current.release();
    await settle();
    const next = Object.entries(line).find(([name, sent]) => sent.slot?.kind === 'granted' && !order.includes(name));
    if (!next) return order;
    order.push(next[0]);
    current = next[1];
  }
}

describe('the line', () => {
  it('admits up to the limit and queues the rest in arrival order', async () => {
    const a = send();
    const b = send();
    const c = send();
    await settle();
    expect(a.slot).toMatchObject({ kind: 'granted', waitedMs: 0 });
    expect(b.slot).toBeNull();
    expect(c.slot).toBeNull();
    expect(gate.inFlight(SERVER)).toBe(1);
    expect(gate.waiting(SERVER)).toBe(2);

    clock += 500;
    a.release();
    await settle();
    expect(b.slot).toMatchObject({ kind: 'granted', waitedMs: 500 });
    expect(c.slot).toBeNull();

    b.release();
    await settle();
    expect(c.slot?.kind).toBe('granted');
  });

  it('orders by arrival time when callers ask out of order, and ties by call order', async () => {
    const running = send();
    const late = send({ arrivedAt: 30 });
    const tie = send({ arrivedAt: 20 });
    const tieSecond = send({ arrivedAt: 20 });
    const early = send({ arrivedAt: 10 });
    await settle();
    expect(await admissionOrder(running, { late, tie, tieSecond, early })).toEqual([
      'early',
      'tie',
      'tieSecond',
      'late',
    ]);
  });

  it('never cuts a running request for one that arrived earlier', async () => {
    const running = send({ arrivedAt: 50 });
    const early = send({ arrivedAt: 10 });
    await settle();
    expect(running.slot?.kind).toBe('granted');
    expect(early.slot).toBeNull();
  });

  it('frees one slot however often release is called', async () => {
    const a = send();
    const b = send();
    const c = send();
    await settle();
    a.release();
    a.release();
    await settle();
    a.release();
    await settle();
    expect(b.slot?.kind).toBe('granted');
    expect(c.slot).toBeNull();
    expect(gate.inFlight(SERVER)).toBe(1);
  });

  it('gives each server its own slots', async () => {
    const a = send();
    const other = send({ server: OTHER });
    const b = send();
    await settle();
    expect(a.slot?.kind).toBe('granted');
    expect(other.slot?.kind).toBe('granted');
    other.release();
    await settle();
    expect(b.slot).toBeNull();
    expect(gate.inFlight(OTHER)).toBe(0);
    expect(gate.inFlight(SERVER)).toBe(1);
  });

  it('starts afresh on a server that went idle', async () => {
    const a = send({ limit: 3 });
    await settle();
    a.release();
    expect(gate.inFlight(SERVER)).toBe(0);
    expect(gate.waiting(SERVER)).toBe(0);
    a.release();
    const b = send();
    const c = send();
    await settle();
    expect(b.slot?.kind).toBe('granted');
    expect(c.slot).toBeNull();
    a.release();
    await settle();
    expect(c.slot).toBeNull();
  });
});

describe('the limit', () => {
  it('drains below a lowered limit before admitting, and cuts nothing', async () => {
    const a = send({ limit: 3 });
    const b = send({ limit: 3 });
    const c = send({ limit: 3 });
    const d = send({ limit: 1 });
    await settle();
    expect(gate.inFlight(SERVER)).toBe(3);
    a.release();
    b.release();
    await settle();
    expect(d.slot).toBeNull();
    expect(gate.inFlight(SERVER)).toBe(1);
    c.release();
    await settle();
    expect(d.slot?.kind).toBe('granted');
  });

  it('admits waiting requests first when it rises', async () => {
    send();
    const b = send();
    const c = send();
    // Even an earlier arrival may not start at once while others wait.
    const d = send({ limit: 3, arrivedAt: 0 });
    await settle();
    expect(b.slot?.kind).toBe('granted');
    expect(c.slot?.kind).toBe('granted');
    expect(d.slot).toBeNull();
    expect(gate.inFlight(SERVER)).toBe(3);
  });

  it('admits the request that raised it when a slot is left over', async () => {
    send();
    const b = send();
    const c = send({ limit: 3 });
    await settle();
    expect(b.slot?.kind).toBe('granted');
    expect(c.slot?.kind).toBe('granted');
  });

  it.each([
    [0, 1],
    [-2, 1],
    [Number.NaN, 1],
    [2.9, 2],
  ])('reads a limit of %s as %s', async (limit, admitted) => {
    for (let i = 0; i < 4; i += 1) send({ limit });
    await settle();
    expect(gate.inFlight(SERVER)).toBe(admitted);
  });
});

describe('leaving', () => {
  it('returns left for an abort while waiting and keeps the order of the rest', async () => {
    const running = send();
    const b = send();
    const c = send();
    const d = send();
    clock += 200;
    c.abort();
    await settle();
    expect(c.slot).toEqual({ kind: 'left', waitedMs: 200 });
    expect(gate.waiting(SERVER)).toBe(2);
    expect(await admissionOrder(running, { b, d })).toEqual(['b', 'd']);
  });

  it('returns left for a request that arrives aborted, and leaves no trace', async () => {
    const signal = AbortSignal.abort();
    const onWait = vi.fn();
    const slot = await gate.acquire({ server: SERVER, limit: 1, sessionKey: 's', signal, arrivedAt: 0, onWait });
    expect(slot).toEqual({ kind: 'left', waitedMs: 0 });
    expect(gate.inFlight(SERVER)).toBe(0);
    expect(onWait).not.toHaveBeenCalled();

    const running = send();
    const b = send();
    const s = send({ sessionKey: 's' });
    await settle();
    expect(await admissionOrder(running, { b, s })).toEqual(['b', 's']);
  });
});

describe('an abort in the same tick as the grant', () => {
  it('passes the slot on when the abort follows the release', async () => {
    const a = send();
    const b = send();
    const c = send();
    await settle();
    a.release();
    b.abort();
    await settle();
    expect(b.slot).toEqual({ kind: 'left', waitedMs: 0 });
    expect(c.slot?.kind).toBe('granted');
    expect(gate.inFlight(SERVER)).toBe(1);
  });

  it('passes the slot on when the abort comes first', async () => {
    const a = send();
    const b = send();
    const c = send();
    await settle();
    b.abort();
    a.release();
    await settle();
    expect(b.slot?.kind).toBe('left');
    expect(c.slot?.kind).toBe('granted');
  });

  it('skips every request in the line that left in that tick', async () => {
    const a = send();
    const b = send();
    const c = send();
    const d = send();
    await settle();
    a.release();
    b.abort();
    c.abort();
    await settle();
    expect(b.slot?.kind).toBe('left');
    expect(c.slot?.kind).toBe('left');
    expect(d.slot?.kind).toBe('granted');
  });

  it('covers a request admitted at once', async () => {
    const a = send();
    const b = send();
    a.abort();
    await settle();
    expect(a.slot).toEqual({ kind: 'left', waitedMs: 0 });
    expect(b.slot?.kind).toBe('granted');
  });

  // The abort may come from another promise callback, at any point before the caller's own one.
  // Whatever the point, the caller either gets `left` or already held the slot when it came.
  it.each([
    ['admitted at once', 0],
    ['admitted from the line', 1],
  ])('never shows a slot granted after its abort: %s', async (_name, ahead) => {
    const kinds = new Set<string>();
    for (let ticks = 0; ticks < 8; ticks += 1) {
      gate = createModelGate(() => clock);
      const running = ahead ? send() : null;
      await settle();
      const controller = new AbortController();
      let seen: { kind: string; aborted: boolean } | null = null;
      let slot: GateSlot | null = null;
      const pending = gate.acquire({ server: SERVER, limit: 1, sessionKey: null, signal: controller.signal });
      running?.release();
      const abortLater = (left: number): void => {
        if (left === 0) controller.abort();
        else queueMicrotask(() => abortLater(left - 1));
      };
      abortLater(ticks);
      void pending.then((result) => {
        slot = result;
        seen = { kind: result.kind, aborted: controller.signal.aborted };
      });
      const next = send();
      await settle();
      expect(seen, `abort after ${ticks} ticks`).toEqual(
        seen!.aborted ? { kind: 'left', aborted: true } : { kind: 'granted', aborted: false },
      );
      kinds.add(seen!.kind);
      // A caller that held the slot keeps it until it releases; otherwise the next one has it.
      expect(next.slot?.kind ?? null).toBe(seen!.kind === 'left' ? 'granted' : null);
      if (slot!.kind === 'granted') (slot as Extract<GateSlot, { kind: 'granted' }>).release();
      await settle();
      expect(next.slot?.kind).toBe('granted');
      expect(gate.inFlight(SERVER)).toBe(1);
    }
    expect([...kinds].sort()).toEqual(['granted', 'left']);
  });

  it('passes the slot on when the same abort releases the running request first', async () => {
    const a = send();
    await settle();
    const controller = new AbortController();
    controller.signal.addEventListener('abort', () => a.release());
    const b = gate.acquire({ server: SERVER, limit: 1, sessionKey: null, signal: controller.signal });
    const c = send();
    await settle();
    controller.abort();
    expect((await b).kind).toBe('left');
    await settle();
    expect(c.slot?.kind).toBe('granted');
    expect(gate.inFlight(SERVER)).toBe(1);
  });

  it('leaves the slot with a caller that already holds it', async () => {
    const a = send();
    const b = send();
    await settle();
    a.abort();
    await settle();
    expect(b.slot).toBeNull();
    expect(gate.inFlight(SERVER)).toBe(1);
    a.release();
    await settle();
    expect(b.slot?.kind).toBe('granted');
  });

  it('remembers the place of a request that had waited', async () => {
    const a = send();
    const b = send({ sessionKey: 's' });
    const c = send();
    const d = send();
    await settle();
    a.release();
    b.abort();
    await settle();
    const back = send({ sessionKey: 's' });
    await settle();
    expect(await admissionOrder(c, { d, back })).toEqual(['back', 'd']);
  });
});

describe('a session that comes back', () => {
  /** A session waits first in line and leaves; `b` waits behind it. */
  async function leaveLine(sessionKey: string | null) {
    const running = send();
    const s = send({ sessionKey });
    clock += 1;
    const b = send();
    s.abort();
    await settle();
    return { running, b };
  }

  it('gets its old place for 60 s', async () => {
    const { running, b } = await leaveLine('s');
    clock += 60_000;
    const back = send({ sessionKey: 's' });
    expect(await admissionOrder(running, { b, back })).toEqual(['back', 'b']);
  });

  it('counts its wait from its return', async () => {
    const { running } = await leaveLine('s');
    clock += 5_000;
    const back = send({ sessionKey: 's' });
    clock += 100;
    running.release();
    await settle();
    expect(back.slot).toMatchObject({ kind: 'granted', waitedMs: 100 });
  });

  it('goes to the end after that', async () => {
    const { running, b } = await leaveLine('s');
    clock += 60_001;
    const back = send({ sessionKey: 's' });
    expect(await admissionOrder(running, { b, back })).toEqual(['b', 'back']);
  });

  it('uses the place once', async () => {
    const { running, b } = await leaveLine('s');
    const back = send({ sessionKey: 's' });
    const again = send({ sessionKey: 's' });
    expect(await admissionOrder(running, { b, back, again })).toEqual(['back', 'b', 'again']);
  });

  it('uses its own arrival when that is the earlier one', async () => {
    const { running, b } = await leaveLine('s');
    const early = send({ arrivedAt: 10 });
    const back = send({ sessionKey: 's', arrivedAt: 5 });
    expect(await admissionOrder(running, { b, early, back })).toEqual(['back', 'early', 'b']);
  });

  it('keeps the place through a second abort', async () => {
    const { running, b } = await leaveLine('s');
    clock += 50_000;
    send({ sessionKey: 's' }).abort();
    clock += 50_000;
    const back = send({ sessionKey: 's' });
    expect(await admissionOrder(running, { b, back })).toEqual(['back', 'b']);
  });

  it('keeps the place while the server goes idle', async () => {
    const { running, b } = await leaveLine('s');
    b.abort();
    running.release();
    await settle();
    expect(gate.inFlight(SERVER)).toBe(0);
    clock += 1;
    const next = send();
    const c = send();
    const back = send({ sessionKey: 's' });
    await settle();
    expect(await admissionOrder(next, { c, back })).toEqual(['back', 'c']);
  });

  it('gives the place to no other session, null included', async () => {
    const { running, b } = await leaveLine('s');
    const other = send({ sessionKey: 't' });
    const none = send();
    expect(await admissionOrder(running, { b, other, none })).toEqual(['b', 'other', 'none']);
  });

  it('gives the place on no other server', async () => {
    await leaveLine('s');
    const running = send({ server: OTHER });
    const b = send({ server: OTHER });
    const back = send({ server: OTHER, sessionKey: 's' });
    await settle();
    expect(await admissionOrder(running, { b, back })).toEqual(['b', 'back']);
  });

  it('remembers nothing for a request with no session', async () => {
    const { running, b } = await leaveLine(null);
    const back = send();
    expect(await admissionOrder(running, { b, back })).toEqual(['b', 'back']);
  });

  it('forgets the oldest places when very many sessions leave', async () => {
    const running = send();
    const first = send({ sessionKey: 'first' });
    first.abort();
    for (let i = 0; i < 1_000; i += 1) send({ sessionKey: `s${i}` }).abort();
    clock += 1;
    const b = send();
    const back = send({ sessionKey: 'first' });
    const recent = send({ sessionKey: 's999' });
    await settle();
    expect(await admissionOrder(running, { b, back, recent })).toEqual(['recent', 'b', 'back']);
  });
});

describe('onWait', () => {
  it('fires once, and only for a request that waits', async () => {
    const atOnce = vi.fn();
    const waited = vi.fn();
    const a = send({ onWait: atOnce });
    send({ onWait: waited });
    const c = send();
    await settle();
    c.abort();
    a.release();
    await settle();
    expect(atOnce).not.toHaveBeenCalled();
    expect(waited).toHaveBeenCalledTimes(1);
  });

  it('may throw without losing the request or the line', async () => {
    const a = send();
    const b = send({
      onWait: () => {
        throw new Error('listener failed');
      },
    });
    const c = send();
    await settle();
    expect(gate.waiting(SERVER)).toBe(2);
    expect(await admissionOrder(a, { b, c })).toEqual(['b', 'c']);
  });

  it('may abort its own request', async () => {
    const a = send();
    await settle();
    const controller = new AbortController();
    const slot = await gate.acquire({
      server: SERVER,
      limit: 1,
      sessionKey: null,
      signal: controller.signal,
      onWait: () => controller.abort(),
    });
    expect(slot.kind).toBe('left');
    expect(gate.waiting(SERVER)).toBe(0);
    expect(a.slot?.kind).toBe('granted');
  });
});
