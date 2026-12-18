/**
 * The relay's rules, apart from any WebSocket server: rooms, peer ids, the payload limit and
 * presence. `createRelay` wires it to `Bun.serve`; a host on another runtime can wire it to its
 * own server the same way.
 *
 * Frames are JSON. A client sends `{ join: room, token, name }`, then `{ to: peer, payload }`.
 * The relay sends `{ joined: peer, maxPayloadBytes }`, `{ from: { channel: room, peer }, payload }`,
 * `{ presence: { peer, name, online } }` and `{ error: code, to? }`.
 *
 * The relay assigns each connection's peer id itself and stamps it on every payload it forwards,
 * so a client can't send as another peer. It stores nothing.
 */

/** The default payload limit: the same as peer signals, so cards keep their sizes. */
export const RELAY_MAX_PAYLOAD_BYTES = 4096;

/**
 * The smallest payload limit a relay may have. Calls, cards and reply chunks are sized to the
 * limit with room for their envelope, and below this that room runs out.
 */
export const RELAY_MIN_PAYLOAD_BYTES = 1024;

/** Room, token and name are short strings; anything longer is refused as a bad frame. */
const MAX_FIELD_LENGTH = 256;

/** What the hub needs of a connected socket. */
export interface RelaySocket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/** One connection's events, for the server to call. */
export interface RelayConnection {
  message(text: string): void;
  closed(): void;
}

export interface RelayHubOptions {
  /**
   * Whether `token` admits a peer to `room`. Return `{ name }` to bind the peer's shown name to
   * the token; with `true` the name is the one the joiner claims. Either way, the room token is
   * what decides who may join, and a name already online in the room is refused.
   */
  roomTokenValid(room: string, token: string): boolean | { name: string };
  /**
   * Most bytes one payload may take as JSON text. Default `RELAY_MAX_PAYLOAD_BYTES`; at least
   * `RELAY_MIN_PAYLOAD_BYTES`.
   */
  maxPayloadBytes?: number;
  /** Default `crypto.randomUUID`. */
  newPeerId?: () => string;
}

export interface RelayHub {
  open(socket: RelaySocket): RelayConnection;
  /** The longest frame text worth reading: a payload at the limit plus its envelope. */
  readonly maxFrameBytes: number;
}

/** Error codes in `{ error }` frames. */
export type RelayError = 'refused' | 'name-taken' | 'bad-frame' | 'not-joined' | 'already-joined' | 'too-large' | 'unknown-peer';

/** Close code sent with a refused join. */
export const RELAY_REFUSED_CLOSE = 4401;

interface Member {
  peer: string;
  name: string;
  socket: RelaySocket;
}

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function isShortString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_LENGTH;
}

export function createRelayHub(o: RelayHubOptions): RelayHub {
  const maxPayloadBytes = o.maxPayloadBytes ?? RELAY_MAX_PAYLOAD_BYTES;
  if (!(maxPayloadBytes >= RELAY_MIN_PAYLOAD_BYTES)) {
    throw new Error(`A relay's payload limit must be at least ${RELAY_MIN_PAYLOAD_BYTES} bytes, not ${maxPayloadBytes}.`);
  }
  const newPeerId = o.newPeerId ?? (() => crypto.randomUUID());
  const rooms = new Map<string, Map<string, Member>>();

  const sendFrame = (socket: RelaySocket, frame: unknown) => {
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // A socket that is closing can't take frames; its close event removes it.
    }
  };

  const broadcast = (room: string, except: string, frame: unknown) => {
    for (const member of rooms.get(room)?.values() ?? []) {
      if (member.peer !== except) sendFrame(member.socket, frame);
    }
  };

  return {
    maxFrameBytes: maxPayloadBytes + 1024,
    open(socket) {
      let joined: { room: string; member: Member } | null = null;
      const fail = (error: RelayError, to?: string) => sendFrame(socket, to === undefined ? { error } : { error, to });

      const join = (frame: Record<string, unknown>) => {
        if (joined) return fail('already-joined');
        const { join: room, token, name: claimed } = frame;
        if (!isShortString(room) || typeof token !== 'string' || !isShortString(claimed)) return fail('bad-frame');
        const admitted = o.roomTokenValid(room, token);
        if (admitted === false) {
          fail('refused');
          socket.close(RELAY_REFUSED_CLOSE, 'refused');
          return;
        }
        const name = admitted === true ? claimed : admitted.name;
        const members = rooms.get(room) ?? new Map<string, Member>();
        if ([...members.values()].some((m) => m.name === name)) {
          fail('name-taken');
          socket.close(RELAY_REFUSED_CLOSE, 'name-taken');
          return;
        }
        const member: Member = { peer: newPeerId(), name, socket };
        rooms.set(room, members);
        sendFrame(socket, { joined: member.peer, maxPayloadBytes });
        for (const other of members.values()) {
          sendFrame(socket, { presence: { peer: other.peer, name: other.name, online: true } });
        }
        members.set(member.peer, member);
        joined = { room, member };
        broadcast(room, member.peer, { presence: { peer: member.peer, name, online: true } });
      };

      const forward = (frame: Record<string, unknown>) => {
        if (!joined) return fail('not-joined');
        const { to, payload } = frame;
        if (typeof to !== 'string' || payload === undefined) return fail('bad-frame');
        if (byteLength(JSON.stringify(payload)) > maxPayloadBytes) return fail('too-large', to);
        const target = rooms.get(joined.room)?.get(to);
        if (!target) return fail('unknown-peer', to);
        sendFrame(target.socket, { from: { channel: joined.room, peer: joined.member.peer }, payload });
      };

      return {
        message(text) {
          let frame: unknown;
          try {
            frame = JSON.parse(text);
          } catch {
            return fail('bad-frame');
          }
          if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return fail('bad-frame');
          const fields = frame as Record<string, unknown>;
          if ('join' in fields) join(fields);
          else if ('to' in fields) forward(fields);
          else fail('bad-frame');
        },
        closed() {
          if (!joined) return;
          const { room, member } = joined;
          joined = null;
          const members = rooms.get(room);
          members?.delete(member.peer);
          if (members?.size === 0) rooms.delete(room);
          broadcast(room, member.peer, { presence: { peer: member.peer, name: member.name, online: false } });
        },
      };
    },
  };
}
