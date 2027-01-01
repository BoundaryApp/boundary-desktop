import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InferenceChainEntryState } from '../../../../../shared/types/inferenceChain';
import {
  ROUTER_SERVED_HEADER,
  startChainRouter,
  type ChainRouter,
  type ChainRouterOptions,
  type PoolFetch,
  type RouterChain,
  type RouterUpstream,
} from '../chainRouter';
import { localFetch } from '../localFetch';
import { createModelGate, type ModelGate } from '../modelGate';
import { ROUTER_ERROR_TYPE, ROUTER_SESSION_HEADER } from '../routerWire';

const TOKEN = 'router-token-for-tests';
const SSE = { 'Content-Type': 'text/event-stream' };

/** One request as the model server sees it. */
interface Arrival {
  name: string;
  res: http.ServerResponse;
  closed: boolean;
}

/** A model server that leaves every request to the test, and counts how many it has at once. */
interface ModelServer {
  origin: string;
  arrivals: Arrival[];
  most: number;
  open: () => number;
  /** The nth request, once it arrives. */
  arrival: (index: number) => Promise<Arrival>;
}

let gate: ModelGate;
let router: ChainRouter;
let events: Array<[string, Record<string, unknown>]>;
let waits: Array<{ sessionKey: string | null; waiting: boolean }>;
let over = false;
const servers: http.Server[] = [];

beforeEach(() => {
  // Sockets run on Node's own timers, so only the router's and the gate's are faked.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  gate = createModelGate();
  events = [];
  waits = [];
  over = false;
});

afterEach(async () => {
  over = true;
  vi.useRealTimers();
  await router?.close();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    })
  );
});

