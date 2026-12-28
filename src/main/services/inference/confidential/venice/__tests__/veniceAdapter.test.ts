import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEY_LIFETIME_MS } from '../../adapterKit';
import type { NearVerifierDeps } from '../../near/nearAttestation';
import { createVeniceAdapter, mapVeniceError } from '../veniceAdapter';
import { isPacked, openFrom, sealTo, type VeniceClientKeys } from '../veniceCrypto';

/**
 * The adapter against a fake Venice built from its TEE and E2EE guide (read 2026-12-09) and the
 * recorded attestation shape: the attestation reply carries the enclave's secp256k1 key, and the
 * fake verifier treats `intel_quote` as the quote's report data, which holds the key's address,
 * 12 zero bytes and the nonce, as recorded. Chats must carry the three E2EE headers; the fake
 * opens user and system content with the enclave key and seals reply text to the client key in
 * `X-Venice-TEE-Client-Pub-Key`. Open assumptions, untested against Venice: that assistant and
 * tool messages and tool definitions are accepted in plaintext, that each text delta is its own
 * packed value, how reasoning text arrives, and that tool calls come back in plaintext.
 */

const BASE = 'https://api.venice.ai/api/v1';
const MODEL = 'e2ee-glm-5-3-flash';
const OTHER_MODEL = 'e2ee-qwen3-8-27b';
const API_KEY = 'sk-SECRETMARKER';
const ERROR_EVENT = 'data: {"error":{"message":"The provider’s reply couldn’t be read."}}\n\n';

function newEnclave(): VeniceClientKeys {
  const secret = secp256k1.utils.randomSecretKey();
  return { secret, publicHex: bytesToHex(secp256k1.getPublicKey(secret, false)) };
}

function reportDataHex(keyHex: string, nonce: string): string {
  const address = bytesToHex(keccak_256(hexToBytes(keyHex).subarray(1)).subarray(12));
  return `${address}${'00'.repeat(12)}${nonce}`;
}

function attestation(model: string, keyHex: string, nonce: string): Record<string, unknown> {
  return {
    verified: true,
    nonce,
    model,
    tee_provider: 'near-ai',
    signing_algo: 'ecdsa',
    signing_key: keyHex,
    intel_quote: reportDataHex(keyHex, nonce),
    nvidia_payload: JSON.stringify({ nonce, evidence_list: [], arch: 'HOPPER' }),
  };
}

function fakeVerifier(): NearVerifierDeps {
  return {
    verifyQuote: vi.fn(async (quoteHex: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      return { status: 'UpToDate', reportData: hexToBytes(quoteHex), mrConfigId: new Uint8Array(48), rtmr3: new Uint8Array(48), debug: false };
    }),
    verifyGpu: vi.fn(async (payload: unknown) => ({ verdict: true, nonce: (payload as { nonce: string }).nonce })),
  };
}

interface ChatCall {
  headers: Record<string, string>;
  body: Record<string, unknown>;
  /** The messages with user and system content opened by the enclave. */
  opened: Record<string, unknown>[];
  seal: (text: string) => string;
}

type ChatHandler = (call: ChatCall) => Response | Promise<Response>;

function fakeVenice(opts: { chat?: ChatHandler; attestation?: (model: string, nonce: string, keyHex: string) => unknown; models?: unknown; rateLimits?: Response } = {}) {
  const enclave = newEnclave();
  const chats: ChatCall[] = [];
  const attestations: { model: string; nonce: string; auth: string | null }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    if (url.href.startsWith(`${BASE}/tee/attestation?`)) {
      const model = url.searchParams.get('model')!;
      const nonce = url.searchParams.get('nonce')!;
      attestations.push({ model, nonce, auth: headers.authorization ?? null });
      const reply = opts.attestation ? opts.attestation(model, nonce, enclave.publicHex) : attestation(model, enclave.publicHex, nonce);
      return reply instanceof Response ? reply : Response.json(reply);
    }
    if (url.href === `${BASE}/models`) return Response.json(opts.models ?? { data: [] });
    if (url.href === `${BASE}/api_keys/rate_limits`) return opts.rateLimits ?? Response.json({ data: {} });
    if (url.href === `${BASE}/chat/completions` && init?.method === 'POST') {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      const bad = (): Response => Response.json({ error: 'Encrypted field is not valid hex' }, { status: 400 });
      if (headers['x-venice-tee-signing-algo'] !== 'ecdsa' || headers['x-venice-tee-model-pub-key'] !== enclave.publicHex) return bad();
      const clientPub = headers['x-venice-tee-client-pub-key'];
      if (!/^04[0-9a-f]{128}$/.test(clientPub ?? '')) return bad();
      let opened: Record<string, unknown>[];
      try {
        opened = (body.messages as Record<string, unknown>[]).map((m) =>
          m.role === 'user' || m.role === 'system' ? { ...m, content: openFrom(m.content as string, enclave) } : m
        );
      } catch {
        return bad();
      }
      const call: ChatCall = { headers, body, opened, seal: (text) => sealTo(text, clientPub) };
      chats.push(call);
      return (opts.chat ?? okChat)(call);
    }
    throw new Error(`unexpected fetch ${url.href}`);
  });
  return { fetch: fetchImpl as unknown as typeof fetch, fetchMock: fetchImpl, enclave, chats, attestations };
}

