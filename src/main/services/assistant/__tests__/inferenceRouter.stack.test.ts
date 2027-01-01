/**
 * Stack contract: a request through llm-proxy's chat route to Boundary's inference router (ADR
 * 0033, circles plan phase 2). Runs only under `bun run test:stack`.
 *
 * A throwaway llm-proxy (`throwawayLlmProxy.ts`) has its chat route pointed at a router on this
 * Mac, the URL `inferenceRouterProxyUrl` gives. The router serves a two-entry chain of fake model
 * servers on this Mac: the first answers 503, the second streams a reply.
 *
 * A request then goes from the Hermes container to the throwaway proxy, the way Hermes sends it:
 * the placeholder key and the session header. It checks that the proxy replaces the key with the
 * pushed token (the router refuses anything else), forwards the session header, streams the
 * fallback's reply back with the router's served-entry header, and serves `/v1/models` with the
 * chain's context length. A chain of one cloud model passes the provider's 429 and Retry-After on,
 * and a private chat's request to it, with that model cut, is refused without reaching the provider.
 * The container is removed afterwards.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InferenceChainEntryState } from '../../../../shared/types/inferenceChain';
import {
  HERMES_ROUTER_SESSION_HEADER,
  inferenceRouterProxyUrl,
} from '../../inference/inferenceRouterService';
import {
  ROUTER_SERVED_HEADER,
  startChainRouter,
  type ChainRouter,
  type RouterChain,
  type RouterServed,
} from '../../inference/router/chainRouter';
import { LLM_PROXY_PLACEHOLDER_KEY } from '../llmProxyAdmin';
import { probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';
import { startThrowawayLlmProxy, type ThrowawayLlmProxy } from './throwawayLlmProxy';

const probe = await probeStack();

const SESSION = `stack-router-${randomBytes(4).toString('hex')}`;
/** Requests with this key get a chain of one cloud model. */
const LONE_SESSION = `${SESSION}-lone`;
/** Requests with this key get that chain as the privacy cut leaves it. */
const PRIVATE_SESSION = `${SESSION}-private`;
const CHAIN_MODEL = 'contract-chain-model';
const SECOND_MODEL = 'contract-second-model';
const SECOND_KEY = 'contract-second-key';
const CONTEXT_LENGTH = 24_576;
const REPLY_PIECES = ['contract ', 'reply'];

/** Sends one request from the Hermes container and prints the reply's status, headers and body. */
const REQUEST_PROGRAM = `
import json, os, urllib.request, urllib.error
headers = {"Authorization": "Bearer " + os.environ["PLACEHOLDER"], "Content-Type": "application/json"}
data = None
if os.environ.get("SESSION"):
    headers[os.environ["SESSION_HEADER"]] = os.environ["SESSION"]
if os.environ.get("BODY"):
    data = os.environ["BODY"].encode()
req = urllib.request.Request(os.environ["URL"], data=data, headers=headers, method="POST" if data else "GET")
try:
    with urllib.request.urlopen(req, timeout=30) as res:
        print(json.dumps({"status": res.status, "headers": {k.lower(): v for k, v in res.headers.items()}, "body": res.read().decode()}))
except urllib.error.HTTPError as error:
    print(json.dumps({"status": error.code, "headers": {k.lower(): v for k, v in error.headers.items()}, "body": error.read().decode()[:500]}))
except (Exception, SystemExit) as error:
    print(json.dumps({"error": repr(error)}))
`;

interface RequestResult {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  error?: string;
}

interface SeenRequest {
  path: string;
  authorization?: string;
  body: Record<string, unknown>;
}

/** Fake model servers on this Mac: `/first/v1` answers 503, `/limited/v1` 429, `/second/v1` streams a reply. */
async function startFakeModels(): Promise<{ port: number; seen: SeenRequest[]; close: () => Promise<void> }> {
  const seen: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      seen.push({
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      });
      if (req.url?.startsWith('/first/')) {
        res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":{"message":"busy"}}');
        return;
      }
      if (req.url?.startsWith('/limited/')) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '17' }).end('{"error":{"message":"slow down"}}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const piece of REPLY_PIECES) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function entry(key: string): InferenceChainEntryState {
  return { entry: { slot: 'local' }, key, stale: null, private: true };
}

