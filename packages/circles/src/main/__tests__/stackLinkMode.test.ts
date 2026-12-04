import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { fakePortPair, settle } from '../../../../../src/main/services/stackHost/__tests__/fakePortPair';
import type { LinkToMain } from '../../shared/stackLinkWire';
import { LinkConnectError, type ListenerStream } from '../stackLinkConnect';
import { createStackLinkMode } from '../stackLinkMode';

const KEY = 'ab'.repeat(32);
const SEED = 'cd'.repeat(32);

function setup(open: (...args: unknown[]) => Promise<ListenerStream>) {
  const posted: LinkToMain[] = [];
  const dht = { destroy: vi.fn(async () => {}) };
  const makeDht = vi.fn(() => dht);
  const mode = createStackLinkMode({
    dht: makeDht as never,
    post: (m) => posted.push(m),
    open: open as never,
  });
  return { mode, posted, dht, makeDht };
}

describe('createStackLinkMode', () => {
  it('posts stack-link-failed with the DHT code and closes the port', async () => {
    const { mode, posted } = setup(() => Promise.reject(new LinkConnectError('PEER_NOT_FOUND')));
    const [linkEnd, mainEnd] = fakePortPair();
    mainEnd.start();
    mode.handle({ type: 'stack-link-open', id: 1, listenerKey: KEY, seed: SEED }, [linkEnd]);
    await settle();
    expect(posted).toEqual([expect.objectContaining({ type: 'stack-link-failed', id: 1, code: 'PEER_NOT_FOUND' })]);
    expect(linkEnd.closed).toBe(true);
    expect(JSON.stringify(posted)).not.toContain(SEED);
  });

  it('bridges an opened stream and posts opened, then closed with byte counts', async () => {
    const stream = new PassThrough();
    const { mode, posted } = setup(() => Promise.resolve(stream as unknown as ListenerStream));
    const [linkEnd, mainEnd] = fakePortPair();
    const got: unknown[] = [];
    mainEnd.on('message', ({ data }) => got.push(data));
    mainEnd.start();
    mode.handle({ type: 'stack-link-open', id: 2, listenerKey: KEY, seed: SEED }, [linkEnd]);
    await settle();
    expect(posted[0]).toMatchObject({ type: 'stack-link-opened', id: 2 });
    stream.write(Buffer.from('hi'));
    await settle();
    expect(got).toContainEqual({ t: 'data', b: new Uint8Array(Buffer.from('hi')) });
    mode.handle({ type: 'stack-link-close', id: 2 }, []);
    await settle();
    expect(posted[1]).toEqual({ type: 'stack-link-closed', id: 2, sent: 2, received: 0 });
  });

  it('cancels a pending open on stack-link-close', async () => {
    let resolveOpen!: (s: ListenerStream) => void;
    const { mode, posted } = setup(() => new Promise((r) => (resolveOpen = r)));
    const [linkEnd, mainEnd] = fakePortPair();
    mainEnd.start();
    mode.handle({ type: 'stack-link-open', id: 3, listenerKey: KEY, seed: SEED }, [linkEnd]);
    mode.handle({ type: 'stack-link-close', id: 3 }, []);
    const stream = new PassThrough();
    resolveOpen(stream as unknown as ListenerStream);
    await settle();
    expect(stream.destroyed).toBe(true);
    expect(linkEnd.closed).toBe(true);
    expect(posted.some((m) => m.type === 'stack-link-opened')).toBe(false);
  });

  it('destroys every stream and the DHT on stop', async () => {
    const streams = [new PassThrough(), new PassThrough()];
    let n = 0;
    const { mode, dht, makeDht } = setup(() => Promise.resolve(streams[n++] as unknown as ListenerStream));
    for (const id of [1, 2]) {
      const [linkEnd, mainEnd] = fakePortPair();
      mainEnd.start();
      mode.handle({ type: 'stack-link-open', id, listenerKey: KEY, seed: SEED }, [linkEnd]);
    }
    await settle();
    expect(makeDht).toHaveBeenCalledTimes(1);
    await mode.stop();
    expect(streams.every((s) => s.destroyed)).toBe(true);
    expect(dht.destroy).toHaveBeenCalledWith({ force: true });
  });
});
