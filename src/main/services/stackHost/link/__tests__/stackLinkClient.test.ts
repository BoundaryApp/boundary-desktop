import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Duplex } from 'node:stream';
import { LINK_CONNECT_TIMEOUT_MS, type LinkToMain, type MainToLink } from '../../../../../../packages/circles/src/shared/stackLinkWire';
import { fakePortPair, settle, type FakePort } from '../../__tests__/fakePortPair';

const h = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() }, MessageChannelMain: class {}, app: {} }));
vi.mock('../../../../host/log', () => ({ persistDebugLog: h.log }));

class FakeChild extends EventEmitter {
  pid = 4242;
  sent: { msg: MainToLink; transfer: unknown[] }[] = [];
  killed = false;
  exited = false;
  /** Ports main transferred, by open id; the child end of each. */
  childPorts = new Map<number, FakePort>();
  postMessage(msg: MainToLink, transfer: unknown[] = []) {
    if (this.throwOnOpen && msg.type === 'stack-link-open') throw new Error('channel closed');
    this.sent.push({ msg, transfer });
    if (msg.type === 'stack-link-open') this.childPorts.set(msg.id, transfer[0] as FakePort);
    if (msg.type === 'stack-link-stop' && this.autoExit) queueMicrotask(() => this.exit(0));
  }
  autoExit = false;
  exitDelayMs = 0;
  throwOnOpen = false;
  kill() {
    this.killed = true;
    if (this.exitDelayMs) setTimeout(() => this.exit(null), this.exitDelayMs);
    else this.exit(null);
    return true;
  }
  exit(code: number | null) {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code);
  }
  reply(msg: LinkToMain) {
    this.emit('message', msg);
  }
  types() {
    return this.sent.map((s) => s.msg.type);
  }
}

async function load() {
  vi.resetModules();
  const client = await import('../stackLinkClient');
  const errors = await import('../linkErrors');
  const keys = await import('../stackLinkKey');
  const children: FakeChild[] = [];
  const keyFn = vi.fn(async () => ({ seed: Buffer.alloc(32, 7) }));
  const deps = {
    fork: vi.fn(() => {
      const child = new FakeChild();
      children.push(child);
      return child;
    }),
    channel: () => {
      const [port1, port2] = fakePortPair();
      return { port1, port2 };
    },
    key: keyFn,
    now: () => Date.now(),
  };
  return { client, errors, keys, children, deps, keyFn };
}

