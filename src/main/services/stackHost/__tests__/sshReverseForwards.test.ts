import type { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { reverseForwards, type ReverseForwardChange } from '../sshReverseForwards';
import { fakeReverseConnection, linkedPair } from './sshTestDoubles';

/** Local listeners as duplex pairs: `connectLocal(port)` hands out one end, the test reads the other. */
function localSide() {
  const opened: { port: number; app: Duplex }[] = [];
  return {
    opened,
    connectLocal(port: number): Duplex {
      const [app, carried] = linkedPair();
      opened.push({ port, app });
      return carried;
    },
  };
}

function setup(conn = fakeReverseConnection()) {
  const local = localSide();
  const slept: number[] = [];
  const sleep = vi.fn(async (ms: number) => {
    slept.push(ms);
  });
  const reverse = reverseForwards(conn, { connectLocal: local.connectLocal, sleep });
  return { conn, local, slept, reverse };
}

const nextData = (stream: Duplex) => new Promise<string>((resolve) => stream.once('data', (chunk) => resolve(chunk.toString())));
const closedOf = (stream: Duplex) => new Promise<void>((resolve) => (stream.destroyed ? resolve() : stream.once('close', () => resolve())));

describe('reverseForwards', () => {
  it('asks for the same remote port as the local one first', async () => {
    const { conn, reverse } = setup();
    expect(await reverse.expose(1234)).toBe(1234);
    expect(conn.requests).toEqual([1234]);
    expect(reverse.remotePort(1234)).toBe(1234);
  });

  it('takes any free port when the local port is taken on the host', async () => {
    const { conn, reverse } = setup(fakeReverseConnection({ held: [1234], firstFree: 50_001 }));
    expect(await reverse.expose(1234)).toBe(50_001);
    expect(conn.requests).toEqual([1234, 0]);
    expect(reverse.remotePort(1234)).toBe(50_001);
  });

  it('rejects with remote_forwarding_refused when the host refuses every forward', async () => {
    const { reverse } = setup(fakeReverseConnection({ refused: true }));
    await expect(reverse.expose(1234)).rejects.toMatchObject({ code: 'remote_forwarding_refused' });
    expect(reverse.remotePort(1234)).toBeUndefined();
  });

  it('exposing the same port twice binds it once', async () => {
    const { conn, reverse } = setup();
    const [a, b] = await Promise.all([reverse.expose(1234), reverse.expose(1234)]);
    expect([a, b]).toEqual([1234, 1234]);
    expect(conn.requests).toEqual([1234]);
  });

  it('carries an accepted connection to the local port, both ways, and closes both ends together', async () => {
    const { conn, local, reverse } = setup();
    await reverse.expose(1234);
    const host = conn.incoming(1234)!;
    expect(host).not.toBeNull();
    expect(local.opened.map((o) => o.port)).toEqual([1234]);
    const { app } = local.opened[0];
    const toApp = nextData(app);
    host.write('ping');
    expect(await toApp).toBe('ping');
    const toHost = nextData(host);
    app.write('pong');
    expect(await toHost).toBe('pong');
    app.destroy();
    await closedOf(host);
  });

  it('maps a connection on a changed remote port to its local port', async () => {
    const { conn, local, reverse } = setup(fakeReverseConnection({ held: [1234], firstFree: 50_001 }));
    await reverse.expose(1234);
    expect(conn.incoming(50_001)).not.toBeNull();
    expect(local.opened.map((o) => o.port)).toEqual([1234]);
  });

  it('rejects a connection for a port it did not expose', async () => {
    const conn = fakeReverseConnection();
    const { local, reverse } = setup(conn);
    await reverse.expose(1234);
    // Bound by someone else on the same connection object, never by this client's expose.
    conn.bound.add(9999);
    expect(conn.incoming(9999)).toBeNull();
    expect(local.opened).toEqual([]);
  });

  it('withdraw unbinds the remote port and forgets it', async () => {
    const { conn, reverse } = setup(fakeReverseConnection({ held: [1234], firstFree: 50_001 }));
    await reverse.expose(1234);
    await reverse.withdraw(1234);
    expect(conn.released).toEqual([50_001]);
    expect(reverse.remotePort(1234)).toBeUndefined();
    expect(conn.incoming(50_001)).toBeNull();
  });

  it('detach ends open connections and keeps the remote ports it had', async () => {
    const { conn, local, reverse } = setup();
    await reverse.expose(1234);
    const host = conn.incoming(1234)!;
    reverse.detach();
    await closedOf(host);
    await closedOf(local.opened[0].app);
    expect(reverse.remotePort(1234)).toBe(1234);
  });

  it('expose while detached rejects', async () => {
    const reverse = reverseForwards(null, { connectLocal: localSide().connectLocal, sleep: async () => undefined });
    await expect(reverse.expose(1234)).rejects.toMatchObject({ code: 'not_connected' });
  });

  it('attach re-binds each exposed port at its old remote port, with no change', async () => {
    const { reverse } = setup(fakeReverseConnection({ held: [1234], firstFree: 50_001 }));
    await reverse.expose(1234);
    reverse.detach();
    const next = fakeReverseConnection();
    const onChange = vi.fn();
    reverse.onChange(onChange);
    expect(await reverse.attach(next)).toEqual([]);
    expect(next.requests).toEqual([50_001]);
    expect(onChange).not.toHaveBeenCalled();
    expect(next.incoming(50_001)).not.toBeNull();
  });

  it('attach retries a held remote port at 2, 5 and 10 s, then takes any port and reports the change', async () => {
    const { reverse, slept } = setup();
    await reverse.expose(1234);
    reverse.detach();
    // The old session still holds 1234 on the host.
    const next = fakeReverseConnection({ held: [1234], firstFree: 50_002 });
    const changes: ReverseForwardChange[][] = [];
    reverse.onChange((c) => changes.push(c));
    const result = await reverse.attach(next);
    expect(slept).toEqual([2_000, 5_000, 10_000]);
    // The first failure is told apart from a refusal by asking for any port, which is released.
    expect(next.requests).toEqual([1234, 0, 1234, 1234, 1234, 0]);
    expect(result).toEqual([{ localPort: 1234, from: 1234, to: 50_003 }]);
    expect(changes).toEqual([result]);
    expect(reverse.remotePort(1234)).toBe(50_003);
    expect(next.incoming(50_003)).not.toBeNull();
  });

  it('attach stops retrying once the old port comes free', async () => {
    let next = fakeReverseConnection();
    const slept: number[] = [];
    // The old session's port comes free during the first wait.
    const sleep = async (ms: number) => {
      slept.push(ms);
      next.held.delete(1234);
    };
    const reverse = reverseForwards(next, { connectLocal: localSide().connectLocal, sleep });
    await reverse.expose(1234);
    reverse.detach();
    next = fakeReverseConnection({ held: [1234] });
    expect(await reverse.attach(next)).toEqual([]);
    expect(slept).toEqual([2_000]);
    expect(next.requests).toEqual([1234, 0, 1234]);
    expect(reverse.remotePort(1234)).toBe(1234);
  });

  it('attach on a host that refuses forwards rejects with remote_forwarding_refused and drops the ports', async () => {
    const { reverse, slept } = setup();
    await reverse.expose(1234);
    reverse.detach();
    await expect(reverse.attach(fakeReverseConnection({ refused: true }))).rejects.toMatchObject({
      code: 'remote_forwarding_refused',
    });
    expect(slept).toEqual([]);
    expect(reverse.remotePort(1234)).toBeUndefined();
  });

  it('a connection from a connection it was detached from is rejected', async () => {
    const { conn, local, reverse } = setup();
    await reverse.expose(1234);
    reverse.detach();
    await reverse.attach(fakeReverseConnection());
    // The old connection's handler is stale; it must not reach the local port.
    expect(conn.incoming(1234)).toBeNull();
    expect(local.opened).toEqual([]);
  });

  it('a connection lost during attach rejects with not_connected and keeps the table for the next one', async () => {
    let next = fakeReverseConnection();
    const reverse = reverseForwards(next, { connectLocal: localSide().connectLocal, sleep: async () => next.drop() });
    await reverse.expose(1234);
    reverse.detach();
    next = fakeReverseConnection({ held: [1234] });
    await expect(reverse.attach(next)).rejects.toMatchObject({ code: 'not_connected' });
    expect(reverse.remotePort(1234)).toBe(1234);
    const after = fakeReverseConnection();
    expect(await reverse.attach(after)).toEqual([]);
    expect(after.requests).toEqual([1234]);
  });

  it('expose on a lost connection rejects with not_connected, not a refusal', async () => {
    const { conn, reverse } = setup();
    conn.drop();
    await expect(reverse.expose(1234)).rejects.toMatchObject({ code: 'not_connected' });
  });

  it('withdraw during a pending expose leaves nothing bound', async () => {
    const { conn, reverse } = setup();
    const exposing = reverse.expose(1234);
    const withdrawing = reverse.withdraw(1234);
    await Promise.allSettled([exposing, withdrawing]);
    expect(reverse.remotePort(1234)).toBeUndefined();
    expect([...conn.bound]).toEqual([]);
    expect(conn.incoming(1234)).toBeNull();
  });

  it('withdraw during attach leaves the port unbound on the new connection', async () => {
    let next = fakeReverseConnection();
    let withdrawing: Promise<void> | null = null;
    const reverse = reverseForwards(next, {
      connectLocal: localSide().connectLocal,
      sleep: async () => {
        withdrawing ??= reverse.withdraw(1234);
        next.held.delete(1234);
      },
    });
    await reverse.expose(1234);
    reverse.detach();
    next = fakeReverseConnection({ held: [1234] });
    expect(await reverse.attach(next)).toEqual([]);
    await withdrawing;
    expect(reverse.remotePort(1234)).toBeUndefined();
    expect([...next.bound]).toEqual([]);
  });

  it('close unbinds every port and refuses later exposes', async () => {
    const { conn, reverse } = setup();
    await reverse.expose(1234);
    await reverse.expose(5678);
    await reverse.close();
    expect(conn.released.sort()).toEqual([1234, 5678]);
    await expect(reverse.expose(1)).rejects.toThrow(/closed/);
  });
});
