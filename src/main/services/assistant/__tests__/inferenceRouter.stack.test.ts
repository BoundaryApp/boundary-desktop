/**
 * Stack contract: a request through llm-proxy's chat route to Boundary's inference router (ADR
 * 0033, circles plan phase 2). Runs only under `bun run test:stack`.
 *
 * The live llm-proxy is left alone: pushing the router into it would replace the key Boundary
 * pushed, which a test can't read back. Instead a throwaway container of the stack's own
 * llm-proxy image joins the stack's network with the same `host.docker.internal` mapping, and
 * Boundary's `pushLlmProxyUpstream` points its chat route at a router on this Mac, the URL
 * `inferenceRouterProxyUrl` gives. The router serves a two-entry chain of fake model servers on
 * this Mac: the first answers 503, the second streams a reply.
 *
 * A request then goes from the Hermes container to the throwaway proxy, the way Hermes sends it:
 * the placeholder key and the session header. It checks that the proxy replaces the key with the
 * pushed token (the router refuses anything else), forwards the session header, streams the
 * fallback's reply back with the router's served-entry header, and serves `/v1/models` with the
 * chain's context length. The container is removed afterwards.
 */
import { execFileSync } from 'node:child_process';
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
import { LLM_PROXY_PLACEHOLDER_KEY, pushLlmProxyUpstream, readLlmProxyStatus } from '../llmProxyAdmin';
import { probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';

const probe = await probeStack();

const SESSION = `stack-router-${randomBytes(4).toString('hex')}`;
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
    print(json.dumps({"status": error.code, "headers": {}, "body": error.read().decode()[:500]}))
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

/** Fake model servers on this Mac: `/first/v1` answers 503, `/second/v1` streams a reply. */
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

function docker(target: StackTarget, args: string[]): string {
  return execFileSync(target.docker, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
}

/** The running llm-proxy of the stack under test, found the way the harness finds Hermes. */
function liveProxyContainer(target: StackTarget): string | null {
  const names = docker(target, [
    'ps',
    '--filter', 'label=com.docker.compose.service=llm-proxy',
    '--filter', `label=com.docker.compose.project.working_dir=${target.root}`,
    '--format', '{{.Names}}',
  ]);
  return names.split('\n').map((name) => name.trim()).find(Boolean) ?? null;
}

describe.skipIf(!probe.ok)(`llm-proxy to the inference router${skipNote(probe)}`, () => {
  const target = probe.ok ? probe.target : (null as unknown as StackTarget);
  const containerName = `boundary-stack-router-${randomBytes(4).toString('hex')}`;
  const adminToken = randomBytes(24).toString('hex');
  const routerToken = randomBytes(24).toString('hex');
  const served: RouterServed[] = [];
  let models: Awaited<ReturnType<typeof startFakeModels>>;
  let router: ChainRouter;
  let started = false;

  const request = (path: string, body?: unknown, session?: string): Promise<RequestResult> =>
    pythonJsonInHermes<RequestResult>(target, REQUEST_PROGRAM, {
      env: {
        URL: `http://${containerName}:4000${path}`,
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
    router = await startChainRouter({
      token: routerToken,
      getChain: () => chain,
      onServed: (record) => served.push(record),
    });

    const live = liveProxyContainer(target);
    if (!live) throw new Error(`no running llm-proxy for ${target.root}`);
    const image = docker(target, ['inspect', '-f', '{{.Config.Image}}', live]);
    const network = docker(target, ['inspect', '-f', '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}', live])
      .split(/\s+/)
      .find(Boolean);
    if (!network) throw new Error(`${live} is on no network`);
    docker(target, [
      'run', '-d', '--rm',
      '--name', containerName,
      '--network', network,
      '--add-host', 'host.docker.internal:host-gateway',
      '-e', `LLM_PROXY_ADMIN_TOKEN=${adminToken}`,
      '-e', 'LLM_PROXY_AWAIT_PUSH=chat,lightrag',
      '-e', 'LLM_PROXY_PORT=4000',
      '-e', 'LLM_PROXY_ADMIN_PORT=4001',
      '-e', 'LLM_PROXY_MODEL_DEFAULTS_FILE=',
      '-p', '127.0.0.1::4001',
      image,
    ]);
    started = true;
    const published = docker(target, ['port', containerName, '4001/tcp']).split('\n')[0] ?? '';
    const adminPort = Number(published.split(':').at(-1));
    if (!Number.isInteger(adminPort) || adminPort <= 0) throw new Error(`no admin port published: ${published}`);
    const admin = { baseUrl: `http://127.0.0.1:${adminPort}`, token: adminToken };

    // The proxy takes a moment to listen; the admin status is the first thing Boundary reads.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const status = await readLlmProxyStatus(admin).catch((): null => null);
      if (status?.ok) break;
      if (Date.now() > deadline) throw new Error('the throwaway llm-proxy never answered its admin API');
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
    const pushed = await pushLlmProxyUpstream(admin, { url: inferenceRouterProxyUrl(router.port), apiKey: routerToken });
    expect(pushed).toMatchObject({ ok: true });
  });

  afterAll(async () => {
    if (started) {
      try {
        docker(target, ['rm', '-f', containerName]);
      } catch {
        // --rm may already have removed it.
      }
    }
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
