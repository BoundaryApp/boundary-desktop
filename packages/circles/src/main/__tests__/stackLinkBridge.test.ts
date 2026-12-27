import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { fakePortPair, settle } from '../../../../../src/main/services/stackHost/__tests__/fakePortPair';
import { LINK_CHUNK_BYTES, LINK_WINDOW_BYTES, type LinkFrame } from '../../shared/stackLinkWire';
import { bridgeStreamToPort } from '../stackLinkBridge';
import type { ListenerStream } from '../stackLinkConnect';

/** A socket double: the test pushes what it reads; what it writes goes to a sink that holds until released. */
function fakeSocket() {
  const callbacks: Array<() => void> = [];
  const written: Buffer[] = [];
  const stream = new Duplex({
    highWaterMark: 16,
    read() {},
    write(chunk: Buffer, _e, cb) {
      written.push(chunk);
      callbacks.push(cb);
    },
  });
  return Object.assign(stream, {
    written,
    release() {
      while (callbacks.length) callbacks.shift()!();
    },
    /** Bytes the remote sends; flows to the bridge. */
    feed(b: Buffer) {
      stream.push(b);
    },
  });
}

function setup() {
  const stream = fakeSocket();
  const [bridgeEnd, mainEnd] = fakePortPair();
  const received: LinkFrame[] = [];
  mainEnd.on('message', ({ data }) => received.push(data));
  mainEnd.start();
  const { closed } = bridgeStreamToPort(stream as unknown as ListenerStream, bridgeEnd);
  return { stream, bridgeEnd, mainEnd, received, closed };
}

const dataBytes = (frames: LinkFrame[]) =>
  frames.reduce((n, f) => n + (f.t === 'data' ? f.b.length : 0), 0);

