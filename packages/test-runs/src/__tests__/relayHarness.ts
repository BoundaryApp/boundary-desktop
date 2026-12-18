/**
 * A relay on Node for tests: the package's relay hub on a `ws` server, since vitest runs on Node
 * and `createRelay` needs Bun. Clients connect with Node's global WebSocket over real sockets.
 *
 * Tests that drive a run over it use a manual clock for the hosts' timers and wait on the network
 * by counting payloads: `quiet()` resolves once every payload sent has arrived or been refused.
 */
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import type { PeerRef } from '../protocol';
import { createRelayHub, type RelayHubOptions } from '../relay/hub';
import { createRelayTransport, type RelayTransport } from '../relay/client';

export const ROOM = 'room';
const TOKEN = 'token';

/**
 * A relay on a free port. Peers get the ids in `ids`, in the order they join, so tests can use
 * the fixture hosts' names.
 */
export async function startTestRelay(o: { ids: string[]; maxPayloadBytes?: number } & Partial<RelayHubOptions>) {
  const ids = [...o.ids];
  const hub = createRelayHub({
    roomTokenValid: o.roomTokenValid ?? ((room, token) => room === ROOM && token === TOKEN),
    maxPayloadBytes: o.maxPayloadBytes,
    newPeerId: () => ids.shift() ?? crypto.randomUUID(),
  });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: hub.maxFrameBytes });
  await once(server, 'listening');
  server.on('connection', (ws) => {
    const connection = hub.open({ send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) });
    ws.on('message', (data) => connection.message(String(data)));
    ws.on('close', () => connection.closed());
  });
  const { port } = server.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}`,
    stop: async () => {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Payloads sent and accounted for, across every transport made by `traffic.connect`. */
export function createTraffic(url: string) {
  let sent = 0;
  let settled = 0;
  const transports: RelayTransport[] = [];
  return {
    /** A relay transport in `ROOM` whose payloads this traffic counts. */
    async connect(name: string, token = TOKEN): Promise<RelayTransport> {
      const transport = await createRelayTransport({ url, room: ROOM, token, name, onError: () => (settled += 1) });
      transports.push(transport);
      transport.subscribe(() => (settled += 1));
      const counted: RelayTransport = Object.create(transport) as RelayTransport;
      counted.send = (to: PeerRef, payload: unknown) => {
        const ok = transport.send(to, payload);
        if (ok) sent += 1;
        return ok;
      };
      return counted;
    },
    /** Payloads lost with a socket that closed: forget them, so `quiet()` doesn't wait on them. */
    forgetInFlight(): void {
      settled = sent;
    },
    /** Resolves once every payload sent has arrived or been refused by the relay. */
    quiet: () => until(() => settled >= sent),
    closeAll(): void {
      for (const transport of transports) transport.close();
    },
  };
}

/**
 * Lets the event loop run until `done()` holds. Only the test's own timeout bounds it; socket
 * frames on localhost arrive within a few turns.
 */
export async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise<void>((resolve) => setImmediate(resolve));
}
