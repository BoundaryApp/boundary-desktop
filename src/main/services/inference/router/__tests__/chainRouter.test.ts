import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_NAME } from '../../../../../shared/buildIdentity';
import type { InferenceChainEntryState } from '../../../../../shared/types/inferenceChain';
import { meterUsage } from '../../confidential/usageMeter';
import type { LocalFetch } from '../localFetch';
import { ROUTER_ERROR_TYPE, ROUTER_SESSION_HEADER } from '../routerWire';
import {
  ROUTER_SERVED_HEADER,
  startChainRouter,
  type ChainRouter,
  type PeerFetch,
  type PoolFetch,
  type RouterChain,
  type RouterServed,
} from '../chainRouter';

const TOKEN = 'router-token-for-tests';

function state(key: string, extra: Partial<InferenceChainEntryState> = {}): InferenceChainEntryState {
  return { entry: { slot: 'local' }, key, stale: null, private: true, ...extra };
}

const chain: RouterChain = {
  entries: [state('peer'), state('local'), state('cloud', { private: false })],
  upstreams: {
    peer: { baseUrl: 'http://peer.test/v1', modelId: 'qwen3-32b' },
    local: { baseUrl: 'http://local.test/v1/', modelId: 'qwen3:14b' },
    cloud: { baseUrl: 'http://cloud.test/api/v1', apiKey: 'sk-real', modelId: 'anthropic/claude' },
  },
  modelId: 'qwen3-32b',
  contextLength: 32_768,
};

