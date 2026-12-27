import { describe, expect, it } from 'vitest';
import type { Duplex } from 'node:stream';
import {
  CreditWindow,
  LINK_CHUNK_BYTES,
  LINK_WINDOW_BYTES,
  ReceiveWindow,
  type LinkFrame,
} from '../../../../../../packages/circles/src/shared/stackLinkWire';
import { fakePortPair, settle, type FakePort } from '../../__tests__/fakePortPair';
import { portDuplex } from '../portDuplex';

const KiB = 1024;
const MiB = 1024 * KiB;

/** A duplex on one end and a scripted peer on the other that records what it receives. */
function setup() {
  const [local, peer] = fakePortPair();
  const duplex = portDuplex(local);
  const received: LinkFrame[] = [];
  peer.on('message', (e: { data: LinkFrame }) => received.push(e.data));
  peer.start();
  return { local, peer, duplex, received };
}

const dataFrames = (frames: LinkFrame[]) =>
  frames.filter((f): f is Extract<LinkFrame, { t: 'data' }> => f.t === 'data');
const dataBytes = (frames: LinkFrame[]) => dataFrames(frames).reduce((n, f) => n + f.b.length, 0);
const credits = (frames: LinkFrame[]) =>
  frames.filter((f): f is Extract<LinkFrame, { t: 'credit' }> => f.t === 'credit').map((f) => f.n);

function sendData(peer: FakePort, bytes: number, fill = 0) {
  for (let sent = 0; sent < bytes; sent += LINK_CHUNK_BYTES) {
    const n = Math.min(LINK_CHUNK_BYTES, bytes - sent);
    peer.postMessage({ t: 'data', b: new Uint8Array(n).fill(fill) });
  }
}

function errorOf(duplex: Duplex) {
  return new Promise<Error & { code?: string }>((resolve) => duplex.once('error', resolve));
}

describe('stackLinkWire constants', () => {
  it('uses the agreed chunk, window and timeout values', async () => {
    const wire = await import('../../../../../../packages/circles/src/shared/stackLinkWire');
    expect(wire.LINK_CHUNK_BYTES).toBe(64 * 1024);
    expect(wire.LINK_WINDOW_BYTES).toBe(1024 * 1024);
    expect(wire.LINK_CONNECT_TIMEOUT_MS).toBe(30_000);
  });
});

describe('CreditWindow', () => {
  it('starts with the window and hands out no more than it holds', () => {
    const w = new CreditWindow();
    expect(w.available).toBe(LINK_WINDOW_BYTES);
    expect(w.take(LINK_WINDOW_BYTES + 5)).toBe(LINK_WINDOW_BYTES);
    expect(w.available).toBe(0);
    expect(w.take(10)).toBe(0);
    w.grant(100);
    expect(w.take(60)).toBe(60);
    expect(w.available).toBe(40);
  });
});

describe('ReceiveWindow', () => {
  it('throws on data past the granted credit', () => {
    const w = new ReceiveWindow();
    w.received(LINK_WINDOW_BYTES);
    expect(() => w.received(1)).toThrow(expect.objectContaining({ code: 'LINK_OVERRUN' }));
  });

  it('returns credit once half the window is owed, and the peer may then send that much more', () => {
    const w = new ReceiveWindow();
    w.received(LINK_WINDOW_BYTES);
    expect(w.consumed(LINK_WINDOW_BYTES / 2 - 1)).toBe(0);
    expect(w.consumed(1)).toBe(LINK_WINDOW_BYTES / 2);
    w.received(LINK_WINDOW_BYTES / 2);
    expect(() => w.received(1)).toThrow();
  });
});

