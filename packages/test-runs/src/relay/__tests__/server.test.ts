/**
 * `createRelay` runs on Bun, and vitest runs on Node, so this starts the relay in a `bun`
 * child process and talks to it over real WebSockets. The relay's rules are covered in
 * `hub.test.ts`; this checks the Bun wiring: upgrade, frames both ways, close and the port.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const serverPath = fileURLToPath(new URL('../server.ts', import.meta.url));
const script = `
import { createRelay } from ${JSON.stringify(serverPath)};
const relay = createRelay({ port: 0, roomTokenValid: (room, token) => token === 'token-' + room, maxPayloadBytes: 1024 });
console.log(relay.url);
process.stdin.on('end', async () => { await relay.stop(); process.exit(0); });
process.stdin.resume();
`;

let child: ChildProcess;
let url: string;

beforeAll(async () => {
  child = spawn('bun', ['-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const [chunk] = (await once(child.stdout!, 'data')) as [Buffer];
  url = chunk.toString().trim();
}, 20_000);

afterAll(async () => {
  if (child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.stdin!.end();
  await exited;
});

/** A WebSocket client that queues the frames it gets, for `next()` to take in order. */
async function client() {
  const socket = new WebSocket(url);
  const queue: Record<string, unknown>[] = [];
  const waiting: ((frame: Record<string, unknown>) => void)[] = [];
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    const resolve = waiting.shift();
    if (resolve) resolve(frame);
    else queue.push(frame);
  });
  const closed = new Promise<void>((resolve) => socket.addEventListener('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('could not connect')));
  });
  return {
    socket,
    closed,
    send: (frame: unknown) => socket.send(JSON.stringify(frame)),
    next: () =>
      new Promise<Record<string, unknown>>((resolve) => {
        const frame = queue.shift();
        if (frame) resolve(frame);
        else waiting.push(resolve);
      }),
  };
}

describe('createRelay on Bun', () => {
  it('serves on the port it was given, as a ws URL', () => {
    expect(url).toMatch(/^ws:\/\/[^:]+:\d+$/);
  });

  it('refuses a wrong token and closes the connection', async () => {
    const c = await client();
    c.send({ join: 'room-a', token: 'wrong', name: 'Ann' });
    expect(await c.next()).toEqual({ error: 'refused' });
    await c.closed;
  });

  it('forwards between two peers in a room, with assigned ids and presence', async () => {
    const a = await client();
    a.send({ join: 'room-a', token: 'token-room-a', name: 'Ann' });
    const aPeer = (await a.next()).joined as string;
    const b = await client();
    b.send({ join: 'room-a', token: 'token-room-a', name: 'Bo' });
    const bPeer = (await b.next()).joined as string;
    expect(bPeer).not.toBe(aPeer);
    expect(await b.next()).toEqual({ presence: { peer: aPeer, name: 'Ann', online: true } });
    expect(await a.next()).toEqual({ presence: { peer: bPeer, name: 'Bo', online: true } });

    a.send({ to: bPeer, payload: { hello: 1 }, from: { channel: 'room-a', peer: 'forged' } });
    expect(await b.next()).toEqual({ from: { channel: 'room-a', peer: aPeer }, payload: { hello: 1 } });

    a.send({ to: bPeer, payload: 'x'.repeat(1100) });
    expect(await a.next()).toEqual({ error: 'too-large', to: bPeer });

    b.socket.close();
    expect(await a.next()).toEqual({ presence: { peer: bPeer, name: 'Bo', online: false } });
    a.socket.close();
  });
});