type Upstream = (body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>;

/** A fake fetch keyed by upstream host; records what each upstream was sent. */
function upstreams(handlers: Record<string, Upstream>) {
  const calls: Array<{ host: string; body: Record<string, unknown>; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ host: url.host, body, init: init ?? {} });
    const handler = handlers[url.host];
    if (!handler) throw new TypeError('fetch failed');
    return handler(body, init ?? {});
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const ok = (text: string) => () => new Response(JSON.stringify({ text }), { status: 200 });

let router: ChainRouter | null = null;
afterEach(async () => {
  vi.useRealTimers();
  await router?.close();
  router = null;
});

async function start(options: Partial<Parameters<typeof startChainRouter>[0]> = {}) {
  // A cloud model alone in its chain is called through localFetch.
  const localFetchImpl = options.fetchImpl as LocalFetch | undefined;
  router = await startChainRouter({ token: TOKEN, getChain: () => chain, localFetchImpl, ...options });
  return router;
}

function post(
  messages: Array<{ role: string; content?: string }>,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(`http://127.0.0.1:${router!.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'qwen3-32b', messages, stream: false }),
  });
}

const userTurn = [{ role: 'user', content: 'hi' }];
const toolStep = [...userTurn, { role: 'assistant' }, { role: 'tool', content: 'result' }];

describe('chain router', () => {
  it('answers 413 to a body over 64 MiB without calling an upstream', async () => {
    const fake = upstreams({});
    await start({ fetchImpl: fake.fetchImpl });
    const response = await fetch(`http://127.0.0.1:${router!.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: Buffer.alloc(65 * 1024 * 1024, 'a'),
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { message: 'Request body is too large.' } });
    expect(fake.calls).toEqual([]);
  });

  it('sends a fallback the header its connection was verified with', async () => {
    const baseten: RouterChain = {
      ...chain,
      entries: [state('baseten', { private: false })],
      upstreams: {
        baseten: {
          baseUrl: 'http://baseten.test/v1',
          apiKey: 'bt-key',
          authScheme: 'api-key',
          extraHeaders: { 'X-Team': 'blue' },
          modelId: 'deepseek',
        },
      },
    };
    const fake = upstreams({ 'baseten.test': ok('from baseten') });
    await start({ fetchImpl: fake.fetchImpl, getChain: () => baseten });
    await post(userTurn);
    expect(fake.calls[0].init.headers).toMatchObject({ authorization: 'Api-Key bt-key', 'x-team': 'blue' });
  });

  it('sends a catalog provider its bearer key and the slot’s model', async () => {
    const huggingFace: RouterChain = {
      ...chain,
      entries: [state('provider:huggingface:hf/model', { entry: { slot: 'provider:huggingface' }, private: false })],
      upstreams: {
        'provider:huggingface:hf/model': {
          baseUrl: 'http://hf.test/v1',
          apiKey: 'hf-key',
          authScheme: 'bearer',
          modelId: 'hf/model',
        },
      },
    };
    const fake = upstreams({ 'hf.test': ok('from hugging face') });
    await start({ fetchImpl: fake.fetchImpl, getChain: () => huggingFace });
    const res = await post(userTurn);
    expect(res.status).toBe(200);
    expect(fake.calls[0].init.headers).toMatchObject({ authorization: 'Bearer hf-key' });
    expect(fake.calls[0].body.model).toBe('hf/model');
  });

  it('refuses requests without the token or with an Origin', async () => {
    await start();
    const url = `http://127.0.0.1:${router!.port}/v1/models`;
    expect((await fetch(url)).status).toBe(401);
    const fromPage = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.test' } });
    expect(fromPage.status).toBe(403);
  });

  it('reports the configured model and the chain context', async () => {
    await start();
    const res = await fetch(`http://127.0.0.1:${router!.port}/v1/models`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(await res.json()).toEqual({
      object: 'list',
      data: [{ id: 'qwen3-32b', object: 'model', owned_by: 'boundary', context_length: 32_768 }],
    });
  });

  it('serves from the first entry and rewrites nothing it does not own', async () => {
    const fake = upstreams({ 'peer.test': ok('from peer') });
    await start({ fetchImpl: fake.fetchImpl });
    const res = await post(userTurn);
    expect(res.status).toBe(200);
    expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('peer');
    expect(await res.json()).toEqual({ text: 'from peer' });
    expect(fake.calls[0].body).toMatchObject({ model: 'qwen3-32b', stream: false, messages: userTurn });
  });

  it('falls back on unreachable, 429 and 5xx, rewriting the model and key per entry', async () => {
    const served: RouterServed[] = [];
    const fake = upstreams({
      'local.test': () => new Response('busy', { status: 429 }),
      'cloud.test': ok('from cloud'),
    });
    await start({ fetchImpl: fake.fetchImpl, onServed: (s) => served.push(s) });
    const before = Date.now();
    const res = await post(userTurn, { [ROUTER_SESSION_HEADER]: 's1' });
    expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('cloud');
    // Stamped when the request arrived, before the fallback answered.
    expect(served[0].requestedAt).toBeGreaterThanOrEqual(before);
    expect(served[0].requestedAt).toBeLessThanOrEqual(served[0].at);
    expect(fake.calls.map((c) => c.host)).toEqual(['peer.test', 'local.test', 'cloud.test']);
    expect(fake.calls[1].init.headers).not.toHaveProperty('Authorization');
    expect(fake.calls[2].body.model).toBe('anthropic/claude');
    expect(fake.calls[2].init.headers).toMatchObject({ Authorization: 'Bearer sk-real' });
    expect(fake.calls[0].init.headers).not.toHaveProperty('Authorization');
    expect(served).toEqual([
      expect.objectContaining({ sessionKey: 's1', entryKey: 'cloud', slot: 'local', modelId: 'anthropic/claude', fellBack: true }),
    ]);
  });

  it('passes a non-fallback refusal through instead of trying further', async () => {
    const fake = upstreams({ 'peer.test': () => new Response('{"error":"bad"}', { status: 400 }) });
    await start({ fetchImpl: fake.fetchImpl });
    const res = await post(userTurn);
    expect(res.status).toBe(400);
    expect(res.headers.get(ROUTER_SERVED_HEADER)).toBeNull();
    expect(fake.calls).toHaveLength(1);
  });

  it('answers 503 naming each attempt when the chain is exhausted', async () => {
    const fake = upstreams({ 'cloud.test': () => new Response('down', { status: 502 }) });
    await start({ fetchImpl: fake.fetchImpl });
    const res = await post(userTurn);
    // The last refusal was a fallback status, so it is reported rather than passed through.
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('peer: unreachable');
    expect(body.error.message).toContain('cloud: HTTP 502');
  });

  it('keeps a session on the entry that served it until a new turn', async () => {
    const handlers: Record<string, Upstream> = { 'local.test': ok('local'), 'cloud.test': ok('cloud') };
    const fake = upstreams(handlers);
    await start({ fetchImpl: fake.fetchImpl });
    const session = { [ROUTER_SESSION_HEADER]: 's1' };

    await post(userTurn, session); // peer unreachable → local serves
    handlers['peer.test'] = ok('peer');
    fake.calls.length = 0;
    const step = await post(toolStep, session);
    expect(step.headers.get(ROUTER_SERVED_HEADER)).toBe('local');
    expect(fake.calls.map((c) => c.host)).toEqual(['local.test']);

    const next = await post([...toolStep, { role: 'user', content: 'again' }], session);
    expect(next.headers.get(ROUTER_SERVED_HEADER)).toBe('peer');
  });

  it('falls back when an entry sends no headers in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let reached!: () => void;
    const peerReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const fake = upstreams({
      'peer.test': (_body, init) =>
        new Promise<Response>((_resolve, reject) => {
          reached();
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      'local.test': ok('local'),
    });
    await start({ fetchImpl: fake.fetchImpl, headerTimeoutMs: 10_000 });
    const pending = post(userTurn);
    await peerReached;
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await pending;
    expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('local');
  });

  describe('with one shared model (ADR 0036)', () => {
    const peer = { circleId: 'c'.repeat(64), providerId: 'b'.repeat(64) };
    const key = `peer:${peer.circleId}:${peer.providerId}:qwen3`;
    const solo: RouterChain = {
      entries: [state(key, { entry: { slot: 'peer', modelId: 'qwen3', peer }, contextLength: 4, private: false })],
      upstreams: { [key]: { baseUrl: '', modelId: 'qwen3', peer, label: "Bo's qwen3" } },
      modelId: 'qwen3',
      contextLength: 4,
    };

    it('waits for the last entry past the header timeout, as it has nowhere to go', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let answer: (response: Response) => void = () => undefined;
      let reached: () => void = () => undefined;
      const peerReached = new Promise<void>((resolve) => (reached = resolve));
      await start({
        getChain: () => solo,
        headerTimeoutMs: 10_000,
        peerFetch: () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
            reached();
          }),
      });
      const pending = post(userTurn);
      await peerReached;
      await vi.advanceTimersByTimeAsync(60_000);
      answer(new Response('{}', { status: 200 }));
      const res = await pending;
      expect(res.status).toBe(200);
      expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe(key);
    });

    it('leaves a size judgement to the server, with no other entry to prefer', async () => {
      const peerFetch = vi.fn(async () => new Response('{}', { status: 200 }));
      await start({ getChain: () => solo, peerFetch });
      expect((await post(userTurn)).status).toBe(200);
      expect(peerFetch).toHaveBeenCalledOnce();
    });

    it('names the shared model, not its keys, when it can’t be reached', async () => {
      await start({ getChain: () => solo, peerFetch: async () => Promise.reject(new Error('gone')) });
      const res = await post(userTurn);
      expect(res.status).toBe(503);
      const { error } = (await res.json()) as { error: { message: string } };
      expect(error.message).toContain("Bo's qwen3: unreachable");
      expect(error.message).not.toContain(peer.circleId);
    });
  });

  it('skips entries without an upstream and answers 503 with no chain', async () => {
    const fake = upstreams({ 'cloud.test': ok('cloud') });
    const partial: RouterChain = { ...chain, upstreams: { cloud: chain.upstreams.cloud } };
    await start({ fetchImpl: fake.fetchImpl, getChain: () => partial });
    expect((await post(userTurn)).headers.get(ROUTER_SERVED_HEADER)).toBe('cloud');
    expect(fake.calls.map((c) => c.host)).toEqual(['cloud.test']);
    await router!.close();

    router = await startChainRouter({ token: TOKEN, getChain: () => null });
    expect((await post(userTurn)).status).toBe(503);
  });

  it('streams the served reply through', async () => {
    const encoder = new TextEncoder();
    const fake = upstreams({
      'peer.test': () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"a":1}\n\n'));
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        ),
    });
    await start({ fetchImpl: fake.fetchImpl });
    const res = await post(userTurn);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(await res.text()).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
  });

  describe('shared-model entries', () => {
    const PEER = { circleId: 'c'.repeat(64), providerId: 'a'.repeat(64) };
    const shared: RouterChain = {
      ...chain,
      entries: [state('shared', { entry: { slot: 'peer', modelId: 'qwen3-8b', peer: PEER }, private: false }), state('local')],
      upstreams: {
        shared: { baseUrl: '', modelId: 'qwen3-8b', peer: PEER },
        local: chain.upstreams.local,
      },
    };

    it('serves through the Circles network with the entry’s model, never by URL', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      const peerFetch = vi.fn<PeerFetch>(async () => new Response('{"text":"shared"}', { status: 200 }));
      const served: RouterServed[] = [];
      await start({ fetchImpl: fake.fetchImpl, peerFetch, getChain: () => shared, onServed: (s) => served.push(s) });
      const res = await post(userTurn);
      expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('shared');
      expect(await res.json()).toEqual({ text: 'shared' });
      expect(peerFetch).toHaveBeenCalledWith(PEER, expect.any(String), expect.any(AbortSignal));
      expect(JSON.parse(peerFetch.mock.calls[0][1] as string)).toMatchObject({ model: 'qwen3-8b', messages: userTurn });
      expect(fake.calls).toEqual([]);
      expect(served[0]).toMatchObject({ slot: 'peer', modelId: 'qwen3-8b', fellBack: false });
    });

    it('falls back when the provider is unreachable or over quota', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      for (const peerFetch of [
        vi.fn(async () => {
          throw new Error('The provider is not connected.');
        }),
        vi.fn(async () => new Response('{"error":"quota"}', { status: 429 })),
      ]) {
        await start({ fetchImpl: fake.fetchImpl, peerFetch, getChain: () => shared });
        expect((await post(userTurn)).headers.get(ROUTER_SERVED_HEADER)).toBe('local');
        await router!.close();
        router = null;
      }
    });

    it('treats a shared entry as unreachable without a way to reach Circles', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      await start({ fetchImpl: fake.fetchImpl, getChain: () => shared });
      expect((await post(userTurn)).headers.get(ROUTER_SERVED_HEADER)).toBe('local');
      expect(fake.calls.map((c) => c.host)).toEqual(['local.test']);
    });
  });

  describe('confidential pool entries', () => {
    const POOL = { modelId: 'llama-3.3-70b', privateProject: false };
    const pooled: RouterChain = {
      ...chain,
      entries: [
        state('confidential:llama-3.3-70b', { entry: { slot: 'confidential', modelId: 'llama-3.3-70b' } }),
        state('local'),
      ],
      upstreams: {
        'confidential:llama-3.3-70b': { baseUrl: '', modelId: 'llama-3.3-70b', pool: POOL },
        local: chain.upstreams.local,
      },
    };
    const served = (providerId = 'tinfoil'): ReturnType<PoolFetch> =>
      Promise.resolve({
        ok: true,
        response: new Response('{"text":"pooled"}', { status: 200 }),
        providerId,
        providerModelId: 'meta/llama-3.3-70b',
        moved: 'new-session',
      });

    it('serves a pool entry through poolFetch', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      const poolFetch = vi.fn<PoolFetch>(() => served());
      const record: RouterServed[] = [];
      await start({ fetchImpl: fake.fetchImpl, poolFetch, getChain: () => pooled, onServed: (s) => record.push(s) });
      const res = await post(userTurn, { [ROUTER_SESSION_HEADER]: 's1' });
      expect(res.status).toBe(200);
      expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('confidential:llama-3.3-70b');
      expect(await res.json()).toEqual({ text: 'pooled' });
      expect(poolFetch).toHaveBeenCalledWith(
        POOL,
        expect.objectContaining({ messages: userTurn }),
        expect.any(AbortSignal),
        expect.objectContaining({ sessionKey: 's1' })
      );
      expect(fake.calls).toEqual([]);
      expect(record).toEqual([
        expect.objectContaining({
          sessionKey: 's1',
          entryKey: 'confidential:llama-3.3-70b',
          modelId: 'llama-3.3-70b',
          fellBack: false,
          pool: { providerId: 'tinfoil', moved: 'new-session' },
        }),
      ]);
    });

    it('falls back past a pool whose providers all fail', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      const poolFetch = vi.fn<PoolFetch>(async () => ({ ok: false, outcome: { kind: 'unreachable' } }));
      const record: RouterServed[] = [];
      await start({ fetchImpl: fake.fetchImpl, poolFetch, getChain: () => pooled, onServed: (s) => record.push(s) });
      const res = await post(userTurn);
      expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('local');
      expect(await res.json()).toEqual({ text: 'local' });
      expect(poolFetch).toHaveBeenCalledOnce();
      expect(record[0]).not.toHaveProperty('pool');
    });

    it('tells Hermes a pool’s context overflow in words and a code it compresses on', async () => {
      const poolFetch = vi.fn<PoolFetch>(async () => ({ ok: false, outcome: { kind: 'status', status: 400, contextOverflow: true } }));
      await start({ poolFetch, getChain: () => pooled });
      const res = await post(userTurn);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: {
          message: 'The confidential provider refused the request: it is longer than the model’s maximum context length.',
          type: 'invalid_request_error',
          code: 'context_length_exceeded',
        },
      });
    });

    it('passes a pool’s request error through as its status', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      const poolFetch = vi.fn<PoolFetch>(async () => ({ ok: false, outcome: { kind: 'status', status: 400 } }));
      await start({ fetchImpl: fake.fetchImpl, poolFetch, getChain: () => pooled });
      const res = await post(userTurn);
      expect(res.status).toBe(400);
      expect(res.headers.get(ROUTER_SERVED_HEADER)).toBeNull();
      expect(await res.json()).toEqual({ error: { message: expect.stringContaining('HTTP 400'), type: ROUTER_ERROR_TYPE } });
      expect(fake.calls).toEqual([]);
    });

    it('says a request Boundary refused to send wasn’t sent, without blaming the provider', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      const poolFetch = vi.fn<PoolFetch>(async () => ({ ok: false, outcome: { kind: 'status', status: 400, refusedHere: true } }));
      await start({ fetchImpl: fake.fetchImpl, poolFetch, getChain: () => pooled });
      const res = await post(userTurn);
      expect(res.status).toBe(400);
      const { error } = (await res.json()) as { error: { message: string; type: string } };
      expect(error.type).toBe(ROUTER_ERROR_TYPE);
      expect(error.message).toContain(`${APP_NAME} couldn’t send this request`);
      expect(error.message).not.toContain('provider refused');
      expect(fake.calls).toEqual([]);
    });

    it('names a pool whose providers were all below the project’s level', async () => {
      const poolOnly: RouterChain = { ...pooled, entries: [pooled.entries[0]] };
      const poolFetch = vi.fn<PoolFetch>(async () => ({ ok: false, outcome: { kind: 'unreachable', detail: 'below-level' } }));
      await start({ fetchImpl: upstreams({}).fetchImpl, poolFetch, getChain: () => poolOnly });
      const res = await post(userTurn);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toContain('no provider at this project’s level');
    });

    it('a pool entry without poolFetch is unreachable', async () => {
      const fake = upstreams({ 'local.test': ok('local') });
      await start({ fetchImpl: fake.fetchImpl, getChain: () => pooled });
      expect((await post(userTurn)).headers.get(ROUTER_SERVED_HEADER)).toBe('local');
      expect(fake.calls.map((c) => c.host)).toEqual(['local.test']);
    });

    it('serves a chain whose only entry is a pool', async () => {
      const solo: RouterChain = { ...pooled, entries: [pooled.entries[0]] };
      const poolFetch = vi.fn<PoolFetch>(() => served('privatemode'));
      await start({ poolFetch, getChain: () => solo });
      const res = await post(userTurn);
      expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('confidential:llama-3.3-70b');
      expect(await res.json()).toEqual({ text: 'pooled' });
      // One entry: the server judges the size, so no estimate is sent.
      expect(poolFetch.mock.calls[0][3]).toEqual({ sessionKey: null, requestTokens: undefined });
    });

    it('records a metered pool reply once, with no usage, when the client leaves mid-stream', async () => {
      let recorded!: () => void;
      const done = new Promise<void>((resolve) => (recorded = resolve));
      const onDone = vi.fn((_usage: unknown) => recorded());
      // A streamed reply that sends one event and never ends.
      const poolFetch = vi.fn<PoolFetch>(async () => ({
        ok: true,
        response: meterUsage(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('data: {"a":1}\n\n'));
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          ),
          onDone
        ),
        providerId: 'tinfoil',
        providerModelId: 'meta/llama-3.3-70b',
        moved: 'new-session',
      }));
      await start({ poolFetch, getChain: () => pooled });
      const client = new AbortController();
      const res = await fetch(`http://127.0.0.1:${router!.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen3-32b', messages: userTurn, stream: true }),
        signal: client.signal,
      });
      const reader = res.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"a":1}\n\n');
      client.abort();
      await done;
      await router!.close();
      router = null;
      expect(onDone).toHaveBeenCalledOnce();
      expect(onDone).toHaveBeenCalledWith(null);
    });

    it('falls back when the pool sends no headers in time', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const fake = upstreams({ 'local.test': ok('local') });
      let reached!: () => void;
      const poolReached = new Promise<void>((resolve) => {
        reached = resolve;
      });
      // A sender that resolves on any abort, as a stand-in for one that ignores the reason.
      const poolFetch = vi.fn<PoolFetch>(
        (_pool, _body, signal) =>
          new Promise((resolve) => {
            reached();
            signal.addEventListener('abort', () =>
              resolve({ ok: false, outcome: { kind: 'failed-mid-stream', detail: 'client closed' } })
            );
          })
      );
      await start({ fetchImpl: fake.fetchImpl, poolFetch, getChain: () => pooled, headerTimeoutMs: 1_000 });
      const pending = post(userTurn);
      await poolReached;
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await pending).headers.get(ROUTER_SERVED_HEADER)).toBe('local');
      // The sender tells a slow provider from a client that left by the reason.
      const poolSignal = poolFetch.mock.calls[0][2];
      expect(poolSignal.reason).toBeInstanceOf(DOMException);
      expect((poolSignal.reason as DOMException).name).toBe('TimeoutError');
    });
  });

  it('records each request’s attempts with timings, and the reply’s size, without content', async () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    let replied: () => void = () => undefined;
    const replyLogged = new Promise<void>((resolve) => (replied = resolve));
    const fake = upstreams({ 'local.test': ok('the answer'), 'peer.test': () => new Response('busy', { status: 503 }) });
    await start({
      fetchImpl: fake.fetchImpl,
      diag: (event, data) => {
        events.push([event, data]);
        if (event === 'router.reply') replied();
      },
    });
    const res = await post(userTurn, { [ROUTER_SESSION_HEADER]: 'session-1234567890' });
    await res.text();
    await replyLogged;

    const request = events.find(([event]) => event === 'router.request')![1];
    expect(request).toMatchObject({
      session: 'session-',
      newTurn: true,
      messages: 1,
      served: 'local',
      fellBack: true,
      attempts: [
        { key: 'peer', outcome: 'status', status: 503, ms: expect.any(Number) },
        { key: 'local', outcome: 'served', ms: expect.any(Number) },
      ],
    });
    expect(events.find(([event]) => event === 'router.reply')![1]).toMatchObject({ served: 'local', status: 200, how: 'end', bytes: 21 });
    expect(JSON.stringify(events)).not.toContain('the answer');
    expect(JSON.stringify(events)).not.toContain('"hi"');
  });

  it('records how many requests each entry had when a request arrived, until each reply ends', async () => {
    const seen: Array<Record<string, unknown>> = [];
    let finishFirst: () => void = () => undefined;
    let replied: () => void = () => undefined;
    let replyLogged = new Promise<void>((resolve) => (replied = resolve));
    const fake = upstreams({
      'peer.test': (body) =>
        (body.messages as unknown[]).length === 2
          ? new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('data: first\n\n'));
                  finishFirst = () => controller.close();
                },
              }),
              { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
            )
          : new Response('{}', { status: 200 }),
    });
    await start({
      fetchImpl: fake.fetchImpl,
      diag: (event, data) => {
        if (event === 'router.request') seen.push(data);
        if (event === 'router.reply') replied();
      },
    });

    const long = await post([...userTurn, ...userTurn]);
    const longBody = long.text();
    await (await post(userTurn)).text();
    await replyLogged;
    finishFirst();
    await longBody;
    replyLogged = new Promise<void>((resolve) => (replied = resolve));
    await (await post(userTurn)).text();
    await replyLogged;

    expect(seen.map((request) => request.inFlight)).toEqual([{}, { peer: 1 }, {}]);
  });

  it('frees an entry that refused, so it does not count against later requests', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = upstreams({ 'peer.test': () => new Response('busy', { status: 503 }), 'local.test': ok('fine') });
    await start({
      fetchImpl: fake.fetchImpl,
      diag: (event, data) => {
        if (event === 'router.request') seen.push(data);
      },
    });
    await (await post(userTurn)).text();
    await (await post(userTurn, { [ROUTER_SESSION_HEADER]: 'other' })).text();
    expect(seen).toHaveLength(2);
    expect(seen[1].inFlight).not.toHaveProperty('peer');
  });

  describe('per-request chains', () => {
    const own: RouterChain = {
      entries: [state('own')],
      upstreams: { own: { baseUrl: 'http://own.test/v1', modelId: 'own-model' } },
      modelId: 'own-model',
    };
    const byKey = (key: string | null): RouterChain | null => (key === 'once-a' ? own : chain);

    it('asks for the chain of the request’s session key, and for none from /v1/models', async () => {
      const getChain = vi.fn(byKey);
      const fake = upstreams({ 'peer.test': ok('peer') });
      await start({ fetchImpl: fake.fetchImpl, getChain });
      await (await post(userTurn, { [ROUTER_SESSION_HEADER]: 's1' })).text();
      await (await post(userTurn)).text();
      await fetch(`http://127.0.0.1:${router!.port}/v1/models`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(getChain.mock.calls).toEqual([['s1'], [null], [null]]);
    });

    it('serves a request with a once key from that key’s chain', async () => {
      const served: RouterServed[] = [];
      const fake = upstreams({ 'own.test': ok('own'), 'peer.test': ok('peer') });
      await start({ fetchImpl: fake.fetchImpl, getChain: byKey, onServed: (s) => served.push(s) });
      const res = await post(userTurn, { [ROUTER_SESSION_HEADER]: 'once-a' });
      expect(res.headers.get(ROUTER_SERVED_HEADER)).toBe('own');
      expect(await res.json()).toEqual({ text: 'own' });
      expect(fake.calls.map((c) => c.host)).toEqual(['own.test']);
      expect(fake.calls[0].body.model).toBe('own-model');
      expect(served).toEqual([expect.objectContaining({ sessionKey: 'once-a', entryKey: 'own', modelId: 'own-model' })]);
    });

    it('still serves requests without that key from the applied chain', async () => {
      const fake = upstreams({ 'own.test': ok('own'), 'peer.test': ok('peer') });
      await start({ fetchImpl: fake.fetchImpl, getChain: byKey });
      expect((await post(userTurn)).headers.get(ROUTER_SERVED_HEADER)).toBe('peer');
      expect((await post(userTurn, { [ROUTER_SESSION_HEADER]: 's1' })).headers.get(ROUTER_SERVED_HEADER)).toBe('peer');
      expect(fake.calls.map((c) => c.host)).toEqual(['peer.test', 'peer.test']);
    });
  });
});