describe('portDuplex', () => {
  it('delivers chunks in order and splits writes over 64 KiB', async () => {
    const { duplex, received } = setup();
    const payload = Buffer.alloc(150 * KiB);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    duplex.write(payload);
    duplex.write(Buffer.from('tail'));
    await settle();

    const sizes = dataFrames(received).map((f) => f.b.length);
    expect(sizes).toEqual([64 * KiB, 64 * KiB, 22 * KiB, 4]);
    for (const f of dataFrames(received)) {
      expect(f.b.length).toBeLessThanOrEqual(LINK_CHUNK_BYTES);
      // Each frame carries its own buffer, not a view into the whole write.
      expect(f.b.buffer.byteLength).toBe(f.b.length);
    }
    const joined = Buffer.concat(dataFrames(received).map((f) => f.b));
    expect(joined).toEqual(Buffer.concat([payload, Buffer.from('tail')]));
  });

  it('reads frames from the peer in order', async () => {
    const { duplex, peer } = setup();
    const chunks: Buffer[] = [];
    duplex.on('data', (c: Buffer) => chunks.push(c));
    peer.postMessage({ t: 'data', b: new Uint8Array([1, 2]) });
    peer.postMessage({ t: 'data', b: new Uint8Array([3]) });
    peer.postMessage({ t: 'data', b: new Uint8Array([4, 5, 6]) });
    await settle();
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  });

  it('stops sending at zero credit and resumes on a grant', async () => {
    const { duplex, peer, received } = setup();
    let called = false;
    duplex.write(Buffer.alloc(3 * MiB), () => (called = true));
    await settle();
    expect(dataBytes(received)).toBe(1 * MiB);
    expect(dataFrames(received)).toHaveLength(16);
    expect(called).toBe(false);

    peer.postMessage({ t: 'credit', n: 512 * KiB });
    await settle();
    expect(dataBytes(received)).toBe(1 * MiB + 512 * KiB);
    expect(called).toBe(false);

    peer.postMessage({ t: 'credit', n: 1536 * KiB });
    await settle();
    expect(dataBytes(received)).toBe(3 * MiB);
    expect(called).toBe(true);
  });

  it('grants credit only after half the window is consumed', async () => {
    const { duplex, peer, received } = setup();
    duplex.on('data', () => {});
    sendData(peer, LINK_WINDOW_BYTES / 2 - LINK_CHUNK_BYTES);
    await settle();
    expect(credits(received)).toEqual([]);

    sendData(peer, LINK_CHUNK_BYTES);
    await settle();
    expect(credits(received)).toEqual([LINK_WINDOW_BYTES / 2]);
  });

  it('withholds credit while the reader is paused', async () => {
    const { duplex, peer, received } = setup();
    duplex.pause();
    sendData(peer, LINK_WINDOW_BYTES);
    await settle();
    expect(credits(received)).toEqual([]);

    let read = 0;
    duplex.on('data', (c: Buffer) => (read += c.length));
    duplex.resume();
    await settle();
    expect(read).toBe(LINK_WINDOW_BYTES);
    expect(credits(received).reduce((a, b) => a + b, 0)).toBe(LINK_WINDOW_BYTES);
  });

  it('ends both ways', async () => {
    const { duplex, peer, received } = setup();
    duplex.end(Buffer.from('bye'));
    await settle();
    expect(received.map((f) => f.t)).toEqual(['data', 'end']);

    const ended = new Promise<void>((resolve) => duplex.once('end', resolve));
    duplex.resume();
    peer.postMessage({ t: 'end' });
    await ended;

    // Data after the peer's end is ignored, not thrown.
    peer.postMessage({ t: 'data', b: new Uint8Array([1]) });
    peer.postMessage({ t: 'end' });
    await settle();
  });

  it('ignores any data frame after the peer\'s end, even a malformed one', async () => {
    const { duplex, peer, received } = setup();
    // Unread bytes keep the duplex open past the peer's end.
    peer.postMessage({ t: 'data', b: new Uint8Array([1]) });
    peer.postMessage({ t: 'end' });
    peer.postMessage({ t: 'data', b: 'late' } as unknown as LinkFrame);
    await settle();
    expect(duplex.destroyed).toBe(false);
    expect(received).toEqual([]);
  });

  it.each([
    ['an oversized data frame', { t: 'data', b: new Uint8Array(LINK_CHUNK_BYTES + 1) }],
    ['a bad credit frame', { t: 'credit', n: 0 }],
    ['an unknown frame', { t: 'pause' }],
    ['no frame', null],
  ])('destroys with LINK_PROTOCOL on %s', async (_name, message) => {
    const { duplex, peer, received } = setup();
    const err = errorOf(duplex);
    peer.postMessage(message as LinkFrame);
    expect(await err).toMatchObject({ code: 'LINK_PROTOCOL', message: 'The peer sent a malformed frame' });
    await settle();
    expect(received).toContainEqual({ t: 'error', code: 'LINK_PROTOCOL' });
  });

  it('destroys with ERR when the peer\'s error has no code', async () => {
    const { duplex, peer } = setup();
    const err = errorOf(duplex);
    peer.postMessage({ t: 'error' } as LinkFrame);
    expect((await err).code).toBe('ERR');
  });

  it('destroys with the peer\'s error code', async () => {
    const { duplex, peer } = setup();
    const err = errorOf(duplex);
    peer.postMessage({ t: 'error', code: 'PEER_UNREACHABLE' });
    expect((await err).code).toBe('PEER_UNREACHABLE');
    expect(duplex.destroyed).toBe(true);
  });

  it('sends error with the local error\'s code', async () => {
    const { duplex, peer, received } = setup();
    duplex.on('error', () => {});
    let closed = 0;
    peer.on('close', () => closed++);
    duplex.destroy(Object.assign(new Error('boom'), { code: 'ESOMETHING' }));
    await settle();
    expect(received).toEqual([{ t: 'error', code: 'ESOMETHING' }]);
    expect(closed).toBe(1);

    // Without a code the frame says ERR; a second destroy does nothing.
    const other = setup();
    other.duplex.on('error', () => {});
    other.duplex.destroy(new Error('no code'));
    other.duplex.destroy(new Error('again'));
    await settle();
    expect(other.received).toEqual([{ t: 'error', code: 'ERR' }]);
  });

  it('sends end when destroyed without an error', async () => {
    const { duplex, received } = setup();
    duplex.destroy();
    await settle();
    expect(received).toEqual([{ t: 'end' }]);
  });

  it('fails a held write callback when destroyed', async () => {
    const { duplex } = setup();
    duplex.on('error', () => {});
    const result = new Promise<Error | null | undefined>((resolve) =>
      duplex.write(Buffer.alloc(2 * MiB), resolve)
    );
    await settle();
    duplex.destroy(Object.assign(new Error('stop'), { code: 'ESTOP' }));
    const err = await result;
    expect(err).toBeInstanceOf(Error);
  });

  it('destroys with PORT_CLOSED when the port closes mid-stream', async () => {
    const { duplex, peer } = setup();
    const err = errorOf(duplex);
    sendData(peer, 10);
    peer.close();
    expect((await err).code).toBe('PORT_CLOSED');

    // Frames after close are ignored.
    peer.postMessage({ t: 'data', b: new Uint8Array([1]) });
    await settle();
  });

  it('closes after the peer ends and the port closes', async () => {
    const { peer, duplex } = setup();
    duplex.resume();
    const errors: Error[] = [];
    duplex.on('error', (e) => errors.push(e));
    const closed = new Promise<void>((resolve) => duplex.once('close', resolve));
    peer.postMessage({ t: 'end' });
    peer.close();
    await closed;
    expect(errors).toEqual([]);
  });

  it('keeps the last bytes for a reader that reads after the port closes', async () => {
    const { peer, duplex } = setup();
    const closed = new Promise<void>((resolve) => duplex.once('close', resolve));
    peer.postMessage({ t: 'data', b: new Uint8Array([7, 8, 9]) });
    peer.postMessage({ t: 'end' });
    peer.close();
    await settle();
    expect(duplex.destroyed).toBe(false);
    const chunks: number[] = [];
    duplex.on('data', (b: Buffer) => chunks.push(...b));
    await closed;
    expect(chunks).toEqual([7, 8, 9]);
  });

  it('closes quietly after both sides end', async () => {
    const { duplex, peer } = setup();
    const errors: Error[] = [];
    duplex.on('error', (e) => errors.push(e));
    duplex.resume();
    duplex.end();
    peer.postMessage({ t: 'end' });
    await new Promise((resolve) => duplex.once('close', resolve));
    await settle();
    expect(errors).toEqual([]);
  });

  it('moves a large write between two duplexes without more than a window in flight', async () => {
    const [portA, portB] = fakePortPair();
    const a = portDuplex(portA);
    const b = portDuplex(portB);
    const total = 16 * MiB;
    let read = 0;
    let maxInFlight = 0;
    b.on('data', (c: Buffer) => {
      read += c.length;
    });
    const posted = () => dataBytes(portA.posted);
    portB.on('message', () => {
      maxInFlight = Math.max(maxInFlight, posted() - read);
    });
    const done = new Promise<void>((resolve) => b.once('end', resolve));
    const source = Buffer.alloc(total, 7);
    for (let off = 0; off < total; off += 32 * KiB) a.write(source.subarray(off, off + 32 * KiB));
    a.end();
    await done;
    expect(read).toBe(total);
    expect(maxInFlight).toBeLessThanOrEqual(LINK_WINDOW_BYTES);
  });

  it('destroys with LINK_OVERRUN when the peer sends past its credit', async () => {
    const { duplex, peer, received } = setup();
    duplex.pause();
    const err = errorOf(duplex);
    sendData(peer, LINK_WINDOW_BYTES + 1);
    expect((await err).code).toBe('LINK_OVERRUN');
    await settle();
    expect(received).toContainEqual({ t: 'error', code: 'LINK_OVERRUN' });
  });
});
