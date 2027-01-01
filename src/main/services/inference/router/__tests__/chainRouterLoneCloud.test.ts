import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InferenceChainEntryState } from '../../../../../shared/types/inferenceChain';
import { ROUTER_SERVED_HEADER, startChainRouter, type ChainRouter, type RouterChain } from '../chainRouter';
import { ROUTER_ERROR_TYPE, ROUTER_SESSION_HEADER } from '../routerWire';

/**
 * A chain with one usable cloud model: Hermes must see what the provider sent, as it does when
 * llm-proxy points straight at the provider.
 */

const TOKEN = 'router-token-for-tests';
const KEY = 'openrouter:vendor/model';

const servers: http.Server[] = [];
let router: ChainRouter | null = null;
afterEach(async () => {
  await router?.close();
  router = null;
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    })
  );
});

interface Seen {
  headers: http.IncomingHttpHeaders;
  text: string;
}

async function provider(answer: (res: http.ServerResponse) => void): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ headers: req.headers, text: Buffer.concat(chunks).toString('utf8') });
      answer(res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`, seen };
}

function cloudState(key = KEY, extra: Partial<InferenceChainEntryState> = {}): InferenceChainEntryState {
  return { entry: { slot: 'openrouter' }, key, stale: null, private: false, ...extra };
}

async function start(baseUrl: string, extra: Partial<RouterChain> = {}): Promise<void> {
  const chain: RouterChain = {
    entries: [cloudState()],
    upstreams: { [KEY]: { baseUrl, apiKey: 'sk-real', modelId: 'vendor/model' } },
    modelId: 'vendor/model',
    ...extra,
  };
  router = await startChainRouter({ token: TOKEN, getChain: () => chain });
}

function post(body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${router!.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...headers },
    body,
  });
}

const request = (content = 'hi', model = 'vendor/model') =>
  JSON.stringify({ model, messages: [{ role: 'user', content }] });

describe('the router’s log line', () => {
  const line = 'inference router request';

  it('names the chat, the number of tools and the entries tried, and nothing the chat said', async () => {
    const cloud = await provider((res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'));
    const log = vi.fn();
    const chain: RouterChain = {
      entries: [cloudState()],
      upstreams: { [KEY]: { baseUrl: cloud.baseUrl, apiKey: 'sk-real', modelId: 'vendor/model' } },
      modelId: 'vendor/model',
    };
    router = await startChainRouter({ token: TOKEN, getChain: () => chain, log });
    const turn = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'words' }], tools: [{ type: 'function' }] });
    await (await post(turn, { [ROUTER_SESSION_HEADER]: 'chat-1' })).text();
    await (await post(request('words'), { [ROUTER_SESSION_HEADER]: 'chat-1' })).text();
    const tried = [{ key: KEY, outcome: 'served' }];
    expect(log.mock.calls).toEqual([
      [line, { session: 'chat-1', tools: 1, tried, ok: true }],
      [line, { session: 'chat-1', tools: null, tried, ok: true }],
    ]);
  });

  it('is written for a request no chain can serve', async () => {
    const log = vi.fn();
    router = await startChainRouter({ token: TOKEN, getChain: () => null, log });
    expect((await post(request(), { [ROUTER_SESSION_HEADER]: 'chat-1' })).status).toBe(503);
    expect(log.mock.calls).toEqual([[line, { session: 'chat-1', tools: null, tried: [], ok: false }]]);
  });
});

describe('a cloud model alone in its chain', () => {
  it.each([
    [429, '{"error":{"message":"slow down","code":429}}'],
    [500, '{"error":{"message":"upstream broke"}}'],
    [400, '{"error":{"message":"maximum context length is 8192 tokens","code":"context_length_exceeded"}}'],
  ])('passes on the provider’s own HTTP %s with its body and headers', async (status, text) => {
    const cloud = await provider((res) =>
      res
        .writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Retry-After': '17',
          'X-RateLimit-Reset': '1767100000',
          'Set-Cookie': 'a=b',
        })
        .end(text)
    );
    await start(cloud.baseUrl);
    const response = await post(request());
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(text);
    expect(response.headers.get('retry-after')).toBe('17');
    expect(response.headers.get('x-ratelimit-reset')).toBe('1767100000');
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(cloud.seen).toHaveLength(1);
  });

  it('streams a reply through with its headers and names the entry', async () => {
    const cloud = await provider((res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-RateLimit-Remaining': '4' });
      res.write('data: one\n\n');
      res.end('data: [DONE]\n\n');
    });
    await start(cloud.baseUrl);
    const response = await post(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('x-ratelimit-remaining')).toBe('4');
    expect(response.headers.get(ROUTER_SERVED_HEADER)).toBe(KEY);
    expect(await response.text()).toBe('data: one\n\ndata: [DONE]\n\n');
  });

  it('answers 502, as llm-proxy does, when the provider can’t be reached', async () => {
    await start('http://127.0.0.1:1/v1');
    const response = await post(request());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { type: ROUTER_ERROR_TYPE } });
  });

  it('sends the client’s headers and bytes, with the provider’s key and not the chat’s id', async () => {
    const cloud = await provider((res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'));
    await start(cloud.baseUrl);
    // Spacing and a number JSON.parse would round.
    const text = '{ "model":"vendor/model",  "seed": 12345678901234567890, "messages":[{"role":"user","content":"é"}] }';
    await post(text, { [ROUTER_SESSION_HEADER]: 'chat-1', 'User-Agent': 'OpenAI/Python 2', 'X-Title': 'Agent' });
    const { headers, text: sent } = cloud.seen[0];
    expect(sent).toBe(text);
    expect(headers).toMatchObject({
      authorization: 'Bearer sk-real',
      'user-agent': 'OpenAI/Python 2',
      'x-title': 'Agent',
      'content-type': 'application/json',
    });
    expect(headers[ROUTER_SESSION_HEADER]).toBeUndefined();
  });

  it('names its own model when the request names another', async () => {
    const cloud = await provider((res) => res.writeHead(200).end('{}'));
    await start(cloud.baseUrl);
    await post(request('hi', 'other/model'));
    expect(JSON.parse(cloud.seen[0].text)).toMatchObject({ model: 'vendor/model' });
  });

  it('stays alone beside a stale entry, and leaves the size of a request to the provider', async () => {
    const cloud = await provider((res) => res.writeHead(429, { 'Retry-After': '5' }).end('{"error":"busy"}'));
    await start(cloud.baseUrl, {
      entries: [cloudState(KEY, { contextLength: 100 }), cloudState('gone', { stale: 'slot-not-configured' })],
    });
    const response = await post(request('x'.repeat(4_000)));
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it('takes a request between 32 and 64 MiB', async () => {
    const cloud = await provider((res) => res.writeHead(200).end('{}'));
    await start(cloud.baseUrl);
    expect((await post(request('x'.repeat(40 * 1024 * 1024)))).status).toBe(200);
  });

  it('is not alone with a second usable model: it falls back, and ends in 503', async () => {
    const cloud = await provider((res) => res.writeHead(429, { 'Retry-After': '5' }).end('{}'));
    const upstream = { baseUrl: cloud.baseUrl, modelId: 'vendor/model' };
    await start(cloud.baseUrl, {
      entries: [cloudState(), cloudState('second')],
      upstreams: { [KEY]: upstream, second: upstream },
    });
    const response = await post(request());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(cloud.seen).toHaveLength(2);
  });
});