describe('bridgeStreamToPort', () => {
  it('pauses the DHT socket while main holds no credit', async () => {
    const { stream, received } = setup();
    for (let i = 0; i < 20; i++) stream.feed(Buffer.alloc(LINK_CHUNK_BYTES, 1));
    await settle();
    expect(dataBytes(received)).toBe(LINK_WINDOW_BYTES);
    expect(received.every((f) => f.t !== 'data' || f.b.length <= LINK_CHUNK_BYTES)).toBe(true);
    expect(stream.isPaused()).toBe(true);
  });

  it('resumes it on a grant', async () => {
    const { stream, mainEnd, received } = setup();
    for (let i = 0; i < 20; i++) stream.feed(Buffer.alloc(LINK_CHUNK_BYTES, 1));
    await settle();
    mainEnd.postMessage({ t: 'credit', n: LINK_CHUNK_BYTES * 2 });
    await settle();
    expect(dataBytes(received)).toBe(LINK_WINDOW_BYTES + LINK_CHUNK_BYTES * 2);
    mainEnd.postMessage({ t: 'credit', n: LINK_WINDOW_BYTES });
    await settle(200);
    expect(dataBytes(received)).toBe(20 * LINK_CHUNK_BYTES);
    expect(stream.isPaused()).toBe(false);
  });

  it("withholds credit while the socket's write returns false, until drain", async () => {
    const { stream, mainEnd, received } = setup();
    // Nothing reads the PassThrough, so its small buffer fills and write() returns false.
    for (let i = 0; i < 8; i++) mainEnd.postMessage({ t: 'data', b: new Uint8Array(LINK_CHUNK_BYTES).fill(2) });
    await settle();
    expect(received.some((f) => f.t === 'credit')).toBe(false);
    stream.release();
    await settle();
    const credit = received.filter((f) => f.t === 'credit').reduce((n, f) => n + (f.t === 'credit' ? f.n : 0), 0);
    expect(credit).toBe(LINK_WINDOW_BYTES / 2);
  });

  describe('ends and errors both ways', () => {
    it('stream end sends end', async () => {
      const { stream, received } = setup();
      stream.push(null);
      await settle();
      expect(received).toContainEqual({ t: 'end' });
    });

    it('stream error sends error with its code, else STREAM_ERROR', async () => {
      const a = setup();
      a.stream.destroy(Object.assign(new Error('x'), { code: 'ECONNRESET' }));
      await settle();
      expect(a.received).toContainEqual({ t: 'error', code: 'ECONNRESET' });
      const b = setup();
      b.stream.destroy(new Error('x'));
      await settle();
      expect(b.received).toContainEqual({ t: 'error', code: 'STREAM_ERROR' });
    });

    it('port end ends the stream', async () => {
      const { stream, mainEnd } = setup();
      stream.release();
      const ended = new Promise<void>((resolve) => stream.on('finish', resolve));
      mainEnd.postMessage({ t: 'end' });
      await settle();
      await ended;
    });

    it('port error, and port close, destroy the stream', async () => {
      const a = setup();
      a.mainEnd.postMessage({ t: 'error', code: 'X' });
      await settle();
      expect(a.stream.destroyed).toBe(true);
      const b = setup();
      b.mainEnd.close();
      await settle();
      expect(b.stream.destroyed).toBe(true);
      await expect(b.closed).resolves.toEqual({ sent: 0, received: 0 });
    });
  });

  it('counts bytes both ways', async () => {
    const { stream, mainEnd, closed } = setup();
    stream.feed(Buffer.alloc(10));
    mainEnd.postMessage({ t: 'data', b: new Uint8Array(7) });
    await settle();
    stream.destroy();
    await expect(closed).resolves.toEqual({ sent: 10, received: 7 });
  });

  it('answers an overrun with LINK_OVERRUN and destroys the stream', async () => {
    const { stream, mainEnd, received } = setup();
    for (let i = 0; i < 17; i++) mainEnd.postMessage({ t: 'data', b: new Uint8Array(LINK_CHUNK_BYTES) });
    await settle(100);
    expect(received).toContainEqual({ t: 'error', code: 'LINK_OVERRUN' });
    expect(stream.destroyed).toBe(true);
  });

  it.each([
    ['an oversized data frame', { t: 'data', b: new Uint8Array(LINK_CHUNK_BYTES + 1) }],
    ['a bad credit frame', { t: 'credit', n: 0 }],
    ['an unknown frame', { t: 'pause' }],
    ['no frame', null],
  ])('answers %s with LINK_PROTOCOL and destroys the stream', async (_name, message) => {
    const { stream, mainEnd, received } = setup();
    mainEnd.postMessage(message as LinkFrame);
    await settle();
    expect(received).toContainEqual({ t: 'error', code: 'LINK_PROTOCOL' });
    expect(stream.destroyed).toBe(true);
  });

  it('ignores any data frame after main’s end, even a malformed one', async () => {
    const { stream, mainEnd, received } = setup();
    // Keeps the stream open past its end, as a socket with bytes still to write is.
    stream.write(Buffer.from('held'));
    mainEnd.postMessage({ t: 'end' });
    mainEnd.postMessage({ t: 'data', b: 'late' } as unknown as LinkFrame);
    await settle();
    expect(received).toEqual([]);
    expect(stream.destroyed).toBe(false);
  });

  it('sends end at zero credit', async () => {
    const { stream, received } = setup();
    for (let i = 0; i < 16; i++) stream.feed(Buffer.alloc(LINK_CHUNK_BYTES, 1));
    stream.push(null);
    await settle();
    expect(dataBytes(received)).toBe(LINK_WINDOW_BYTES);
    expect(received).toContainEqual({ t: 'end' });
  });

  it('flushes pending data before closing the port', async () => {
    const { stream, mainEnd, received, bridgeEnd } = setup();
    for (let i = 0; i < 15; i++) stream.feed(Buffer.alloc(LINK_CHUNK_BYTES, 1));
    // One chunk bigger than the credit left, so its tail waits in the bridge.
    stream.feed(Buffer.alloc(LINK_CHUNK_BYTES * 2, 1));
    await settle();
    stream.destroy();
    await settle();
    expect(bridgeEnd.closed).toBe(false);
    mainEnd.postMessage({ t: 'credit', n: LINK_CHUNK_BYTES });
    await settle();
    expect(dataBytes(received)).toBe(17 * LINK_CHUNK_BYTES);
    expect(received[received.length - 1]).toEqual({ t: 'end' });
    expect(bridgeEnd.closed).toBe(true);
  });
});