function okChat(call: ChatCall): Response {
  return Response.json({
    id: 'c1',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: call.seal('ok') }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 1 },
  });
}

function sse(events: unknown[]): Response {
  const text = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 's1',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: null }],
  ...extra,
});

const signal = (): AbortSignal => new AbortController().signal;
const chatBody = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'Hello there' }], ...extra });

function adapterFor(venice: ReturnType<typeof fakeVenice>, extra: Partial<Parameters<typeof createVeniceAdapter>[0]> = {}) {
  return createVeniceAdapter({ apiKey: API_KEY, models: [MODEL, OTHER_MODEL], fetch: venice.fetch, verifier: fakeVerifier(), ...extra });
}

async function streamText(venice: ReturnType<typeof fakeVenice>): Promise<{ text: string; failed: Promise<unknown> | undefined }> {
  const result = await adapterFor(venice).chat(chatBody({ stream: true }), signal());
  if (result.ok === false) throw new Error(`expected a stream, got ${result.failure.kind}`);
  return { text: await result.response.text(), failed: result.failed };
}

const dataOf = (text: string): Record<string, unknown>[] =>
  text
    .split('\n\n')
    .filter((e) => e.startsWith('data: {'))
    .map((e) => JSON.parse(e.slice('data: '.length)) as Record<string, unknown>);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createVeniceAdapter', () => {
  it('seals user and system content', async () => {
    const venice = fakeVenice();
    const tools = [{ type: 'function', function: { name: 'get_time', description: 'Time.', parameters: { type: 'object', properties: {} } } }];
    const messages = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'What time is it?' },
      { role: 'assistant', content: null as string | null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '12:00' },
      { role: 'user', content: [{ type: 'text', text: 'Thanks' }] },
    ];
    const result = await adapterFor(venice).chat(JSON.stringify({ model: MODEL, messages, tools, stream: false }), signal());
    expect(result.ok).toBe(true);
    const call = venice.chats[0];
    const sent = call.body.messages as Record<string, unknown>[];
    expect(isPacked(sent[0].content as string)).toBe(true);
    expect(isPacked(sent[1].content as string)).toBe(true);
    expect(isPacked(sent[4].content as string)).toBe(true);
    expect(call.opened.map((m) => m.content)).toEqual(['Be brief.', 'What time is it?', null, '12:00', 'Thanks']);
    expect(sent[2]).toEqual(messages[2]);
    expect(sent[3]).toEqual(messages[3]);
    expect(call.body.model).toBe(MODEL);
    expect(call.body.tools).toEqual(tools);
    expect(call.body.stream).toBe(false);
    expect(call.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(call.headers['x-venice-tee-client-pub-key']).toMatch(/^04[0-9a-f]{128}$/);
    expect(call.headers['x-venice-tee-model-pub-key']).toBe(venice.enclave.publicHex);
    expect(call.headers['x-venice-tee-signing-algo']).toBe('ecdsa');
    expect(JSON.stringify(call.body)).not.toContain('What time is it?');
  });

  it('uses a new client key for each chat', async () => {
    const venice = fakeVenice();
    const adapter = adapterFor(venice);
    await adapter.chat(chatBody(), signal());
    await adapter.chat(chatBody(), signal());
    expect(venice.chats[0].headers['x-venice-tee-client-pub-key']).not.toBe(venice.chats[1].headers['x-venice-tee-client-pub-key']);
  });

  it('returns 400 and sends nothing for content it can’t seal', async () => {
    const venice = fakeVenice();
    const image = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:,' } }] };
    const result = await adapterFor(venice).chat(JSON.stringify({ model: MODEL, messages: [image] }), signal());
    expect(result).toEqual({ ok: false, failure: { kind: 'server', status: 400, refusedHere: true } });
    expect(venice.chats).toHaveLength(0);
  });

  it('refuses roles it can’t place and sends nothing', async () => {
    for (const role of ['developer', 'function']) {
      const venice = fakeVenice();
      const body = JSON.stringify({ model: MODEL, messages: [{ role, content: 'secret instructions' }, { role: 'user', content: 'hi' }] });
      expect(await adapterFor(venice).chat(body, signal())).toEqual({ ok: false, failure: { kind: 'server', status: 400, refusedHere: true } });
      expect(venice.chats).toHaveLength(0);
    }
  });

  it('opens sealed tool call names and arguments, and passes plain ones', async () => {
    const venice = fakeVenice({
      chat: (call) =>
        sse([
          chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: call.seal('get_time'), arguments: call.seal('{"tz":"UTC"}') } }] }),
          chunk({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'f', arguments: '{}' } }] }),
          '[DONE]',
        ]),
    });
    const { text } = await streamText(venice);
    const calls = dataOf(text).map((c) => (c.choices as { delta: { tool_calls: { function: unknown }[] } }[])[0].delta.tool_calls[0].function);
    expect(calls).toEqual([{ name: 'get_time', arguments: '{"tz":"UTC"}' }, { name: 'f', arguments: '{}' }]);
  });

  it('fails the reply on a choice or delta that isn’t an object', async () => {
    for (const bad of [{ id: 's1', choices: ['leaked text'] }, { id: 's1', choices: [{ index: 0, delta: 'leaked text' }] }]) {
      const venice = fakeVenice({ chat: () => sse([bad, '[DONE]']) });
      const { text, failed } = await streamText(venice);
      expect(text).not.toContain('leaked text');
      expect(await failed).toEqual({ kind: 'mid-stream', detail: 'stream' });
    }
    const venice = fakeVenice({ chat: () => Response.json({ id: 'c1', choices: [{ index: 0, message: 'leaked text' }] }) });
    expect(await adapterFor(venice).chat(chatBody(), signal())).toEqual({ ok: false, failure: { kind: 'mid-stream', detail: 'undecryptable reply' } });
  });

  it('opens a sealed stream', async () => {
    const venice = fakeVenice({
      chat: (call) =>
        sse([
          chunk({ role: 'assistant', content: call.seal('Hel') }),
          chunk({ content: call.seal('lo') }),
          chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } }] }),
          '[DONE]',
        ]),
    });
    const { text, failed } = await streamText(venice);
    const chunks = dataOf(text);
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(chunks.map((c) => (c.choices as { delta: unknown }[])[0].delta)).toEqual([
      { role: 'assistant', content: 'Hel' },
      { content: 'lo' },
      { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    ]);
    expect(await Promise.race([failed, Promise.resolve('pending')])).toBe('pending');
  });

  it('plaintext chunk fails the reply', async () => {
    const venice = fakeVenice({
      chat: (call) => sse([chunk({ content: call.seal('fine') }), chunk({ content: 'hello' }), chunk({ content: call.seal('after') }), '[DONE]']),
    });
    const { text, failed } = await streamText(venice);
    expect(text).toContain('fine');
    expect(text).not.toContain('hello');
    expect(text).not.toContain('after');
    expect(text.endsWith(ERROR_EVENT)).toBe(true);
    expect(await failed).toEqual({ kind: 'mid-stream', detail: 'stream' });
  });

  it('a hex chunk sealed to another key fails the reply', async () => {
    const venice = fakeVenice({ chat: () => sse([chunk({ content: sealTo('spoof', newEnclave().publicHex) }), '[DONE]']) });
    const { text, failed } = await streamText(venice);
    expect(text).not.toContain('spoof');
    expect(await failed).toEqual({ kind: 'mid-stream', detail: 'stream' });
  });

  it('plaintext reasoning is dropped', async () => {
    const venice = fakeVenice({
      chat: (call) => sse([chunk({ reasoning_content: 'plain thoughts', content: call.seal('answer') }), '[DONE]']),
    });
    const { text, failed } = await streamText(venice);
    expect(text).not.toContain('plain thoughts');
    expect(dataOf(text).map((c) => (c.choices as { delta: unknown }[])[0].delta)).toEqual([{ content: 'answer' }]);
    expect(await Promise.race([failed, Promise.resolve('pending')])).toBe('pending');
  });

  it('opens sealed reasoning', async () => {
    const venice = fakeVenice({ chat: (call) => sse([chunk({ reasoning_content: call.seal('thinking') }), '[DONE]']) });
    const { text } = await streamText(venice);
    expect(dataOf(text).map((c) => (c.choices as { delta: unknown }[])[0].delta)).toEqual([{ reasoning_content: 'thinking' }]);
  });

  it('role-only and usage chunks pass', async () => {
    const venice = fakeVenice({
      chat: () =>
        sse([
          chunk({ role: 'assistant' }),
          chunk({ role: 'assistant', content: '' }),
          chunk({ content: null }),
          { id: 's1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
          '[DONE]',
        ]),
    });
    const { text, failed } = await streamText(venice);
    const chunks = dataOf(text);
    expect(chunks).toHaveLength(4);
    expect(chunks[3].usage).toEqual({ prompt_tokens: 7, completion_tokens: 2 });
    expect(await Promise.race([failed, Promise.resolve('pending')])).toBe('pending');
  });

  it('opens a sealed non-streamed reply', async () => {
    const result = await adapterFor(fakeVenice()).chat(chatBody(), signal());
    if (result.ok === false) throw new Error('expected a reply');
    const reply = (await result.response.json()) as { choices: { message: unknown }[] };
    expect(reply.choices[0].message).toEqual({ role: 'assistant', content: 'ok' });
  });

  it('fails a plaintext non-streamed reply as mid-stream', async () => {
    const venice = fakeVenice({
      chat: () => Response.json({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'leak' }, finish_reason: 'stop' }] }),
    });
    const result = await adapterFor(venice).chat(chatBody(), signal());
    expect(result).toEqual({ ok: false, failure: { kind: 'mid-stream', detail: 'undecryptable reply' } });
  });

  it('attestation is checked once per session', async () => {
    const venice = fakeVenice();
    const adapter = adapterFor(venice);
    await adapter.chat(chatBody(), signal());
    vi.setSystemTime(Date.now() + KEY_LIFETIME_MS - 1);
    await adapter.chat(chatBody(), signal());
    expect(venice.attestations).toHaveLength(1);
    expect(venice.attestations[0].nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(venice.attestations[0].model).toBe(MODEL);
    vi.setSystemTime(Date.now() + 2);
    await adapter.chat(chatBody(), signal());
    expect(venice.attestations).toHaveLength(2);
    expect(venice.attestations[1].nonce).not.toBe(venice.attestations[0].nonce);
  });

  it('returns attestation-failed and sends nothing when the check fails', async () => {
    const venice = fakeVenice({ attestation: (model, nonce, key) => ({ ...attestation(model, key, nonce), verified: false }) });
    const result = await adapterFor(venice).chat(chatBody(), signal());
    expect(result).toEqual({ ok: false, failure: { kind: 'attestation-failed', detail: 'not-verified' } });
    expect(venice.chats).toHaveLength(0);
  });

  it('fails when the quote binds another key', async () => {
    const other = newEnclave().publicHex;
    const venice = fakeVenice({ attestation: (model, nonce, key) => ({ ...attestation(model, key, nonce), intel_quote: reportDataHex(other, nonce) }) });
    const result = await adapterFor(venice).chat(chatBody(), signal());
    expect(result).toEqual({ ok: false, failure: { kind: 'attestation-failed', detail: 'report-data-key' } });
    expect(venice.chats).toHaveLength(0);
  });

  it('reports a failing or rate-limited attestation endpoint as unreachable', async () => {
    for (const status of [429, 502, 503]) {
      const venice = fakeVenice({ attestation: () => new Response('{}', { status }) });
      const result = await adapterFor(venice).verifyAttestation(MODEL, signal());
      expect(result).toEqual({ ok: false, detail: 'attestation report', unreachable: true });
    }
  });

  it('reports a verifier that throws as unreachable', async () => {
    const venice = fakeVenice();
    const verifier = { ...fakeVerifier(), verifyGpu: vi.fn(async () => { throw new Error('NRAS https://x/secret'); }) };
    const log = vi.fn();
    const result = await adapterFor(venice, { verifier, log }).verifyAttestation(MODEL, signal());
    expect(result).toEqual({ ok: false, detail: 'attestation service', unreachable: true });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });

  it('lists only E2EE models', async () => {
    const entry = (id: string, e2ee: boolean): Record<string, unknown> => ({
      id,
      context_length: 1_000_000,
      model_spec: {
        availableContextTokens: 1_000_000,
        pricing: { input: { usd: 0.16 }, cache_input: { usd: 0.016 }, output: { usd: 0.54 } },
        capabilities: { supportsE2EE: e2ee },
      },
    });
    const venice = fakeVenice({
      models: { data: [entry(MODEL, true), entry('glm-5-3-flash', false), entry('e2ee-unmapped', true), { ...entry(OTHER_MODEL, false) }] },
    });
    const offers = await adapterFor(venice).listModels(signal());
    expect(offers).toEqual([
      { providerModelId: MODEL, contextLength: 1_000_000, precision: null, price: { inputPerM: 0.16, cachedInputPerM: 0.016, outputPerM: 0.54 } },
    ]);
  });

  it('checkKey reads the key’s rate limits', async () => {
    const venice = fakeVenice();
    expect(await adapterFor(venice).checkKey(signal())).toEqual({ ok: true });
    const call = venice.fetchMock.mock.calls.find(([url]) => String(url) === `${BASE}/api_keys/rate_limits`);
    expect(new Headers(call?.[1]?.headers).get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(venice.attestations).toHaveLength(0);
  });

  it('checkKey reports a bad key', async () => {
    const venice = fakeVenice({ rateLimits: Response.json({ error: 'Authentication failed' }, { status: 401 }) });
    expect(await adapterFor(venice).checkKey(signal())).toEqual({ ok: false, failure: { kind: 'bad-key' } });
  });

  it('checkKey reports a failing key endpoint as unreachable, not a hardware failure', async () => {
    const venice = fakeVenice({ rateLimits: Response.json({ error: 'Bad gateway' }, { status: 502 }) });
    expect(await adapterFor(venice).checkKey(signal())).toEqual({ ok: false, failure: { kind: 'unreachable', detail: 'key check' } });
  });

  it('readBalance is null', async () => {
    expect(await adapterFor(fakeVenice()).readBalance(signal())).toBeNull();
  });

  it('never logs the key', async () => {
    const log = vi.fn();
    const venice = fakeVenice();
    await adapterFor(venice, { log }).chat(chatBody(), signal());
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRETMARKER');
  });
});

