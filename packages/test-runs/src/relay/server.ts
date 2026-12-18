/**
 * A relay for hosts without peer networking, such as web apps: a WebSocket server on `Bun.serve`
 * that forwards test-run payloads between peers in a room and stores nothing. The rules live in
 * `hub.ts`.
 */
import { createRelayHub, type RelayConnection, type RelayHubOptions } from './hub';

export interface RelayOptions extends RelayHubOptions {
  /** 0 picks a free port. */
  port: number;
  /** Default 127.0.0.1. */
  hostname?: string;
}

export interface Relay {
  /** `ws://host:port`, with the port the server got. */
  url: string;
  stop(): Promise<void>;
}

/** The parts of Bun's server API the relay uses, so the package needs no Bun types. */
interface BunSocket {
  data: { connection?: RelayConnection };
  send(text: string): unknown;
  close(code?: number, reason?: string): void;
}
interface BunServer {
  hostname: string;
  port: number;
  upgrade(request: Request, options: { data: BunSocket['data'] }): boolean;
  stop(closeActiveConnections?: boolean): Promise<void> | void;
}
interface BunRuntime {
  serve(options: {
    port: number;
    hostname: string;
    fetch(request: Request, server: BunServer): Response | undefined;
    websocket: {
      maxPayloadLength: number;
      open(ws: BunSocket): void;
      message(ws: BunSocket, message: string | Uint8Array): void;
      close(ws: BunSocket): void;
    };
  }): BunServer;
}

const decoder = new TextDecoder();

export function createRelay(o: RelayOptions): Relay {
  const bun = (globalThis as { Bun?: BunRuntime }).Bun;
  if (!bun) throw new Error('createRelay needs Bun. On another runtime, wire createRelayHub to your WebSocket server.');
  const hub = createRelayHub(o);
  const server = bun.serve({
    port: o.port,
    hostname: o.hostname ?? '127.0.0.1',
    fetch(request, srv) {
      if (srv.upgrade(request, { data: {} })) return undefined;
      return new Response('Test-run relay: connect with a WebSocket.', { status: 426 });
    },
    websocket: {
      maxPayloadLength: hub.maxFrameBytes,
      open(ws) {
        ws.data.connection = hub.open({ send: (text) => void ws.send(text), close: (code, reason) => ws.close(code, reason) });
      },
      message(ws, message) {
        ws.data.connection?.message(typeof message === 'string' ? message : decoder.decode(message));
      },
      close(ws) {
        ws.data.connection?.closed();
      },
    },
  });
  return {
    url: `ws://${server.hostname}:${server.port}`,
    stop: async () => {
      await server.stop(true);
    },
  };
}
