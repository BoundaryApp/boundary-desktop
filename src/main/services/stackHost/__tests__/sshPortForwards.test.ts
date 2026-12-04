import net from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { portForwards, type ForwardOut, type PortForwards } from '../sshPortForwards';

/** A TCP server on loopback that answers each line with `tag:line`. */
async function echoServer(tag: string): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => socket.write(`${tag}:${chunk.toString()}`));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A forwardOut that opens a TCP connection to `target` for every forwarded connection. */
function forwardTo(target: number): ForwardOut & { calls: number } {
  const fn = Object.assign(
    async (): Promise<Duplex> => {
      fn.calls++;
      return net.connect(target, '127.0.0.1');
    },
    { calls: 0 }
  );
  return fn;
}

/** Sends `text` to the local port and resolves with the first reply, or `closed` if it closes first. */
function ask(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.once('data', (chunk) => {
      resolve(chunk.toString());
      socket.destroy();
    });
    socket.once('close', () => resolve('closed'));
    socket.once('connect', () => socket.write(text));
  });
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(): Promise<{ a: { port: number }; b: { port: number }; forwards: PortForwards }> {
  const a = await echoServer('a');
  const b = await echoServer('b');
  const forwards = portForwards(forwardTo(a.port));
  cleanups.push(a.close, b.close, () => forwards.close());
  return { a, b, forwards };
}

describe('portForwards across a reconnect', () => {
  it('keeps its local port across detach and attach', async () => {
    const { b, forwards } = await setup();
    const local = await forwards.forward('127.0.0.1', 8642);
    expect(await ask(local, 'hi')).toBe('a:hi');

    forwards.detach();
    forwards.attach(forwardTo(b.port));

    expect(await forwards.forward('127.0.0.1', 8642)).toBe(local);
    expect(await ask(local, 'hi')).toBe('b:hi');
  });

  it('resets a connection that arrives while detached', async () => {
    const { a } = await setup();
    const out = forwardTo(a.port);
    const forwards = portForwards(out);
    cleanups.push(() => forwards.close());
    const local = await forwards.forward('127.0.0.1', 8642);
    forwards.detach();
    const calls = out.calls;

    expect(await ask(local, 'hi')).toBe('closed');
    expect(out.calls).toBe(calls);
  });

  it('detach ends carried streams', async () => {
    const { forwards } = await setup();
    const local = await forwards.forward('127.0.0.1', 8642);
    const socket = net.connect(local, '127.0.0.1');
    socket.on('error', () => undefined);
    await new Promise<void>((resolve) => {
      socket.once('data', () => resolve());
      socket.once('connect', () => socket.write('x'));
    });
    const closed = vi.fn();
    socket.once('close', closed);

    forwards.detach();

    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it('forwardedPorts lists host and port per forward', async () => {
    const { forwards } = await setup();
    await forwards.forward('127.0.0.1', 8642);
    await forwards.forward('127.0.0.2', 8643);
    expect(forwards.forwardedPorts()).toEqual([
      { host: '127.0.0.1', port: 8642 },
      { host: '127.0.0.2', port: 8643 },
    ]);
  });
});
