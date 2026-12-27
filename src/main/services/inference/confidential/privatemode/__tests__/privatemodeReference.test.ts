import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cacheSaltFor, createPrivatemodeAdapter } from '../privatemodeAdapter';
import type { PrivatemodeWasm } from '../privatemodeAttestation';
import { loadPrivatemodeWasm } from '../loadPrivatemodeWasm';
import { responder, SECRET } from './oaeResponder';

/**
 * Boundary's chat request beside the one Privatemode's own bundled client makes for the same body.
 * The client runs offline with a made-up secret and a stubbed fetch. Privatemode's server checks
 * the plain headers against the opened body and answers 400 on a mismatch.
 */

const API_KEY = 'pm-SECRETMARKER';
const MODEL = 'glm-5.3-flash';
const MANIFEST = '{"ReferenceValues":{}}';

interface OfflineClient {
  initializeOffline(authType: string, authValue: string, apiBaseUrl: string, logging: boolean): unknown;
  importSecret(id: string, data: string, expiresAtUnix: number): unknown;
  chatCompletions(body: string, headers: Record<string, string>): Promise<unknown>;
  close(): void;
}

interface Sent {
  headers: Record<string, string>;
  appHeader: { content_type?: string; headers?: Record<string, string> };
  body: string;
}

async function sentBy(init: RequestInit | undefined): Promise<Sent> {
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
  const opened = responder(headers['privatemode-oae-request-header']).openRequest(bytes);
  return { headers, appHeader: opened.header as Sent['appHeader'], body: opened.body };
}

async function boundaryRequest(chat: Record<string, unknown>, wasm: PrivatemodeWasm): Promise<Sent> {
  let sent: Sent | null = null;
  const adapter = createPrivatemodeAdapter({
    apiKey: API_KEY,
    models: [MODEL],
    manifestSha256: [createHash('sha256').update(MANIFEST).digest('hex')],
    hardwareSha256: [],
    wasm: async () => ({
      ...wasm,
      createClient: () => ({
        initialize: async () => undefined,
        updateSecret: async () => undefined,
        exportSecret: () => JSON.stringify({ id: 'secret-1', data: SECRET.toString('base64'), expiresAtUnix: Math.floor(Date.now() / 1000) + 2700 }),
        close: () => undefined,
      }),
    }),
    fetch: (async (input: string, init?: RequestInit) => {
      if (String(input).endsWith('/manifest.json')) return new Response(MANIFEST);
      sent = await sentBy(init);
      return new Response('{}', { status: 400 });
    }) as typeof fetch,
  });
  await adapter.chat(JSON.stringify(chat), new AbortController().signal);
  if (!sent) throw new Error('Boundary sent no chat');
  return sent;
}

async function clientRequest(body: string, wasm: PrivatemodeWasm): Promise<Sent> {
  let sent: Sent | null = null;
  vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
    sent = await sentBy(init);
    return new Response('{}', { status: 400 });
  });
  const client = wasm.createClient() as unknown as OfflineClient;
  try {
    client.initializeOffline('apiKey', API_KEY, 'https://api.privatemode.ai', false);
    client.importSecret('secret-1', SECRET.toString('base64'), Math.floor(Date.now() / 1000) + 2700);
    await client.chatCompletions(body, {}).catch((): undefined => undefined);
  } finally {
    client.close();
  }
  if (!sent) throw new Error('the client sent no chat');
  return sent;
}

const TOOL = { type: 'function', function: { name: 'get_time', description: 'Returns the current time.', parameters: { type: 'object', properties: {} } } };

describe('Boundary’s chat request beside Privatemode’s own client', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['a short message', { messages: [{ role: 'user', content: 'Hi' }] }],
    ['tools', { messages: [{ role: 'user', content: 'What time is it?' }], tools: [TOOL], tool_choice: 'auto' }],
    ['text outside ASCII', { messages: [{ role: 'user', content: 'Grüße, 你好 👋 "quoted" \\ \u2028\n' }] }],
    [
      'a tool call in the history, streamed',
      {
        stream: true,
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 't1', content: '12:00' },
        ],
        tools: [TOOL],
      },
    ],
  ])('names the same model, version, secret and length for %s', async (_name, fields) => {
    const wasm = await loadPrivatemodeWasm();
    const ours = await boundaryRequest({ model: MODEL, ...fields }, wasm);
    const theirs = await clientRequest(ours.body, wasm);
    expect(theirs.body).toBe(ours.body);
    expect(JSON.parse(ours.body)).toMatchObject({ cache_salt: cacheSaltFor(API_KEY) });
    for (const name of ['authorization', 'content-type', 'privatemode-content-length-tokens', 'privatemode-secret-id', 'privatemode-target-model', 'privatemode-version']) {
      expect(theirs.headers[name], name).toBeTruthy();
      expect(ours.headers[name], name).toBe(theirs.headers[name]);
    }
    expect(Object.keys(ours.appHeader.headers ?? {}).sort()).toEqual(Object.keys(theirs.appHeader.headers ?? {}).sort());
    const policy = (sent: Sent): string | undefined => sent.appHeader.headers?.['Privatemode-NVIDIA-OCSP-Policy']?.replace(/\d+/, 'N');
    expect(policy(ours)).toBe(policy(theirs));
    expect(ours.appHeader.content_type).toBe(theirs.appHeader.content_type);
  });

  it('leaves out only the shard key and the request id', async () => {
    const wasm = await loadPrivatemodeWasm();
    const ours = await boundaryRequest({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, wasm);
    const theirs = await clientRequest(ours.body, wasm);
    const missing = Object.keys(theirs.headers).filter((name) => !(name in ours.headers));
    // The shard key is derived from the prompt, and the server doesn't require it.
    expect(missing.sort()).toEqual(['privatemode-shard-key', 'privatemode-user-request-id']);
  });
});
