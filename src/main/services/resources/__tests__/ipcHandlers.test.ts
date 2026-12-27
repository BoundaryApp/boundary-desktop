import { EventEmitter } from 'node:events';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostResourceSnapshot } from '../../../../shared/types/hostResources';
import type { DockerComposeConfig } from '../../dockerService';
import { captureIpcHandlers } from '../../__tests__/captureIpcHandlers';

const docker = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../../containerRuntime/dockerClient', () => ({ dockerClient: vi.fn(async () => docker.client) }));
vi.mock('../HostResourceAttribution', () => ({
  createDefaultResourceProbes: vi.fn(() => ({})),
  sampleHostResources: vi.fn(),
}));

let handler: ReturnType<typeof captureIpcHandlers>['handler'];
let listCalls = 0;
const streams: Array<EventEmitter & { destroy: ReturnType<typeof vi.fn> }> = [];
const client = {
  ping: vi.fn(async () => 'OK'),
  getEvents: vi.fn(async () => {
    const stream = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    streams.push(stream);
    return stream;
  }),
  listContainers: vi.fn(async () => {
    listCalls++;
    await new Promise((resolve) => setTimeout(resolve, 1));
    return [];
  }),
};

function fakeContents(id: number) {
  const sent: unknown[] = [];
  return {
    sent,
    contents: {
      id,
      isDestroyed: () => false,
      send: (_channel: string, snapshot: unknown) => sent.push(snapshot),
      once: vi.fn(),
      off: vi.fn(),
    },
  };
}

/** Runs the fake clock forward, settling every read the handlers started meanwhile. */
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const subscribe = (contents: unknown) => handler('resources:subscribe-compose-inventory')({ sender: contents });
const unsubscribe = (contents: unknown) => handler('resources:unsubscribe-compose-inventory')({ sender: contents });
/** Streams the service opened that nothing has closed. */
const openStreams = () => streams.filter((stream) => stream.destroy.mock.calls.length === 0);

beforeAll(async () => {
  ({ handler } = captureIpcHandlers());
  docker.client = client;
  const { dockerService } = await import('../../dockerService');
  // An already-connected client, so a read does not connect again.
  Object.assign(dockerService as unknown as Record<string, unknown>, { docker: client, isConnected: true });
  const { registerResourceHandlers } = await import('../ipcHandlers');
  registerResourceHandlers();
});

describe('compose inventory subscription', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listCalls = 0;
    streams.length = 0;
    client.getEvents.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pushes once on subscribe, and pushes an update without reading again', async () => {
    const { dockerService } = await import('../../dockerService');
    const { contents, sent } = fakeContents(1);

    await subscribe(contents);
    await wait(300);
    expect(listCalls).toBe(1);
    expect(sent).toEqual([{ engineRunning: true, projects: [] }]);

    const config: DockerComposeConfig = { id: 'demo', name: 'demo', status: 'running', services: [], path: '/tmp/demo' };
    dockerService.emit('compose-configs-updated', [config]);
    await wait(300);
    expect(listCalls).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ engineRunning: true, projects: [{ id: 'demo', path: '/tmp/demo' }] });

    await unsubscribe(contents);
  });

  it('pushes engine-down when the service reports it disconnected', async () => {
    const { dockerService } = await import('../../dockerService');
    const { contents, sent } = fakeContents(2);
    await subscribe(contents);
    await wait(50);

    dockerService.emit('disconnected');
    expect(sent.at(-1)).toEqual({ engineRunning: false, projects: [] });

    await unsubscribe(contents);
  });

  it('stops the event stream and poll on the last unsubscribe, and restarts them for a new subscriber', async () => {
    const first = fakeContents(3);
    const second = fakeContents(4);
    await subscribe(first.contents);
    await subscribe(second.contents);
    await wait(50);
    expect(client.getEvents).toHaveBeenCalledTimes(1);
    expect(openStreams()).toHaveLength(1);

    // One window left: the poll still runs.
    await unsubscribe(first.contents);
    listCalls = 0;
    await wait(30_000);
    expect(listCalls).toBe(1);
    expect(openStreams()).toHaveLength(1);

    await unsubscribe(second.contents);
    expect(openStreams()).toHaveLength(0);
    listCalls = 0;
    await wait(120_000);
    expect(listCalls).toBe(0);
    expect(client.getEvents).toHaveBeenCalledTimes(1);

    await subscribe(first.contents);
    await wait(50);
    expect(client.getEvents).toHaveBeenCalledTimes(2);
    expect(openStreams()).toHaveLength(1);
    listCalls = 0;
    await wait(30_000);
    expect(listCalls).toBe(1);

    await unsubscribe(first.contents);
    expect(openStreams()).toHaveLength(0);
  });
});

describe('resources:get-snapshot', () => {
  it('shares one in-flight sample between overlapping requests', async () => {
    const { sampleHostResources } = await import('../HostResourceAttribution');
    const snapshot = { collectedAt: 'now' } as HostResourceSnapshot;
    let finish: () => void = () => {};
    vi.mocked(sampleHostResources).mockReset();
    vi.mocked(sampleHostResources).mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve(snapshot)))
    );
    const getSnapshot = handler('resources:get-snapshot');

    const first = getSnapshot({});
    const second = getSnapshot({});
    expect(sampleHostResources).toHaveBeenCalledTimes(1);
    finish();
    await expect(first).resolves.toBe(snapshot);
    await expect(second).resolves.toBe(snapshot);

    const third = getSnapshot({});
    expect(sampleHostResources).toHaveBeenCalledTimes(2);
    finish();
    await expect(third).resolves.toBe(snapshot);
  });
});