const A = 'a'.repeat(64);

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('stackLinkClient', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    h.log.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('forks once for two opens made together', async () => {
    const { client, children, deps } = await load();
    const first = client.openStackLink(A, deps as never);
    const second = client.openStackLink(A, deps as never);
    await flush();
    expect(children).toHaveLength(1);
    const opens = children[0].sent.filter((s) => s.msg.type === 'stack-link-open');
    expect(opens).toHaveLength(2);
    for (const { msg } of opens) children[0].reply({ type: 'stack-link-opened', id: (msg as { id: number }).id, ms: 5 });
    const [a, b] = await Promise.all([first, second]);
    a.destroy();
    b.destroy();
  });

  it('resolves a duplex that carries bytes to the child\'s port', async () => {
    const { client, children, deps } = await load();
    const pending = client.openStackLink(A, deps as never);
    await flush();
    const child = children[0];
    const open = child.sent[0];
    expect(open.msg).toMatchObject({ type: 'stack-link-open', listenerKey: A, seed: '07'.repeat(32) });
    expect(open.transfer).toHaveLength(1);
    child.reply({ type: 'stack-link-opened', id: (open.msg as { id: number }).id, ms: 12 });
    const duplex: Duplex = await pending;
    const port = child.childPorts.get((open.msg as { id: number }).id)!;
    const frames: unknown[] = [];
    port.on('message', (e: { data: unknown }) => frames.push(e.data));
    port.start();
    duplex.write(Buffer.from('SSH-2.0'));
    vi.useRealTimers();
    await settle();
    expect(frames).toEqual([{ t: 'data', b: new Uint8Array(Buffer.from('SSH-2.0')) }]);
    const logged = JSON.stringify(h.log.mock.calls);
    expect(logged).not.toContain('0707');
    expect(logged).not.toContain(A);
    duplex.destroy();
  });

  it('logs missing addons by name, and an uncaught error in the process by kind and name only', async () => {
    const { client, children, deps } = await load();
    const pending = client.openStackLink(A, deps as never);
    await flush();
    children[0].reply({ type: 'stack-link-ready', addonsMissing: [] });
    expect(h.log).not.toHaveBeenCalledWith('stack-link', 'native addons missing', expect.anything());
    children[0].reply({ type: 'stack-link-ready', addonsMissing: ['udx-native'] });
    expect(h.log).toHaveBeenCalledWith('stack-link', 'native addons missing', { addons: ['udx-native'] });
    children[0].reply({
      type: 'log',
      message: 'uncaught error',
      data: { kind: 'exception', name: 'TypeError', error: 'secret host.example', stack: 'at host.example' },
    } as never);
    expect(h.log).toHaveBeenCalledWith('stack-link', 'process error', { kind: 'exception', name: 'TypeError' });
    expect(JSON.stringify(h.log.mock.calls)).not.toContain('host.example');
    children[0].reply({ type: 'log', message: 'peer connected', data: { peer: 'abc' } } as never);
    expect(h.log).toHaveBeenCalledTimes(3);
    void pending.catch((): void => undefined);
  });

  it('rejects with the mapped reason when the child reports a failure', async () => {
    const { client, errors, children, deps } = await load();
    const pending = client.openStackLink(A, deps as never);
    await flush();
    const id = (children[0].sent[0].msg as { id: number }).id;
    children[0].reply({ type: 'stack-link-failed', id, code: 'PEER_NOT_FOUND', ms: 3 });
    await expect(pending).rejects.toMatchObject({ reason: 'listener_not_found', code: 'PEER_NOT_FOUND' });
    await expect(pending).rejects.toBeInstanceOf(errors.StackLinkError);
    expect(h.log).toHaveBeenCalledWith('stack-link', 'failed', { code: 'PEER_NOT_FOUND', reason: 'listener_not_found', ms: 3 });
  });

  function openIds(child: FakeChild) {
    return child.sent.filter((s) => s.msg.type === 'stack-link-open').map((s) => (s.msg as { id: number }).id);
  }

  it('waits out the random-punch limit and opens again after HOLEPUNCH_ABORTED', async () => {
    const { client, children, deps } = await load();
    const pending = client.openStackLink(A, deps as never);
    await flush();
    children[0].reply({ type: 'stack-link-failed', id: openIds(children[0])[0], code: 'HOLEPUNCH_ABORTED', ms: 1400 });
    await flush();
    expect(h.log).toHaveBeenCalledWith('stack-link', 'retry after punch limit', { attempt: 1, waitMs: client.RANDOM_PUNCH_WAIT_MS });
    await vi.advanceTimersByTimeAsync(client.RANDOM_PUNCH_WAIT_MS - 1);
    expect(openIds(children[0])).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    const ids = openIds(children[0]);
    expect(ids).toHaveLength(2);
    children[0].reply({ type: 'stack-link-opened', id: ids[1], ms: 4000 });
    (await pending).destroy();
    expect(children).toHaveLength(1);
  });

  it('retries HOLEPUNCH_ABORTED up to RANDOM_PUNCH_RETRIES times, then rejects with listener_unreachable', async () => {
    const { client, children, deps, keyFn } = await load();
    const caught = client.openStackLink(A, deps as never).catch((e) => e);
    await flush();
    const tries = client.RANDOM_PUNCH_RETRIES + 1;
    for (let i = 0; i < tries; i++) {
      children[0].reply({ type: 'stack-link-failed', id: openIds(children[0])[i], code: 'HOLEPUNCH_ABORTED', ms: 1 });
      await flush();
      if (i < tries - 1) {
        expect(h.log).toHaveBeenCalledWith('stack-link', 'retry after punch limit', { attempt: i + 1, waitMs: client.RANDOM_PUNCH_WAIT_MS });
        await vi.advanceTimersByTimeAsync(client.RANDOM_PUNCH_WAIT_MS);
        await flush();
      }
    }
    await expect(caught).resolves.toMatchObject({ reason: 'listener_unreachable', code: 'HOLEPUNCH_ABORTED' });
    await vi.advanceTimersByTimeAsync(client.RANDOM_PUNCH_WAIT_MS);
    expect(openIds(children[0])).toHaveLength(tries);
    expect(keyFn).toHaveBeenCalledTimes(1);
  });

  it('opens on a later retry when the listener is still in its window', async () => {
    const { client, children, deps } = await load();
    const pending = client.openStackLink(A, deps as never);
    await flush();
    for (let i = 0; i < 2; i++) {
      children[0].reply({ type: 'stack-link-failed', id: openIds(children[0])[i], code: 'HOLEPUNCH_ABORTED', ms: 1 });
      await flush();
      await vi.advanceTimersByTimeAsync(client.RANDOM_PUNCH_WAIT_MS);
      await flush();
    }
    children[0].reply({ type: 'stack-link-opened', id: openIds(children[0])[2], ms: 4000 });
    (await pending).destroy();
  });

  it('does not retry other failures', async () => {
    const { client, children, deps } = await load();
    const caught = client.openStackLink(A, deps as never).catch((e) => e);
    await flush();
    children[0].reply({ type: 'stack-link-failed', id: openIds(children[0])[0], code: 'CANNOT_HOLEPUNCH', ms: 1 });
    await expect(caught).resolves.toMatchObject({ reason: 'listener_unreachable', code: 'CANNOT_HOLEPUNCH' });
    await vi.advanceTimersByTimeAsync(client.RANDOM_PUNCH_WAIT_MS);
    expect(openIds(children[0])).toHaveLength(1);
  });

  it('gives up the retry when the app quits during the wait', async () => {
    const { client, children, deps } = await load();
    const caught = client.openStackLink(A, deps as never).catch((e) => e);
    await flush();
    children[0].autoExit = true;
    children[0].reply({ type: 'stack-link-failed', id: openIds(children[0])[0], code: 'HOLEPUNCH_ABORTED', ms: 1 });
    await flush();
    await client.stopStackLink();
    await vi.advanceTimersByTimeAsync(client.RANDOM_PUNCH_WAIT_MS);
    await expect(caught).resolves.toMatchObject({ code: 'SHUTDOWN' });
    expect(children).toHaveLength(1);
  });

  it('rejects with listener_unreachable when the child never answers', async () => {
    const { client, children, deps } = await load();
    const pending = client.openStackLink(A, deps as never);
    const caught = pending.catch((e) => e);
    await flush();
    await vi.advanceTimersByTimeAsync(LINK_CONNECT_TIMEOUT_MS + 5_000);
    await expect(caught).resolves.toMatchObject({ reason: 'listener_unreachable', code: 'TIMEOUT' });
    expect(children[0].types()).toContain('stack-link-close');
    expect(h.log).toHaveBeenCalledWith('stack-link', 'failed', {
      code: 'TIMEOUT',
      reason: 'listener_unreachable',
      ms: LINK_CONNECT_TIMEOUT_MS + 5_000,
    });
    // A late answer for the abandoned id is ignored.
    const id = (children[0].sent[0].msg as { id: number }).id;
    children[0].reply({ type: 'stack-link-failed', id, code: 'CANCELLED', ms: 30000 });
  });

  it('errors every open link when the process exits, and forks again on the next open', async () => {
    const { client, children, deps } = await load();
    const p = client.openStackLink(A, deps as never);
    await flush();
    children[0].reply({ type: 'stack-link-opened', id: (children[0].sent[0].msg as { id: number }).id, ms: 1 });
    const duplex = await p;
    const failed = new Promise<Error & { code?: string }>((resolve) => duplex.on('error', resolve));
    const pending = client.openStackLink(A, deps as never);
    const pendingCaught = pending.catch((e) => e);
    await flush();
    children[0].exit(1);
    expect((await failed).code).toBe('LINK_PROCESS_EXITED');
    await expect(pendingCaught).resolves.toMatchObject({ reason: 'listener_unreachable' });
    expect(h.log).toHaveBeenCalledWith('stack-link', 'exited', { code: 1 });

    const again = client.openStackLink(A, deps as never);
    await flush();
    expect(children).toHaveLength(2);
    children[1].reply({ type: 'stack-link-opened', id: (children[1].sent[0].msg as { id: number }).id, ms: 1 });
    (await again).destroy();
  });

  it('stops the child after a minute with no links, not while one is open', async () => {
    const { client, children, deps } = await load();
    const p = client.openStackLink(A, deps as never);
    await flush();
    const child = children[0];
    child.autoExit = true;
    child.reply({ type: 'stack-link-opened', id: (child.sent[0].msg as { id: number }).id, ms: 1 });
    const duplex = await p;
    await vi.advanceTimersByTimeAsync(client.LINK_IDLE_EXIT_MS * 2);
    expect(child.types()).not.toContain('stack-link-stop');
    duplex.destroy();
    await flush();
    await vi.advanceTimersByTimeAsync(client.LINK_IDLE_EXIT_MS - 1);
    expect(child.types()).not.toContain('stack-link-stop');
    await vi.advanceTimersByTimeAsync(1);
    expect(child.types()).toContain('stack-link-stop');
    expect(h.log).toHaveBeenCalledWith('stack-link', 'idle stop', {});
    expect(child.killed).toBe(false);
  });

  it('kills a child that has not exited five seconds after the stop', async () => {
    const { client, children, deps } = await load();
    const p = client.openStackLink(A, deps as never);
    await flush();
    children[0].reply({ type: 'stack-link-opened', id: (children[0].sent[0].msg as { id: number }).id, ms: 1 });
    (await p).destroy();
    await flush();
    await vi.advanceTimersByTimeAsync(client.LINK_IDLE_EXIT_MS);
    expect(children[0].killed).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children[0].killed).toBe(true);
  });

  it('forks a fresh child for an open that arrives while a stop waits for a kill', async () => {
    const { client, children, deps } = await load();
    const p = client.openStackLink(A, deps as never);
    await flush();
    children[0].exitDelayMs = 50;
    children[0].reply({ type: 'stack-link-opened', id: (children[0].sent[0].msg as { id: number }).id, ms: 1 });
    (await p).destroy();
    await flush();
    await vi.advanceTimersByTimeAsync(client.LINK_IDLE_EXIT_MS);
    const next = client.openStackLink(A, deps as never);
    await flush();
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children[0].killed).toBe(true);
    expect(children).toHaveLength(2);
    children[1].reply({ type: 'stack-link-opened', id: (children[1].sent[0].msg as { id: number }).id, ms: 1 });
    (await next).destroy();
    await vi.advanceTimersByTimeAsync(100);
    expect(children).toHaveLength(2);
  });

  it('refuses opens after stopStackLink without forking', async () => {
    const { client, children, deps } = await load();
    await client.stopStackLink();
    await expect(client.openStackLink(A, deps as never)).rejects.toMatchObject({ reason: 'listener_unreachable', code: 'SHUTDOWN' });
    expect(children).toHaveLength(0);
  });

  it('cleans up and rejects when posting the open throws', async () => {
    const { client, children, deps } = await load();
    const p = client.openStackLink(A, deps as never);
    await flush();
    children[0].reply({ type: 'stack-link-opened', id: (children[0].sent[0].msg as { id: number }).id, ms: 1 });
    (await p).destroy();
    await flush();
    children[0].throwOnOpen = true;
    await expect(client.openStackLink(A, deps as never)).rejects.toMatchObject({ code: 'LINK_PROCESS_EXITED' });
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // only the idle timer
  });

  it('passes a StackLinkKeyError through without forking', async () => {
    const { client, keys, children, deps, keyFn } = await load();
    const error = new keys.StackLinkKeyError('no keychain');
    keyFn.mockRejectedValueOnce(error);
    await expect(client.openStackLink(A, deps as never)).rejects.toBe(error);
    expect(children).toHaveLength(0);
  });
});