/** Lets sockets work until `done`; the test's own timeout ends a wait that never does. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) {
    if (over) throw new Error('the test is over');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function modelServer(): Promise<ModelServer> {
  const arrivals: Arrival[] = [];
  const open = (): number => arrivals.filter((arrival) => !arrival.closed).length;
  const server = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (text += chunk));
    req.on('end', () => {
      const body = JSON.parse(text) as { messages: Array<{ content: string }> };
      const arrival: Arrival = { name: body.messages[0].content, res, closed: false };
      res.on('close', () => (arrival.closed = true));
      arrivals.push(arrival);
      model.most = Math.max(model.most, open());
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const model: ModelServer = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    arrivals,
    most: 0,
    open,
    arrival: async (index) => {
      await until(() => arrivals.length > index);
      return arrivals[index];
    },
  };
  return model;
}

function local(model: ModelServer, requests: () => Promise<number> = async () => 1): RouterUpstream {
  return { baseUrl: `${model.origin}/v1`, modelId: 'qwen', limit: { server: model.origin, requests } };
}

function chainOf(upstreams: Record<string, RouterUpstream>): RouterChain {
  const entries = Object.keys(upstreams).map(
    (key): InferenceChainEntryState => ({ entry: { slot: 'local' }, key, stale: null, private: true })
  );
  return { entries, upstreams, modelId: 'boundary-model' };
}

async function start(upstreams: Record<string, RouterUpstream>, options: Partial<ChainRouterOptions> = {}): Promise<void> {
  const chain = chainOf(upstreams);
  router = await startChainRouter({
    token: TOKEN,
    getChain: () => chain,
    gate,
    onGateWait: (event) => waits.push(event),
    diag: (event, data) => events.push([event, data]),
    ...options,
  });
}

/** Sends a request whose message names it. Node's own `fetch` would time out under fake timers. */
function send(name: string, { stream = false, session = name }: { stream?: boolean; session?: string | null } = {}) {
  const client = new AbortController();
  const sent = {
    response: null as Response | null,
    failed: false,
    /** What the reply has held so far. */
    text: '',
    /** The reply ended, whole or broken off. */
    ended: false,
    broken: false,
    leave: () => client.abort(),
    done: Promise.resolve(),
  };
  sent.done = (async () => {
    try {
      sent.response = await localFetch(`http://127.0.0.1:${router.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          ...(session ? { [ROUTER_SESSION_HEADER]: session } : {}),
        },
        body: JSON.stringify({ model: 'any', stream, messages: [{ role: 'user', content: name }] }),
        signal: client.signal,
      });
    } catch {
      sent.failed = true;
      return;
    }
    try {
      const decoder = new TextDecoder();
      for await (const chunk of sent.response.body as unknown as AsyncIterable<Uint8Array>) {
        sent.text += decoder.decode(chunk, { stream: true });
      }
    } catch {
      sent.broken = true;
    }
    sent.ended = true;
  })();
  return sent;
}

const waitingAt = (model: ModelServer, count: number) => until(() => gate.waiting(model.origin) === count);
const idle = (model: ModelServer) => until(() => gate.inFlight(model.origin) === 0);

/** The JSON of each `data:` event in a reply. */
function dataEvents(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n\n')
    .filter((event) => event.startsWith('data: {'))
    .map((event) => JSON.parse(event.slice('data: '.length)) as Record<string, unknown>);
}

/** Fills the server's one slot, then puts a streaming request in line until it has had its 200. */
async function heldPastKeepAlive(model: ModelServer) {
  const first = send('first');
  const running = await model.arrival(0);
  const held = send('held', { stream: true });
  await waitingAt(model, 1);
  await vi.advanceTimersByTimeAsync(20_000);
  await until(() => held.text !== '');
  running.res.end('{}');
  await first.done;
  return held;
}

describe('chain router with a model gate', () => {
  it('never has more requests at the server than its limit', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const sent = ['a', 'b', 'c'].map((name) => send(name));
    await waitingAt(model, 2);
    for (let i = 0; i < 3; i += 1) (await model.arrival(i)).res.end('{}');
    await Promise.all(sent.map((request) => request.done));
    expect(sent.map((request) => request.response?.status)).toEqual([200, 200, 200]);
    expect(model.most).toBe(1);
    await idle(model);
  });

  it('runs as many at once as the server’s limit, asked for at each attempt', async () => {
    const model = await modelServer();
    let limit = 1;
    await start({ local: local(model, async () => limit) });
    send('a');
    await model.arrival(0);
    limit = 2;
    send('b');
    await model.arrival(1);
    expect(model.open()).toBe(2);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('unknown'))],
    [
      'throws',
      () => {
        throw new Error('unknown');
      },
    ],
  ])('takes a limit of 1 when the lookup %s', async (_how, requests) => {
    const model = await modelServer();
    await start({ local: local(model, requests) });
    send('a');
    await model.arrival(0);
    send('b');
    await waitingAt(model, 1);
    expect(gate.inFlight(model.origin)).toBe(1);
  });

  it('orders the line by when each request reached the router', async () => {
    const model = await modelServer();
    const lookups: Array<(limit: number) => void> = [];
    let direct = true;
    await start({
      local: local(model, () => (direct ? Promise.resolve(1) : new Promise((resolve) => lookups.push(resolve)))),
    });
    send('running');
    const running = await model.arrival(0);
    direct = false;
    send('older');
    await until(() => lookups.length === 1);
    await vi.advanceTimersByTimeAsync(5);
    send('newer');
    await until(() => lookups.length === 2);
    lookups[1](1);
    await waitingAt(model, 1);
    lookups[0](1);
    await waitingAt(model, 2);
    running.res.end('{}');
    expect((await model.arrival(1)).name).toBe('older');
  });

  it('starts the header timer once the slot is granted', async () => {
    const model = await modelServer();
    const backup = await modelServer();
    await start({ local: local(model), backup: local(backup) }, { headerTimeoutMs: 10_000 });
    const first = send('first');
    const running = await model.arrival(0);
    running.res.write('{');
    await until(() => first.response !== null);
    const second = send('second');
    await waitingAt(model, 1);
    await vi.advanceTimersByTimeAsync(15_000);
    running.res.end('}');
    const arrived = await model.arrival(1);
    await vi.advanceTimersByTimeAsync(9_000);
    arrived.res.end('{}');
    await second.done;
    expect(second.response?.headers.get(ROUTER_SERVED_HEADER)).toBe('local');
    expect(backup.arrivals).toEqual([]);
  });

  it('frees the slot when the server sends no headers in time', async () => {
    const model = await modelServer();
    const backup = await modelServer();
    await start({ local: local(model), backup: local(backup) }, { headerTimeoutMs: 10_000 });
    const sent = send('a');
    const slow = await model.arrival(0);
    await vi.advanceTimersByTimeAsync(10_000);
    (await backup.arrival(0)).res.end('{}');
    await sent.done;
    expect(sent.response?.headers.get(ROUTER_SERVED_HEADER)).toBe('backup');
    await idle(model);
    await until(() => slow.closed);
  });

  it('never sends the request of a client that left while it waited', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    send('first');
    const running = await model.arrival(0);
    const gone = send('gone');
    await waitingAt(model, 1);
    gone.leave();
    await waitingAt(model, 0);
    const last = send('last');
    await waitingAt(model, 1);
    running.res.end('{}');
    (await model.arrival(1)).res.end('{}');
    await last.done;
    expect(model.arrivals.map((arrival) => arrival.name)).toEqual(['first', 'last']);
    await idle(model);
  });

  it('frees the slot when the client leaves before the headers or mid-reply', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const early = send('early');
    const first = await model.arrival(0);
    early.leave();
    await until(() => first.closed);
    await idle(model);

    const late = send('late', { stream: true });
    const second = await model.arrival(1);
    second.res.writeHead(200, SSE).write('data: {}\n\n');
    await until(() => late.text !== '');
    late.leave();
    await until(() => second.closed);
    await idle(model);
  });

  it('frees the slot when the server drops the reply', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const sent = send('a', { stream: true });
    const arrived = await model.arrival(0);
    arrived.res.writeHead(200, SSE).write('data: {}\n\n');
    await until(() => sent.text !== '');
    arrived.res.destroy();
    await sent.done;
    expect(sent.broken).toBe(true);
    await idle(model);
    expect(events.at(-1)).toEqual(['router.reply', expect.objectContaining({ how: 'upstream-error' })]);
  });

  it('frees the slot when the server can’t be reached', async () => {
    const model = await modelServer();
    await start({ local: { ...local(model), baseUrl: 'http://127.0.0.1:1/v1' } });
    const sent = send('a');
    await sent.done;
    expect(sent.response?.status).toBe(503);
    await idle(model);
  });

  it('frees the slot when a reply has no body', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const sent = send('a');
    (await model.arrival(0)).res.writeHead(204).end();
    await sent.done;
    expect(sent.response?.status).toBe(204);
    await idle(model);
  });

  const fail = (): never => {
    throw new Error('listener failed');
  };
  it.each<[string, Partial<ChainRouterOptions>]>([
    ['onServed', { onServed: fail }],
    ['log', { log: fail }],
    ['diag', { diag: fail }],
  ])('frees the slot and ends the server’s reply when %s throws', async (_name, options) => {
    const model = await modelServer();
    await start({ local: local(model) }, options);
    const sent = send('a', { stream: true });
    const arrived = await model.arrival(0);
    arrived.res.writeHead(200, SSE).write('data: {}\n\n');
    await sent.done;
    expect(sent.response?.status).toBe(500);
    await idle(model);
    await until(() => arrived.closed);
  });

  it('ends the client’s reply when the server breaks off and the reply’s diag event throws', async () => {
    const model = await modelServer();
    await start({ local: local(model) }, { diag: (event) => (event === 'router.reply' ? fail() : undefined) });
    const sent = send('a', { stream: true });
    const arrived = await model.arrival(0);
    arrived.res.writeHead(200, SSE).write('data: {}\n\n');
    await until(() => sent.text !== '');
    arrived.res.destroy();
    await sent.done;
    expect(sent.broken).toBe(true);
    await idle(model);
  });

  it('empties the gate when the router closes with one request running and one waiting', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const running = send('running');
    await model.arrival(0);
    const waiting = send('waiting');
    await until(() => gate.waiting(model.origin) === 1);
    await router.close();
    await Promise.all([running.done, waiting.done]);
    await until(() => gate.inFlight(model.origin) === 0 && gate.waiting(model.origin) === 0);
    expect(model.arrivals).toHaveLength(1);
  });

  // Some local servers report a prompt that is too long as a 500, and Hermes reads the words.
  it.each([429, 500])('passes on a lone local model’s own HTTP %s, which has nowhere to fall back to', async (status) => {
    const model = await modelServer();
    await start({ local: local(model) });
    const sent = send('a');
    (await model.arrival(0)).res.writeHead(status).end('{"error":{"message":"exceeds the context"}}');
    await sent.done;
    expect(sent.response?.status).toBe(status);
    expect(sent.text).toBe('{"error":{"message":"exceeds the context"}}');
    await idle(model);
  });

  it('puts a lone local model’s own 500 in the stream once the 200 is out', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const first = send('first', { stream: true });
    const running = await model.arrival(0);
    const sent = send('a', { stream: true });
    await until(() => gate.waiting(model.origin) === 1);
    await vi.advanceTimersByTimeAsync(20_000);
    running.res.writeHead(200, SSE).end();
    await first.done;
    (await model.arrival(1)).res.writeHead(500).end('{"error":{"message":"exceeds the context","type":"server_error"}}');
    await sent.done;
    expect(sent.response?.status).toBe(200);
    expect(sent.text).toContain('"message":"exceeds the context"');
    expect(sent.text).toContain('"code":500');
    await idle(model);
  });

  it('keeps the slot of a refusal it passes on until its body has ended', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const refused = send('refused');
    const arrived = await model.arrival(0);
    arrived.res.writeHead(400).write('{"error":');
    await until(() => refused.text !== '');
    expect(gate.inFlight(model.origin)).toBe(1);
    arrived.res.end('"bad"}');
    await refused.done;
    expect(refused.response?.status).toBe(400);
    expect(refused.text).toBe('{"error":"bad"}');
    await idle(model);
  });

  it('ends a refusal it doesn’t pass on, and frees its slot', async () => {
    const model = await modelServer();
    await start({ big: local(model), small: local(model) });
    const sent = send('a');
    (await model.arrival(0)).res.writeHead(500).end();
    const arrived = await model.arrival(1);
    arrived.res.writeHead(500).write('unfinished');
    await sent.done;
    expect(sent.response?.status).toBe(503);
    await idle(model);
    await until(() => arrived.closed);
  });

  it('frees one entry’s slot before the next entry on the same server asks', async () => {
    const model = await modelServer();
    await start({ big: local(model), small: local(model) });
    const sent = send('a');
    (await model.arrival(0)).res.writeHead(503).end('loading');
    (await model.arrival(1)).res.end('{}');
    await sent.done;
    expect(sent.response?.headers.get(ROUTER_SERVED_HEADER)).toBe('small');
    await idle(model);
  });

  it('leaves entries without a limit outside the gate, on the usual fetch', async () => {
    const acquire = vi.spyOn(gate, 'acquire');
    const localFetchImpl = vi.fn(localFetch);
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const cloud = { baseUrl: 'http://cloud.test/v1', modelId: 'big' };
    await start({ cloud, second: cloud }, { fetchImpl, localFetchImpl });
    const sent = send('a');
    await sent.done;
    expect(sent.response?.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(localFetchImpl).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
  });

  it('says once that a request waits and once that it stopped, and records the time', async () => {
    const model = await modelServer();
    await start({ local: local(model) });
    const first = send('first');
    const running = await model.arrival(0);
    const second = send('second');
    await waitingAt(model, 1);
    expect(waits).toEqual([{ sessionKey: 'second', waiting: true }]);
    await vi.advanceTimersByTimeAsync(7_000);
    running.res.end('{}');
    (await model.arrival(1)).res.end('{}');
    await Promise.all([first.done, second.done]);
    expect(waits).toEqual([
      { sessionKey: 'second', waiting: true },
      { sessionKey: 'second', waiting: false },
    ]);
    const requests = events.filter(([event]) => event === 'router.request').map(([, data]) => data.gateWaitMs);
    expect(requests).toEqual([0, 7_000]);
  });

  it('says a waiting request stopped when its client leaves, and survives a failing listener', async () => {
    const model = await modelServer();
    const seen: boolean[] = [];
    await start(
      { local: local(model) },
      {
        onGateWait: ({ waiting }) => {
          seen.push(waiting);
          throw new Error('listener failed');
        },
      }
    );
    const first = send('first');
    const running = await model.arrival(0);
    const gone = send('gone');
    await waitingAt(model, 1);
    gone.leave();
    await until(() => seen.length === 2);
    const next = send('next');
    await waitingAt(model, 1);
    running.res.end('{}');
    (await model.arrival(1)).res.end('{}');
    await Promise.all([first.done, next.done]);
    expect(next.response?.status).toBe(200);
    expect(seen).toEqual([true, false, true, false]);
  });

  describe('the idle cut', () => {
    it('cuts a reply that has been silent for 600 s and frees its slot', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      const sent = send('a', { stream: true });
      const arrived = await model.arrival(0);
      await vi.advanceTimersByTimeAsync(599_000);
      arrived.res.writeHead(200, SSE).write('data: 1\n\n');
      await until(() => sent.text === 'data: 1\n\n');
      // The chunk started the time again.
      await vi.advanceTimersByTimeAsync(599_000);
      arrived.res.write('data: 2\n\n');
      await until(() => sent.text === 'data: 1\n\ndata: 2\n\n');
      await vi.advanceTimersByTimeAsync(600_000);
      await sent.done;
      expect(sent.broken).toBe(true);
      await idle(model);
      await until(() => arrived.closed);
      expect(events.at(-1)).toEqual(['router.reply', expect.objectContaining({ how: 'idle-cut' })]);
    });

    it('cuts a request that got no headers for 600 s', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      const sent = send('a');
      const arrived = await model.arrival(0);
      await vi.advanceTimersByTimeAsync(600_000);
      await sent.done;
      expect(sent.response?.status).toBe(503);
      expect(sent.text).toContain('local: no answer in time');
      await idle(model);
      await until(() => arrived.closed);
      expect(events.at(-1)).toEqual([
        'router.request',
        expect.objectContaining({ attempts: [expect.objectContaining({ outcome: 'unreachable', how: 'idle-cut' })] }),
      ]);
    });

    it('cuts a reply whose client stopped reading, even after the server finished it', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      const client = http.request(`http://127.0.0.1:${router.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      client.on('error', () => undefined);
      // Never read: a response with a listener and no reader stays paused.
      const replied = new Promise<http.IncomingMessage>((resolve) => client.once('response', resolve));
      client.end(JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'a' }] }));
      const arrived = await model.arrival(0);
      // Enough to fill every buffer on the way.
      arrived.res.writeHead(200, SSE).end(Buffer.alloc(32 * 1024 * 1024, 'a'));
      const reply = await replied;
      reply.on('error', () => undefined);
      expect(gate.inFlight(model.origin)).toBe(1);
      // Bytes still filling the buffers can start the time again, so it may take more than one stretch.
      while (gate.inFlight(model.origin) > 0 && !over) {
        await vi.advanceTimersByTimeAsync(600_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(events.at(-1)).toEqual(['router.reply', expect.objectContaining({ how: 'idle-cut' })]);
      client.destroy();
    });

    it('doesn’t count the wait at the gate', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      const first = send('first', { stream: true });
      const running = await model.arrival(0);
      running.res.writeHead(200, SSE).write('data: 1\n\n');
      await until(() => first.text !== '');
      const second = send('second');
      await waitingAt(model, 1);
      await vi.advanceTimersByTimeAsync(500_000);
      running.res.end();
      const arrived = await model.arrival(1);
      await vi.advanceTimersByTimeAsync(500_000);
      arrived.res.end('{}');
      await second.done;
      expect(second.response?.status).toBe(200);
    });
  });

  describe('keep-alive', () => {
    const emptyChunk: Record<string, unknown> = {
      id: expect.any(String),
      object: 'chat.completion.chunk',
      created: expect.any(Number),
      model: 'boundary-model',
      choices: [{ index: 0, delta: {}, finish_reason: null }],
    };

    it('answers a streaming request that waits 45 s with two empty chunks, then the reply', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      send('first');
      const running = await model.arrival(0);
      const held = send('held', { stream: true });
      await waitingAt(model, 1);
      await vi.advanceTimersByTimeAsync(45_000);
      await until(() => dataEvents(held.text).length === 2);
      expect(held.response?.status).toBe(200);
      expect(held.response?.headers.get('content-type')).toBe('text/event-stream');
      running.res.end('{}');
      const arrived = await model.arrival(1);
      // At the server now, so its silence shows.
      await vi.advanceTimersByTimeAsync(100_000);
      arrived.res.writeHead(200, SSE).end('data: {"reply":1}\n\ndata: [DONE]\n\n');
      await held.done;
      expect(dataEvents(held.text)).toEqual([emptyChunk, emptyChunk, { reply: 1 }]);
      expect(held.text.endsWith('data: {"reply":1}\n\ndata: [DONE]\n\n')).toBe(true);
      expect(held.broken).toBe(false);
      await idle(model);
    });

    it('passes the server’s own status through after a wait under 20 s', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      send('first');
      const running = await model.arrival(0);
      const held = send('held', { stream: true });
      await waitingAt(model, 1);
      await vi.advanceTimersByTimeAsync(19_999);
      running.res.end('{}');
      (await model.arrival(1)).res.writeHead(400).end('{"error":"bad"}');
      await held.done;
      expect(held.response?.status).toBe(400);
      expect(held.text).toBe('{"error":"bad"}');
    });

    it('sends a request that doesn’t stream nothing early', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      send('first');
      const running = await model.arrival(0);
      const held = send('held');
      await waitingAt(model, 1);
      await vi.advanceTimersByTimeAsync(100_000);
      running.res.end('{}');
      (await model.arrival(1)).res.writeHead(400).end('{"error":"bad"}');
      await held.done;
      expect(held.response?.status).toBe(400);
      expect(held.text).toBe('{"error":"bad"}');
    });

    it.each<[string, number, string, Record<string, unknown>]>([
      [
        'its own message and code',
        400,
        '{"error":{"message":"too long","type":"invalid_request_error","code":"context_length_exceeded"}}',
        { message: 'too long', type: 'invalid_request_error', code: 'context_length_exceeded' },
      ],
      ['a bare message and the status', 400, '{"error":"bad"}', { message: 'bad', type: ROUTER_ERROR_TYPE, code: 400 }],
      ['a top-level message', 422, '{"message":"bad","code":7}', { message: 'bad', type: ROUTER_ERROR_TYPE, code: 7 }],
      ['the status when it isn’t JSON', 401, 'no', { message: expect.stringContaining('HTTP 401'), type: ROUTER_ERROR_TYPE, code: 401 }],
      [
        'the status when it is too long to read',
        400,
        JSON.stringify({ error: { message: 'x'.repeat(70_000) } }),
        { message: expect.stringContaining('HTTP 400'), type: ROUTER_ERROR_TYPE, code: 400 },
      ],
    ])('puts a refusal after the 200 in the stream with %s', async (_name, status, reply, error) => {
      const model = await modelServer();
      await start({ local: local(model) });
      const held = await heldPastKeepAlive(model);
      (await model.arrival(1)).res.writeHead(status).end(reply);
      await held.done;
      expect(held.broken).toBe(false);
      expect(dataEvents(held.text)).toEqual([emptyChunk, { error }]);
      await idle(model);
    });

    it('puts an exhausted chain in the stream as a 503', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      const held = await heldPastKeepAlive(model);
      (await model.arrival(1)).res.destroy();
      await held.done;
      expect(dataEvents(held.text)).toEqual([
        emptyChunk,
        { error: { message: expect.stringContaining('local: unreachable'), type: ROUTER_ERROR_TYPE, code: 503 } },
      ]);
      await idle(model);
    });

    it('puts a reply that isn’t an event stream in the stream as a 502, and doesn’t count it as served', async () => {
      const model = await modelServer();
      const served = vi.fn();
      await start({ local: local(model) }, { onServed: served });
      const held = await heldPastKeepAlive(model);
      const arrived = await model.arrival(1);
      arrived.res.writeHead(200, { 'Content-Type': 'application/json' }).write('{');
      await held.done;
      expect(dataEvents(held.text)).toEqual([
        emptyChunk,
        { error: { message: expect.any(String), type: ROUTER_ERROR_TYPE, code: 502 } },
      ]);
      expect(served).toHaveBeenCalledOnce();
      await idle(model);
      await until(() => arrived.closed);
    });

    it('puts a failure of the router’s own in the stream as a 500', async () => {
      const model = await modelServer();
      let calls = 0;
      await start(
        { local: local(model) },
        {
          onServed: () => {
            calls += 1;
            if (calls === 2) throw new Error('listener failed');
          },
        }
      );
      const held = await heldPastKeepAlive(model);
      const arrived = await model.arrival(1);
      arrived.res.writeHead(200, SSE).write('data: {}\n\n');
      await held.done;
      expect(dataEvents(held.text)).toEqual([
        emptyChunk,
        { error: { message: expect.any(String), type: ROUTER_ERROR_TYPE, code: 500 } },
      ]);
      await idle(model);
      await until(() => arrived.closed);
    });

    it('keeps the code of a pool’s context overflow', async () => {
      const model = await modelServer();
      const poolFetch: PoolFetch = async () => ({ ok: false, outcome: { kind: 'status', status: 400, contextOverflow: true } });
      const pool = { modelId: 'llama', privateProject: false };
      await start({ local: local(model), pool: { baseUrl: '', modelId: 'llama', pool } }, { poolFetch });
      const held = await heldPastKeepAlive(model);
      (await model.arrival(1)).res.writeHead(503).end();
      await held.done;
      expect(dataEvents(held.text)).toEqual([
        emptyChunk,
        { error: expect.objectContaining({ type: 'invalid_request_error', code: 'context_length_exceeded' }) },
      ]);
    });

    it('starts again at a second gated entry, with one set of headers', async () => {
      const model = await modelServer();
      const backup = await modelServer();
      // The backup's one slot is taken from outside the router.
      const taken = await gate.acquire({
        server: backup.origin,
        limit: 1,
        sessionKey: null,
        signal: new AbortController().signal,
      });
      await start({ local: local(model), backup: local(backup) });
      const held = await heldPastKeepAlive(model);
      (await model.arrival(1)).res.writeHead(503).end();
      await waitingAt(backup, 1);
      expect(gate.inFlight(model.origin)).toBe(0);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(dataEvents(held.text)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => dataEvents(held.text).length === 2);
      if (taken.kind === 'granted') taken.release();
      (await backup.arrival(0)).res.writeHead(200, SSE).end('data: {"reply":1}\n\n');
      await held.done;
      expect(dataEvents(held.text)).toEqual([emptyChunk, emptyChunk, { reply: 1 }]);
      expect(waits.filter((event) => event.sessionKey === 'held').map((event) => event.waiting)).toEqual([true, false, true, false]);
      expect(events.findLast(([event]) => event === 'router.request')![1].gateWaitMs).toBe(40_000);
      await idle(backup);
    });

    it('stops when the client leaves', async () => {
      const model = await modelServer();
      await start({ local: local(model) });
      send('first');
      await model.arrival(0);
      const held = send('held', { stream: true });
      await waitingAt(model, 1);
      await vi.advanceTimersByTimeAsync(20_000);
      await until(() => held.text !== '');
      held.leave();
      await waitingAt(model, 0);
      await until(() => waits.length === 2);
      await vi.advanceTimersByTimeAsync(0);
      // Only the first request's idle timer is left.
      expect(vi.getTimerCount()).toBe(1);
    });
  });
});