describe('mapVeniceError', () => {
  const h = (init: Record<string, string> = {}): Headers => new Headers(init);
  const body = (error: string): string => JSON.stringify({ error, venice_request_id: 'r1' });

  it('maps errors', () => {
    expect(mapVeniceError(401, body('Authentication failed'), h())).toEqual({ kind: 'bad-key' });
    expect(mapVeniceError(401, body('Authentication failed - Pro subscription is inactive. Please upgrade your subscription to continue using the API'), h())).toEqual({ kind: 'bad-key' });
    expect(mapVeniceError(402, body('Insufficient USD or Diem balance to complete request.'), h())).toEqual({ kind: 'no-balance' });
    expect(mapVeniceError(402, body('API key USD spend limit exceeded.'), h())).toEqual({ kind: 'no-balance' });
    expect(mapVeniceError(429, body('Rate limit exceeded'), h({ 'x-ratelimit-reset-requests': String(Date.now() + 5000) }))).toEqual({
      kind: 'rate-limited',
      retryAfterMs: 5000,
    });
    expect(mapVeniceError(429, body('The model is currently overloaded.'), h({ 'retry-after': '3' }))).toEqual({ kind: 'rate-limited', retryAfterMs: 3000 });
    expect(mapVeniceError(502, body('TEE attestation request failed.'), h())).toEqual({ kind: 'attestation-failed', detail: 'tee-unavailable' });
    expect(mapVeniceError(502, body('TEE signature request failed.'), h())).toEqual({ kind: 'attestation-failed', detail: 'tee-unavailable' });
    expect(mapVeniceError(503, body('The model is temporarily offline.'), h())).toEqual({ kind: 'server', status: 503 });
    expect(mapVeniceError(401, body('This model is only available to Pro users'), h())).toEqual({ kind: 'server', status: 401, detail: 'plan-required' });
    expect(mapVeniceError(400, JSON.stringify({ error: { code: 'context_length_exceeded', message: 'x' } }), h())).toEqual({
      kind: 'server',
      status: 400,
      contextOverflow: true,
    });
  });

  it('reads PRO_ONLY_MODEL from a code field too', () => {
    expect(mapVeniceError(401, JSON.stringify({ code: 'PRO_ONLY_MODEL', error: 'x' }), h())).toEqual({ kind: 'server', status: 401, detail: 'plan-required' });
  });

  it('ignores a reset time in the past', () => {
    expect(mapVeniceError(429, body('Rate limit exceeded'), h({ 'x-ratelimit-reset-requests': String(Date.now() - 5000) }))).toEqual({ kind: 'rate-limited' });
  });
});
