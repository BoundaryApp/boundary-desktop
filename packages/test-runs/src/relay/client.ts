/**
 * A `Transport` over the relay (`server.ts`), for browsers and Bun or Node hosts. Each peer id
 * comes from the relay, which stamps the sender's id on everything it forwards, so `from.peer` is
 * as trustworthy as the relay and its room token.
 */
import type { PeerRef, Transport } from '../protocol';
import { RELAY_MAX_PAYLOAD_BYTES, RELAY_MIN_PAYLOAD_BYTES, type RelayError } from './hub';

export interface RelayTransportOptions {
  /** The relay's `ws://` or `wss://` URL. */
  url: string;
  room: string;
  token: string;
  /** Shown to the other peers in the room, such as on a tester's consent card. */
  name: string;
  /** Default: the global `WebSocket`. */
  WebSocket?: new (url: string) => WebSocket;
  /** An `{ error }` frame from the relay after joining, such as a payload it dropped. */
  onError?(error: RelayError, to?: string): void;
}

export interface RelayTransport extends Transport {
  /** This connection: the room as channel and the peer id the relay assigned. */
  readonly me: PeerRef;
  /** False once the socket has closed; `send` then returns false. */
  readonly connected: boolean;
  /** The name a peer in the room joined with, while it is online. */
  nameOf(peer: string): string | undefined;
  /** Called once when the socket closes, from either side. */
  onClose(fn: () => void): () => void;
  close(): void;
}

const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Connects, joins the room, and resolves once the relay has assigned a peer id. */
export function createRelayTransport(o: RelayTransportOptions): Promise<RelayTransport> {
  const Socket = o.WebSocket ?? globalThis.WebSocket;
  const socket = new Socket(o.url);
  const online = new Map<string, string>();
  const handlers = new Set<(from: PeerRef, payload: unknown) => void>();
  const closeListeners = new Set<() => void>();
  let connected = false;
  let me: PeerRef | null = null;
  let maxPayloadBytes = RELAY_MAX_PAYLOAD_BYTES;

  return new Promise((resolve, reject) => {
    const transport: RelayTransport = {
      get maxPayloadBytes() {
        return maxPayloadBytes;
      },
      get me() {
        return me!;
      },
      get connected() {
        return connected;
      },
      send(to, payload) {
        if (!connected || to.channel !== o.room) return false;
        try {
          if (encoder.encode(JSON.stringify(payload)).length > maxPayloadBytes) return false;
          socket.send(JSON.stringify({ to: to.peer, payload }));
        } catch {
          return false;
        }
        return true;
      },
      subscribe(handler) {
        handlers.add(handler);
        return () => void handlers.delete(handler);
      },
      isOnline: (to) => connected && to.channel === o.room && online.has(to.peer),
      nameOf: (peer) => online.get(peer),
      onClose(fn) {
        closeListeners.add(fn);
        return () => void closeListeners.delete(fn);
      },
      close: () => socket.close(),
    };

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ join: o.room, token: o.token, name: o.name }));
    });

    socket.addEventListener('message', (event) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isRecord(frame)) return;
      if (me === null) {
        if (typeof frame.joined === 'string') {
          me = { channel: o.room, peer: frame.joined };
          if (typeof frame.maxPayloadBytes === 'number') {
            if (!(frame.maxPayloadBytes >= RELAY_MIN_PAYLOAD_BYTES)) {
              reject(new Error(`The relay's payload limit of ${frame.maxPayloadBytes} bytes is under ${RELAY_MIN_PAYLOAD_BYTES}.`));
              socket.close();
              return;
            }
            maxPayloadBytes = frame.maxPayloadBytes;
          }
          connected = true;
          resolve(transport);
        } else if (typeof frame.error === 'string') {
          reject(new Error(`The relay refused to join room ${o.room}: ${frame.error}.`));
        }
        return;
      }
      if (isRecord(frame.presence)) {
        const { peer, name, online: isOnline } = frame.presence;
        if (typeof peer !== 'string') return;
        if (isOnline === true) online.set(peer, typeof name === 'string' ? name : peer);
        else online.delete(peer);
      } else if (isRecord(frame.from) && 'payload' in frame) {
        const { channel, peer } = frame.from;
        if (channel !== o.room || typeof peer !== 'string') return;
        for (const handler of handlers) handler({ channel, peer }, frame.payload);
      } else if (typeof frame.error === 'string') {
        o.onError?.(frame.error as RelayError, typeof frame.to === 'string' ? frame.to : undefined);
      }
    });

    socket.addEventListener('close', () => {
      const wasConnected = connected;
      connected = false;
      online.clear();
      if (me === null) reject(new Error(`The relay closed the connection before joining room ${o.room}.`));
      if (wasConnected) for (const fn of closeListeners) fn();
    });
  });
}
