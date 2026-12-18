import { describe, expect, it } from 'vitest';
import { createRelayHub, type RelayConnection } from '../hub';

/** A socket that keeps the frames the hub sends it, parsed. */
function fakeSocket() {
  const frames: Record<string, unknown>[] = [];
  const socket = {
    frames,
    closed: false as boolean | { code?: number; reason?: string },
    send: (text: string) => frames.push(JSON.parse(text) as Record<string, unknown>),
    close: (code?: number, reason?: string) => {
      socket.closed = { code, reason };
    },
  };
  return socket;
}

function hub(maxPayloadBytes?: number) {
  let next = 0;
  return createRelayHub({
    roomTokenValid: (room, token) => token === `token-${room}`,
    maxPayloadBytes,
    newPeerId: () => `peer-${++next}`,
  });
}

function join(h: ReturnType<typeof hub>, room: string, name: string) {
  const socket = fakeSocket();
  const connection: RelayConnection = h.open(socket);
  connection.message(JSON.stringify({ join: room, token: `token-${room}`, name }));
  const joined = socket.frames.find((f) => 'joined' in f)?.joined as string;
  return { socket, connection, peer: joined };
}

describe('relay hub', () => {
  it('refuses a payload limit under 1,024 bytes, which leaves no room for cards and replies', () => {
    expect(() => hub(1023)).toThrow(/at least 1024 bytes/);
    expect(() => hub(1024)).not.toThrow();
  });

  it('refuses a wrong token and closes the socket', () => {
    const h = hub();
    const socket = fakeSocket();
    h.open(socket).message(JSON.stringify({ join: 'room-a', token: 'wrong', name: 'Ann' }));
    expect(socket.frames).toEqual([{ error: 'refused' }]);
    expect(socket.closed).toBeTruthy();
  });

  it('assigns each connection its own peer id', () => {
    const h = hub();
    const a = join(h, 'room-a', 'Ann');
    const b = join(h, 'room-a', 'Bo');
    expect(a.socket.frames[0]).toEqual({ joined: 'peer-1', maxPayloadBytes: 4096 });
    expect(a.peer).toBe('peer-1');
    expect(b.peer).toBe('peer-2');
  });

  it('forwards a payload with the sender’s assigned id, whatever the frame claims', () => {
    const h = hub();
    const a = join(h, 'room-a', 'Ann');
    const b = join(h, 'room-a', 'Bo');
    a.connection.message(
      JSON.stringify({ to: b.peer, payload: { hello: 1 }, from: { channel: 'room-a', peer: 'someone-else' } }),
    );
    expect(b.socket.frames.at(-1)).toEqual({ from: { channel: 'room-a', peer: a.peer }, payload: { hello: 1 } });
  });

  it('drops a payload over the limit and tells the sender', () => {
    const h = hub(1024);
    const a = join(h, 'room-a', 'Ann');
    const b = join(h, 'room-a', 'Bo');
    const before = b.socket.frames.length;
    a.connection.message(JSON.stringify({ to: b.peer, payload: 'x'.repeat(1100) }));
    expect(b.socket.frames.length).toBe(before);
    expect(a.socket.frames.at(-1)).toEqual({ error: 'too-large', to: b.peer });
  });

  it('counts the limit in bytes, not characters', () => {
    const h = hub(1024);
    const a = join(h, 'room-a', 'Ann');
    const b = join(h, 'room-a', 'Bo');
    // 400 three-byte characters: 402 characters of JSON, 1,202 bytes.
    a.connection.message(JSON.stringify({ to: b.peer, payload: '€'.repeat(400) }));
    expect(a.socket.frames.at(-1)).toEqual({ error: 'too-large', to: b.peer });
  });

  it('never delivers to a peer in another room', () => {
    const h = hub();
    const a = join(h, 'room-a', 'Ann');
    const c = join(h, 'room-b', 'Cy');
    const before = c.socket.frames.length;
    a.connection.message(JSON.stringify({ to: c.peer, payload: { hello: 1 } }));
    expect(c.socket.frames.length).toBe(before);
    expect(a.socket.frames.at(-1)).toEqual({ error: 'unknown-peer', to: c.peer });
  });

  it('tells a joiner who is already there, and the room who joined', () => {
    const h = hub();
    const a = join(h, 'room-a', 'Ann');
    const b = join(h, 'room-a', 'Bo');
    expect(b.socket.frames).toContainEqual({ presence: { peer: a.peer, name: 'Ann', online: true } });
    expect(a.socket.frames).toContainEqual({ presence: { peer: b.peer, name: 'Bo', online: true } });
  });

  it('sends presence offline to the room when a connection closes', () => {
    const h = hub();
    const a = join(h, 'room-a', 'Ann');
    const b = join(h, 'room-a', 'Bo');
    const c = join(h, 'room-b', 'Cy');
    const cBefore = c.socket.frames.length;
    b.connection.closed();
    expect(a.socket.frames.at(-1)).toEqual({ presence: { peer: b.peer, name: 'Bo', online: false } });
    expect(c.socket.frames.length).toBe(cBefore);
    a.connection.message(JSON.stringify({ to: b.peer, payload: 1 }));
    expect(a.socket.frames.at(-1)).toEqual({ error: 'unknown-peer', to: b.peer });
  });

  it('answers a frame it can’t read, or a send before joining, with an error', () => {
    const h = hub();
    const socket = fakeSocket();
    const connection = h.open(socket);
    connection.message('not json');
    connection.message(JSON.stringify({ to: 'peer-1', payload: 1 }));
    expect(socket.frames).toEqual([{ error: 'bad-frame' }, { error: 'not-joined' }]);
  });

  it('refuses a second join on one connection', () => {
    const h = hub();
    const a = join(h, 'room-a', 'Ann');
    a.connection.message(JSON.stringify({ join: 'room-b', token: 'token-room-b', name: 'Ann' }));
    expect(a.socket.frames.at(-1)).toEqual({ error: 'already-joined' });
  });

  it('refuses a name already online in the room', () => {
    const h = hub();
    join(h, 'room-a', 'Dana');
    const socket = fakeSocket();
    h.open(socket).message(JSON.stringify({ join: 'room-a', token: 'token-room-a', name: 'Dana' }));
    expect(socket.frames).toEqual([{ error: 'name-taken' }]);
    expect(socket.closed).toBeTruthy();
    expect(join(h, 'room-b', 'Dana').peer).toBeTruthy();
  });

  it('uses the name the token check gives, not the one the joiner claims', () => {
    const h = createRelayHub({
      roomTokenValid: (_room, token) => (token === 'dana-token' ? { name: 'Dana' } : token === 'eve-token' ? { name: 'Eve' } : false),
      newPeerId: (() => {
        let n = 0;
        return () => `peer-${++n}`;
      })(),
    });
    const dana = fakeSocket();
    h.open(dana).message(JSON.stringify({ join: 'room', token: 'dana-token', name: 'Dana' }));
    const eve = fakeSocket();
    h.open(eve).message(JSON.stringify({ join: 'room', token: 'eve-token', name: 'Dana' }));
    expect(eve.frames).toContainEqual({ presence: { peer: 'peer-1', name: 'Dana', online: true } });
    expect(dana.frames).toContainEqual({ presence: { peer: 'peer-2', name: 'Eve', online: true } });
  });
});
