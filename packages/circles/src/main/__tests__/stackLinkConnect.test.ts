import net from 'node:net';
import { randomBytes } from 'node:crypto';
import DHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, it, vi, type ExpectStatic, type TestContext } from 'vitest';
import { startStandInListener } from '../../../../../scripts/stack-link-listener.mjs';
import { LinkConnectError, openListenerStream } from '../stackLinkConnect';

/**
 * openListenerStream against the stand-in listener on a HyperDHT testnet, in front of a TCP
 * server that sends an SSH-style banner. UDX runs outside the fake clock, so these use real
 * timers. A refused key takes HyperDHT about 4 s to report, so the tests run at once.
 */

const BANNER = 'SSH-2.0-standin\r\n';

let testnet: Awaited<ReturnType<typeof createTestnet>>;
let sshd: net.Server;
let sshdPort: number;

type OnFinished = TestContext['onTestFinished'];

const keyPair = (): { publicKey: Buffer; secretKey: Buffer } => DHT.keyPair(randomBytes(32));

async function expectRejection(expect: ExpectStatic, promise: Promise<unknown>): Promise<LinkConnectError> {
  const error: unknown = await promise.then(
    (): null => null,
    (err: unknown): unknown => err
  );
  expect(error).toBeInstanceOf(LinkConnectError);
  return error as LinkConnectError;
}

beforeAll(async () => {
  testnet = await createTestnet(3);
  sshd = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.write(BANNER);
  });
  await new Promise<void>((resolve) => sshd.listen(0, '127.0.0.1', resolve));
  sshdPort = (sshd.address() as net.AddressInfo).port;
});

afterAll(async () => {
  sshd.close();
  await testnet.destroy();
});

async function client(onTestFinished: OnFinished): Promise<{ dht: DHT; keys: { publicKey: Buffer; secretKey: Buffer } }> {
  const dht = new DHT({ bootstrap: testnet.bootstrap });
  onTestFinished(() => dht.destroy());
  return { dht, keys: keyPair() };
}

describe.concurrent('openListenerStream', () => {
  it("reads the server's banner through an allowed key", async ({ expect, onTestFinished }) => {
    const { dht, keys } = await client(onTestFinished);
    const listenerKeys = keyPair();
    const listener = await startStandInListener({
      bootstrap: testnet.bootstrap,
      keyPair: listenerKeys,
      sshd: { host: '127.0.0.1', port: sshdPort },
      allowed: new Set([keys.publicKey.toString('hex')]),
    });
    onTestFinished(() => listener.close());

    const stream = await openListenerStream(dht, listenerKeys.publicKey, keys, 15_000);
    const text = await new Promise<string>((resolve) => stream.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8'))));
    stream.destroy();

    expect(text).toBe(BANNER);
    expect(listener.accepted).toBe(1);
  });

  it('rejects with PEER_CONNECTION_FAILED when the listener refuses the key', async ({ expect, onTestFinished }) => {
    const { dht, keys } = await client(onTestFinished);
    const listenerKeys = keyPair();
    const listener = await startStandInListener({
      bootstrap: testnet.bootstrap,
      keyPair: listenerKeys,
      sshd: { host: '127.0.0.1', port: sshdPort },
      allowed: new Set([keyPair().publicKey.toString('hex')]),
    });
    onTestFinished(() => listener.close());

    const error = await expectRejection(expect, openListenerStream(dht, listenerKeys.publicKey, keys, 15_000));

    expect(error.code).toBe('PEER_CONNECTION_FAILED');
    expect(listener.refused).toBe(1);
  });

  it('rejects with PEER_NOT_FOUND for a key nobody announces', async ({ expect, onTestFinished }) => {
    const { dht, keys } = await client(onTestFinished);

    const error = await expectRejection(expect, openListenerStream(dht, keyPair().publicKey, keys, 15_000));

    expect(error.code).toBe('PEER_NOT_FOUND');
  });

  it('rejects with TIMEOUT and destroys the socket after timeoutMs', async ({ expect, onTestFinished }) => {
    const { dht, keys } = await client(onTestFinished);
    const listenerKeys = keyPair();
    const serverDht = new DHT({ bootstrap: testnet.bootstrap });
    // A firewall that never answers keeps the handshake open.
    const server = serverDht.createServer({ firewall: () => new Promise<boolean>(() => {}) });
    await server.listen(listenerKeys);
    onTestFinished(async () => {
      await server.close();
      await serverDht.destroy({ force: true });
    });

    const connect = dht.connect.bind(dht);
    let socket: { destroyed: boolean } | undefined;
    vi.spyOn(dht, 'connect').mockImplementation((...args: Parameters<typeof dht.connect>) => {
      const opened = connect(...args);
      socket = opened as unknown as { destroyed: boolean };
      return opened;
    });

    const started = Date.now();
    const error = await expectRejection(expect, openListenerStream(dht, listenerKeys.publicKey, keys, 2_000));

    expect(error.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(socket?.destroyed).toBe(true);
  });
});
