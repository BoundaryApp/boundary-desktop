import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { succeed } from '../../driver';
import { createManualClock, fixtureConductor, fixtureTester } from '../../__tests__/fixtureHost';
import { ROOM, createTraffic, startTestRelay, until } from '../../__tests__/relayHarness';
import { createRelayTransport } from '../client';

/** A socket to a relay that admits anyone and announces `maxPayloadBytes` on joining. */
function relaySaying(maxPayloadBytes: number) {
  const closed: boolean[] = [];
  class Socket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(): void {
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ joined: 'p1', maxPayloadBytes }) })));
    }
    close(): void {
      closed.push(true);
    }
  }
  return { Socket: Socket as unknown as new (url: string) => WebSocket, closed };
}

let relay: Awaited<ReturnType<typeof startTestRelay>>;
let traffic: ReturnType<typeof createTraffic>;

beforeEach(async () => {
  relay = await startTestRelay({ ids: ['lead', 'peer', 'intruder', 'raw'], maxPayloadBytes: 2048 });
  traffic = createTraffic(relay.url);
});

afterEach(async () => {
  traffic.closeAll();
  await relay.stop();
});

describe('relay transport', () => {
  it('joins with the peer id and payload limit the relay gives it', async () => {
    const a = await traffic.connect('Dana');
    expect(a.me).toEqual({ channel: ROOM, peer: 'lead' });
    expect(a.maxPayloadBytes).toBe(2048);
    expect(a.connected).toBe(true);
  });

  it('refuses to join a relay whose payload limit is under 1,024 bytes, and closes the socket', async () => {
    const small = relaySaying(1023);
    await expect(createRelayTransport({ url: 'ws://relay', room: ROOM, token: 't', name: 'Dana', WebSocket: small.Socket })).rejects.toThrow(
      /payload limit of 1023 bytes is under 1024/,
    );
    expect(small.closed).toEqual([true]);
    const enough = relaySaying(1024);
    await expect(createRelayTransport({ url: 'ws://relay', room: ROOM, token: 't', name: 'Dana', WebSocket: enough.Socket })).resolves.toMatchObject({ maxPayloadBytes: 1024 });
  });

  it('rejects when the relay refuses the token', async () => {
    await expect(traffic.connect('Dana', 'wrong')).rejects.toThrow(/refused/);
  });

  it('follows presence frames for isOnline and names', async () => {
    const a = await traffic.connect('Dana');
    const b = await traffic.connect('Sam');
    await until(() => a.isOnline(b.me) && b.isOnline(a.me));
    expect(a.nameOf('peer')).toBe('Sam');
    expect(b.nameOf('lead')).toBe('Dana');
    expect(a.isOnline({ channel: 'elsewhere', peer: 'peer' })).toBe(false);
    b.close();
    await until(() => !a.isOnline(b.me));
    expect(a.nameOf('peer')).toBeUndefined();
  });

  it('delivers a payload stamped with the sender’s relay id', async () => {
    const a = await traffic.connect('Dana');
    const b = await traffic.connect('Sam');
    const got: unknown[] = [];
    b.subscribe((from, payload) => got.push({ from, payload }));
    expect(a.send(b.me, { hello: 1 })).toBe(true);
    await traffic.quiet();
    expect(got).toEqual([{ from: { channel: ROOM, peer: 'lead' }, payload: { hello: 1 } }]);
  });

  it('returns false for a payload over the limit, another channel, or after the socket closed', async () => {
    const a = await traffic.connect('Dana');
    const b = await traffic.connect('Sam');
    expect(a.send(b.me, 'x'.repeat(3000))).toBe(false);
    expect(a.send({ channel: 'elsewhere', peer: 'peer' }, 1)).toBe(false);
    let closed = false;
    a.onClose(() => (closed = true));
    a.close();
    await until(() => closed);
    expect(a.connected).toBe(false);
    expect(a.send(b.me, 1)).toBe(false);
    expect(a.isOnline(b.me)).toBe(false);
  });

  it('keeps a tester bound to one conductor: calls from another peer in the room are dropped, even claiming the conductor’s id', async () => {
    const clock = createManualClock();
    const lead = await traffic.connect('Dana');
    const peer = await traffic.connect('Sam');
    const intruder = await traffic.connect('Eve');
    await until(() => lead.isOnline(peer.me) && peer.isOnline(intruder.me));
    const { conductor } = fixtureConductor(lead, { clock, me: lead.me.peer });
    const did = vi.fn();
    fixtureTester(peer, {
      clock,
      act: async (_run, args) => {
        did(args.thing);
        return succeed({ did: args.thing });
      },
    });
    let replies = 0;
    intruder.subscribe(() => (replies += 1));
    const leadGot: unknown[] = [];
    lead.subscribe((_from, payload) => leadGot.push(payload));
    const forged: unknown[] = [];
    peer.subscribe((from, payload) => {
      if (JSON.stringify(payload).includes('"ffff')) forged.push(from);
    });

    let started = false;
    void conductor.start({ packageId: 'echo', channel: ROOM, assignments: { peer: peer.me.peer } }).then(() => (started = true));
    await until(() => started);
    const run = conductor.state()!.run;
    const call = (id: string) => ({ t: 'call', run, id: id.repeat(16), op: 'call', name: 'app.do', args: { thing: 'z' } });

    // Through the transport, as itself.
    intruder.send(peer.me, call('e'));
    // On a raw socket, with a frame that claims to come from the conductor.
    const raw = new WebSocket(relay.url);
    await new Promise((resolve) => raw.addEventListener('open', resolve));
    raw.send(JSON.stringify({ join: ROOM, token: 'token', name: 'Mallory' }));
    await new Promise((resolve) => raw.addEventListener('message', resolve));
    raw.send(JSON.stringify({ to: 'peer', payload: call('f'), from: { channel: ROOM, peer: 'lead' } }));
    await until(() => forged.length > 0);
    raw.close();
    await traffic.quiet();

    expect(forged).toEqual([{ channel: ROOM, peer: 'raw' }]);
    expect(replies).toBe(0);
    expect(did).not.toHaveBeenCalledWith('z');
    expect(leadGot.filter((p) => JSON.stringify(p).includes('"ffff'))).toEqual([]);

    for (let i = 0; i < 400 && conductor.state()?.status !== 'done'; i++) {
      await traffic.quiet();
      clock.advance(250);
    }
    expect(conductor.state()).toMatchObject({ status: 'done' });
    expect(did.mock.calls).toEqual([['x']]);
  });
});
