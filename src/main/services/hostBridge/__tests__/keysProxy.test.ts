import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBridgeServers, type BridgeServers } from '../bridgeServer';
import type { KeysRequestLine, UpstreamOptions } from '../keysProxy';
import type { IntegrationKeyBinding } from '../../../../shared/types/integrationKeys';

// The pinned-TLS test's self-signed localhost certificate; it trusts nothing outside tests.
const tlsDir = path.join(__dirname, '../../inference/confidential/tinfoil/__tests__/fixtures/tls');
const cert = readFileSync(path.join(tlsDir, 'localhost-cert.pem'), 'utf8');
const key = readFileSync(path.join(tlsDir, 'localhost-key.pem'), 'utf8');

const MCP_TOKEN = 'mcp-token-for-tests';
const PLACEHOLDER = `bdk_${'A'.repeat(43)}`;
const OTHER_PLACEHOLDER = `bdk_${'B'.repeat(43)}`;
const REAL_KEY = 'sk-real-key-value';

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let upstream: https.Server;
let upstreamPort = 0;
let seen: Seen[] = [];
let respond: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let servers: BridgeServers | null = null;
let bindings: IntegrationKeyBinding[] = [];
let lines: KeysRequestLine[] = [];

beforeEach(async () => {
  seen = [];
  lines = [];
  respond = (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  upstream = https.createServer({ cert, key }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      respond(req, res);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamPort = (upstream.address() as AddressInfo).port;
  bindings = [
    { name: 'A_KEY', host: 'localhost', placement: { kind: 'bearer' }, placeholder: PLACEHOLDER, key: REAL_KEY },
    { name: 'B_KEY', host: 'localhost', placement: { kind: 'header', name: 'X-Api-Key' }, placeholder: OTHER_PLACEHOLDER, key: 'b-real' },
  ];
});

afterEach(async () => {
  await servers?.close();
  servers = null;
  await new Promise<void>((resolve) => {
    upstream.close(() => resolve());
    upstream.closeAllConnections();
  });
});

async function start(options: Partial<UpstreamOptions> = {}) {
  servers = await startBridgeServers({
    mcpToken: MCP_TOKEN,
    browserToken: 'browser-token',
    callTool: vi.fn(),
    keys: {
      bindings: () => bindings,
      onRequest: (line) => lines.push(line),
      upstream: { port: upstreamPort, ca: cert, allowDenied: true, ...options },
    },
  });
  return servers.mcpPort;
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function request(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string }
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: { host: `host.docker.internal:${port}`, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('/keys/ route (ADR 0082 §3)', () => {
  it('401 without a placeholder', async () => {
    const port = await start();
    expect((await request(port, { path: '/keys/A_KEY/v1/items' })).status).toBe(401);
    expect(seen).toEqual([]);
  });

  it('401 for an unknown placeholder', async () => {
    const port = await start();
    const reply = await request(port, { path: '/keys/A_KEY/v1/items', headers: bearer(`bdk_${'C'.repeat(43)}`) });
    expect(reply.status).toBe(401);
    expect(lines).toEqual([expect.objectContaining({ name: 'A_KEY', status: 401, refused: 'placeholder' })]);
  });

  it("401 when the path's name differs from the placeholder's binding", async () => {
    const port = await start();
    const reply = await request(port, { path: '/keys/B_KEY/v1/items', headers: bearer(PLACEHOLDER) });
    expect(reply.status).toBe(401);
    expect(seen).toEqual([]);
  });

  it('401 for a placeholder whose binding was removed', async () => {
    const port = await start();
    bindings = bindings.filter((b) => b.name !== 'A_KEY');
    expect((await request(port, { path: '/keys/A_KEY/', headers: bearer(PLACEHOLDER) })).status).toBe(401);
  });

  it('bearer: sends Authorization Bearer <key>', async () => {
    const port = await start();
    const reply = await request(port, { path: '/keys/A_KEY/v1/items', headers: { ...bearer(PLACEHOLDER), 'x-trace': 'yes' } });
    expect(reply.status).toBe(200);
    expect(reply.body.toString()).toBe('{"ok":true}');
    expect(seen[0].headers.authorization).toBe(`Bearer ${REAL_KEY}`);
    expect(seen[0].headers['x-trace']).toBe('yes');
    expect(JSON.stringify(seen[0].headers) + seen[0].url).not.toContain('bdk_');
  });

  it('header: replaces X-Api-Key', async () => {
    const port = await start();
    const reply = await request(port, { path: '/keys/B_KEY/v1', headers: { 'x-api-key': OTHER_PLACEHOLDER } });
    expect(reply.status).toBe(200);
    expect(seen[0].headers['x-api-key']).toBe('b-real');
  });

  it('query: replaces ?api_key= and keeps other params in order', async () => {
    bindings = [{ name: 'Q_KEY', host: 'localhost', placement: { kind: 'query', name: 'api_key' }, placeholder: PLACEHOLDER, key: 'q real&key' }];
    const port = await start();
    const reply = await request(port, { path: `/keys/Q_KEY/search?z=1&api_key=${PLACEHOLDER}&a=two%20words` });
    expect(reply.status).toBe(200);
    expect(seen[0].url).toBe('/search?z=1&api_key=q%20real%26key&a=two%20words');
  });

  it('sets Host to the bound host and drops hop-by-hop headers', async () => {
    const port = await start();
    const reply = await request(port, {
      method: 'POST',
      path: '/keys/A_KEY/v1/items',
      headers: {
        ...bearer(PLACEHOLDER),
        connection: 'keep-alive, x-drop-me',
        'keep-alive': 'timeout=5',
        'proxy-authorization': 'Basic abc',
        te: 'trailers',
        trailer: 'x-foo',
        upgrade: 'h2c',
        'x-drop-me': '1',
        'transfer-encoding': 'chunked',
        'content-type': 'text/plain',
      },
      body: 'hello',
    });
    expect(reply.status).toBe(200);
    const h = seen[0].headers;
    expect(h.host).toBe(`localhost:${upstreamPort}`);
    for (const name of ['keep-alive', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'x-drop-me']) {
      expect(h[name]).toBeUndefined();
    }
    expect(seen[0].body).toBe('hello');
  });

  it('forwards method, path and body', async () => {
    const port = await start();
    await request(port, {
      method: 'POST',
      path: '/keys/A_KEY/v1/items?x=1',
      headers: { ...bearer(PLACEHOLDER), 'content-type': 'application/json' },
      body: '{"name":"thing"}',
    });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/items?x=1', body: '{"name":"thing"}' });
    expect(seen[0].headers['content-type']).toBe('application/json');
  });

  it('forwards /keys/<VAR> with no path as /', async () => {
    const port = await start();
    await request(port, { path: '/keys/A_KEY?x=1', headers: bearer(PLACEHOLDER) });
    expect(seen[0].url).toBe('/?x=1');
  });

  it('streams a chunked gzip response unchanged', async () => {
    const payload = zlib.gzipSync(Buffer.from('x'.repeat(200_000)));
    respond = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
      // Several writes without a content-length: chunked on the wire.
      for (let i = 0; i < payload.length; i += 4096) res.write(payload.subarray(i, i + 4096));
      res.end();
    };
    const port = await start();
    const reply = await request(port, { path: '/keys/A_KEY/big', headers: bearer(PLACEHOLDER) });
    expect(reply.headers['content-encoding']).toBe('gzip');
    expect(reply.body.equals(payload)).toBe(true);
    expect(lines[0].bytesOut).toBe(payload.length);
  });

  it('returns a redirect without following it', async () => {
    respond = (_req, res) => res.writeHead(302, { location: 'https://elsewhere.example.com/x' }).end();
    const port = await start();
    const reply = await request(port, { path: '/keys/A_KEY/old', headers: bearer(PLACEHOLDER) });
    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBe('https://elsewhere.example.com/x');
    expect(seen).toHaveLength(1);
  });

  it('refuses a denied address with 502', async () => {
    const port = await start({ allowDenied: false });
    const reply = await request(port, { path: '/keys/A_KEY/v1', headers: bearer(PLACEHOLDER) });
    expect(reply.status).toBe(502);
    expect(JSON.parse(reply.body.toString())).toEqual({ error: 'upstream address not allowed' });
    expect(seen).toEqual([]);
    expect(lines).toEqual([expect.objectContaining({ status: 502, refused: 'address' })]);
  });

  it('answers 502 when the upstream refuses the connection', async () => {
    const port = await start({ port: 1 });
    const reply = await request(port, { path: '/keys/A_KEY/v1', headers: bearer(PLACEHOLDER) });
    expect(reply.status).toBe(502);
    expect(lines[0]).toMatchObject({ status: 502, refused: 'upstream' });
  });

  it("the general bridge token doesn't open /keys", async () => {
    const port = await start();
    expect((await request(port, { path: '/keys/A_KEY/v1', headers: bearer(MCP_TOKEN) })).status).toBe(401);
  });

  it("a placeholder doesn't open /mcp", async () => {
    const port = await start();
    const reply = await request(port, {
      method: 'POST',
      path: '/mcp',
      headers: { ...bearer(PLACEHOLDER), 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    expect(reply.status).toBe(401);
  });

  it('refuses a web page and a foreign Host like the other routes', async () => {
    const port = await start();
    expect((await request(port, { path: '/keys/A_KEY/v1', headers: { ...bearer(PLACEHOLDER), origin: 'https://evil.example' } })).status).toBe(403);
    expect((await request(port, { path: '/keys/A_KEY/v1', headers: { ...bearer(PLACEHOLDER), host: 'evil.example' } })).status).toBe(421);
    expect(seen).toEqual([]);
  });

  it('onRequest gets a line with name, host, method, status, byte counts and nothing else', async () => {
    const port = await start();
    await request(port, { method: 'POST', path: '/keys/A_KEY/secret/path?q=hidden', headers: bearer(PLACEHOLDER), body: 'abc' });
    expect(lines).toEqual([{ name: 'A_KEY', host: 'localhost', method: 'POST', status: 200, bytesIn: 3, bytesOut: 11 }]);
  });

  it('logs a refused name only when it could be a variable name (review finding 2)', async () => {
    const port = await start();
    await request(port, { path: `/keys/${PLACEHOLDER}/v1?q=secret`, headers: bearer(PLACEHOLDER) });
    await request(port, { path: '/keys/lower-case/v1' });
    await request(port, { path: `/keys/${'A'.repeat(65)}/v1` });
    await request(port, { path: '/keys/OTHER_KEY/v1' });
    expect(lines.map((line) => line.name)).toEqual(['', '', '', 'OTHER_KEY']);
    expect(JSON.stringify(lines)).not.toContain('bdk_');
  });

  it('answers 502 with a line when the key cannot go in a header (review finding 4)', async () => {
    bindings = [{ ...bindings[0], key: 'bad\nkey' }];
    const port = await start();
    const reply = await request(port, { path: '/keys/A_KEY/v1', headers: bearer(PLACEHOLDER) });
    expect(reply.status).toBe(502);
    expect(lines).toEqual([expect.objectContaining({ name: 'A_KEY', status: 502, refused: 'upstream' })]);
  });

  describe('a caller that closes early (review item 2)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Opens a request and resolves once the upstream has it; the caller's request is returned to destroy. */
    function openRequest(port: number, path: string): Promise<{ caller: http.ClientRequest; upstreamGone: Promise<void> }> {
      return new Promise((resolve) => {
        const caller = http.request({
          host: '127.0.0.1',
          port,
          path,
          headers: { host: `host.docker.internal:${port}`, ...bearer(PLACEHOLDER) },
        });
        caller.on('error', () => undefined);
        caller.end();
        upstream.once('request', (req: http.IncomingMessage) => {
          const upstreamGone = new Promise<void>((done) => req.socket.once('close', () => done()));
          resolve({ caller, upstreamGone });
        });
      });
    }

    it('aborts the upstream request when the caller closes before the reply', async () => {
      respond = () => undefined; // never answers
      const port = await start();
      // Frozen clocks: the upstream can only close because the caller did, not on its idle timeout.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { caller, upstreamGone } = await openRequest(port, '/keys/A_KEY/slow');
      caller.destroy();
      await upstreamGone;
      await vi.waitUntil(() => lines.length === 1, { interval: 0 });
      expect(lines).toEqual([expect.objectContaining({ name: 'A_KEY', status: 499, refused: 'client' })]);
    });

    it('aborts the upstream response when the caller closes mid-stream', async () => {
      let upstreamRes: http.ServerResponse | null = null;
      respond = (_req, res) => {
        upstreamRes = res;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('first chunk');
      };
      const port = await start();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { caller, upstreamGone } = await openRequest(port, '/keys/A_KEY/stream');
      await new Promise<void>((resolve) => caller.once('response', (res) => res.once('data', () => resolve())));
      caller.destroy();
      await upstreamGone;
      expect(upstreamRes).not.toBeNull();
      await vi.waitUntil(() => lines.length === 1, { interval: 0 });
      expect(lines[0]).toMatchObject({ name: 'A_KEY', status: 200, refused: 'client' });
    });
  });
});