describe.skipIf(!probe.ok)(`llm-proxy to the inference router${skipNote(probe)}`, () => {
  const target = probe.ok ? probe.target : (null as unknown as StackTarget);
  const routerToken = randomBytes(24).toString('hex');
  const served: RouterServed[] = [];
  let models: Awaited<ReturnType<typeof startFakeModels>>;
  let router: ChainRouter;
  let proxy: ThrowawayLlmProxy | undefined;

  const request = (path: string, body?: unknown, session?: string): Promise<RequestResult> =>
    pythonJsonInHermes<RequestResult>(target, REQUEST_PROGRAM, {
      env: {
        URL: `http://${proxy?.name}:4000${path}`,
        PLACEHOLDER: LLM_PROXY_PLACEHOLDER_KEY,
        SESSION_HEADER: HERMES_ROUTER_SESSION_HEADER,
        SESSION: session ?? '',
        BODY: body === undefined ? '' : JSON.stringify(body),
      },
    });

  beforeAll(async () => {
    models = await startFakeModels();
    const base = `http://127.0.0.1:${models.port}`;
    const chain: RouterChain = {
      entries: [entry('first'), entry('second')],
      upstreams: {
        first: { baseUrl: `${base}/first/v1`, modelId: 'contract-first-model' },
        second: { baseUrl: `${base}/second/v1`, apiKey: SECOND_KEY, modelId: SECOND_MODEL },
      },
      modelId: CHAIN_MODEL,
      contextLength: CONTEXT_LENGTH,
    };
    const lone: RouterChain = {
      entries: [{ entry: { slot: 'openrouter' }, key: 'limited', stale: null, private: false }],
      upstreams: { limited: { baseUrl: `${base}/limited/v1`, apiKey: SECOND_KEY, modelId: CHAIN_MODEL } },
      modelId: CHAIN_MODEL,
    };
    const cut: RouterChain = { ...lone, upstreams: {} };
    router = await startChainRouter({
      token: routerToken,
      getChain: (session) => (session === LONE_SESSION ? lone : session === PRIVATE_SESSION ? cut : chain),
      onServed: (record) => served.push(record),
    });

    proxy = await startThrowawayLlmProxy(target, { port: router.port, token: routerToken });
  });

  afterAll(async () => {
    proxy?.remove();
    await router?.close();
    await models?.close();
  });

  it('streams the fallback entry\'s reply back with the served-entry header and the session key', async () => {
    const result = await request(
      '/v1/chat/completions',
      { model: CHAIN_MODEL, stream: true, messages: [{ role: 'user', content: 'contract check' }] },
      SESSION
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(200);
    expect(result.headers?.[ROUTER_SERVED_HEADER]).toBe('second');
    expect(result.headers?.['content-type']).toMatch(/text\/event-stream/);
    for (const piece of REPLY_PIECES) expect(result.body).toContain(JSON.stringify(piece));
    expect(result.body).toContain('[DONE]');

    // The router saw the session header and walked past the 503.
    expect(served.at(-1)).toMatchObject({ sessionKey: SESSION, entryKey: 'second', fellBack: true });
    expect(models.seen.map((seen) => seen.path)).toEqual(['/first/v1/chat/completions', '/second/v1/chat/completions']);
    // The entry got its own key and model, not the proxy's token or the chain's model name.
    const second = models.seen[1];
    expect(second.authorization).toBe(`Bearer ${SECOND_KEY}`);
    expect(second.body.model).toBe(SECOND_MODEL);
  });

  it('passes a lone cloud model\'s 429 and Retry-After on, and refuses a private chat without calling it', async () => {
    const before = models.seen.length;
    const body = { model: CHAIN_MODEL, messages: [{ role: 'user', content: 'contract check' }] };
    const limited = await request('/v1/chat/completions', body, LONE_SESSION);
    expect(limited).toMatchObject({ status: 429, body: '{"error":{"message":"slow down"}}' });
    expect(limited.headers?.['retry-after']).toBe('17');
    expect(models.seen.length).toBe(before + 1);

    const refused = await request('/v1/chat/completions', body, PRIVATE_SESSION);
    expect(refused.status).toBe(503);
    expect(models.seen.length).toBe(before + 1);
  });

  it('serves /v1/models from the router with the chain\'s context length', async () => {
    const result = await request('/v1/models');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(200);
    const listing = JSON.parse(result.body ?? '{}') as { data?: Array<{ id?: string; context_length?: number }> };
    expect(listing.data).toEqual([expect.objectContaining({ id: CHAIN_MODEL, context_length: CONTEXT_LENGTH })]);
  });

  it('a request without the pushed token never reaches the router\'s chain', async () => {
    const before = models.seen.length;
    const port = router.port;
    // Straight to the router, the way a container that skips the proxy would call it.
    const result = await pythonJsonInHermes<RequestResult>(target, REQUEST_PROGRAM, {
      env: {
        URL: `${inferenceRouterProxyUrl(port)}/chat/completions`,
        PLACEHOLDER: LLM_PROXY_PLACEHOLDER_KEY,
        SESSION_HEADER: HERMES_ROUTER_SESSION_HEADER,
        SESSION: SESSION,
        BODY: JSON.stringify({ model: CHAIN_MODEL, messages: [{ role: 'user', content: 'contract check' }] }),
      },
    });
    expect(result.status).toBe(401);
    expect(models.seen.length).toBe(before);
  });
});
