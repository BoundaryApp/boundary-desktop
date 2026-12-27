import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import type { ServiceCall } from '../networkMessages';
import { checkAgentRequest, readLimitedBody } from '../../../../../src/main/services/hostBridge/requestGuard';
import { startServiceListener, type ServiceListener } from '../serviceListener';
import type { AgentRequestGuard } from '../circlesHost';
import type { ServiceForward } from '../../shared';

const READ = 'read-token-for-the-listener-test';
const WRITE = 'write-token-for-the-listener-test';
const guard: AgentRequestGuard = { check: checkAgentRequest, readBody: readLimitedBody };
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} });

let listener: ServiceListener | null = null;

afterEach(async () => {
  await listener?.close();
  listener = null;
});

async function start(
  call: (request: ServiceCall, signal: AbortSignal) => Promise<Response>,
  withGuard = guard,
  extra: { forward?: ServiceForward; slug?: string; circle?: string; log?: (message: string, data: Record<string, unknown>) => void } = {}
) {
  const spy = vi.fn(call);
  listener = await startServiceListener({
    ...extra,
    guard: withGuard,
    port: 0,
    tokens: { read: READ, write: WRITE },
    service: 'twenty.main',
    describe: () => ({ provider: 'Ada', service: 'Twenty' }),
    call: spy,
  });
  return { spy, url: `http://127.0.0.1:${listener.port}` };
}

const post = (url: string, init: { token?: string; body?: string; path?: string; headers?: Record<string, string> } = {}) =>
  fetch(`${url}${init.path ?? '/mcp'}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(init.token === undefined ? { Authorization: `Bearer ${READ}` } : init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      ...init.headers,
    },
    body: init.body ?? INIT,
  });

const ok = () => Promise.resolve(new Response('{"jsonrpc":"2.0","id":7,"result":{}}', { status: 200, headers: { 'content-type': 'application/json' } }));

describe('startServiceListener', () => {
  it('sends a read-token call at the read level with the path, Accept and body', async () => {
    const { spy, url } = await start(ok);
    const response = await post(url, { path: '/mcp?mode=meta' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
    expect(spy.mock.calls[0]![0]).toEqual({
      service: 'twenty.main',
      level: 'read',
      method: 'POST',
      path: '/mcp?mode=meta',
      accept: 'application/json, text/event-stream',
      body: INIT,
    });
  });

  it('takes a call to its root, where the stack registers the endpoint, and sends it on as /mcp', async () => {
    const { spy, url } = await start(ok);
    expect((await post(url, { path: '/?mode=meta' })).status).toBe(200);
    expect((await post(url, { path: '?mode=meta' })).status).toBe(200);
    expect(spy.mock.calls.map(([call]) => call.path)).toEqual(['/mcp?mode=meta', '/mcp?mode=meta']);
  });

  it('answers any other path with 404 and calls nobody', async () => {
    const { spy, url } = await start(ok);
    for (const path of ['/other', '/mcp/extra', '/mcpx?mode=meta']) expect((await post(url, { path })).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it('sends a write-token call at the write level', async () => {
    const { spy, url } = await start(ok);
    await post(url, { token: WRITE });
    expect(spy.mock.calls[0]![0].level).toBe('write');
  });

  it('streams an event-stream reply through', async () => {
    const { url } = await start(() =>
      Promise.resolve(new Response('event: message\ndata: {}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    );
    const response = await post(url);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await response.text()).toBe('event: message\ndata: {}\n\n');
  });

  it.each([
    ['no token', { token: '' }, 401],
    ['a wrong token', { token: 'nope' }, 401],
    ['a web page', { headers: { Origin: 'https://example.com' } }, 403],
    ['another path', { path: '/graphql' }, 404],
  ])('refuses %s without calling the provider', async (_name, init, status) => {
    const { spy, url } = await start(ok);
    const response = await post(url, init);
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect((await response.json()).error.message).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers a GET with 405, which the MCP client takes as no event stream', async () => {
    const { spy, url } = await start(ok);
    const response = await fetch(`${url}/mcp`, { headers: { Authorization: `Bearer ${READ}` } });
    expect(response.status).toBe(405);
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses a body over 1 MB and one that isn’t JSON', async () => {
    const { spy, url } = await start(ok);
    expect((await post(url, { body: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);
    expect((await post(url, { body: 'not json' })).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  // The client is still uploading when the 413 is ready. Closing before the body is read makes
  // the client's next write fail with ECONNRESET instead of reading the answer.
  it('reads an oversized body before answering 413, so the client gets the answer, not a reset', async () => {
    const { spy } = await start(ok);
    const size = 1024 * 1024 + 1;
    const socket = net.connect(listener!.port, '127.0.0.1');
    const received: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    const closed = new Promise<Error | null>((resolve) => {
      socket.on('error', (error) => resolve(error));
      socket.on('close', () => resolve(null));
    });
    const write = (data: string | Buffer) =>
      new Promise<void>((resolve, reject) => socket.write(data, (error) => (error ? reject(error) : resolve())));
    await write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${listener!.port}\r\nAuthorization: Bearer ${READ}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${size}\r\n\r\n`
    );
    const chunk = Buffer.alloc(16 * 1024, 'x');
    let sent = 0;
    let writeError: unknown = null;
    try {
      while (sent < size) {
        const part = chunk.subarray(0, Math.min(chunk.length, size - sent));
        await write(part);
        sent += part.length;
        // Let the server's reply and close land between writes, as they do on a slow runner.
        await new Promise((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      writeError = error;
    }
    socket.end();
    expect(await closed).toBeNull();
    expect(writeError).toBeNull();
    expect(Buffer.concat(received).toString('latin1')).toMatch(/^HTTP\/1\.1 413 /);
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers 413 to an oversized body sent without a declared length', async () => {
    const { spy } = await start(ok);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: listener!.port, method: 'POST', path: '/mcp', headers: { Authorization: `Bearer ${READ}` } },
        (res) => resolve(res.resume().statusCode)
      );
      req.on('error', reject);
      // Writing before end() makes Node send the body chunked, with no Content-Length.
      req.write(Buffer.alloc(4 * 1024 * 1024, 'x'));
      req.end();
    });
    expect(status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it('cuts off a declared length too large to read and drop, without calling the provider', async () => {
    const { spy } = await start(ok);
    const socket = net.connect(listener!.port, '127.0.0.1');
    const closed = new Promise<void>((resolve) => {
      socket.on('error', () => undefined);
      socket.on('close', () => resolve());
    });
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${listener!.port}\r\nAuthorization: Bearer ${READ}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${100 * 1024 * 1024}\r\n\r\n`
    );
    await closed;
    expect(spy).not.toHaveBeenCalled();
  });

  it('says the provider is offline, naming them, as a JSON-RPC error for the request', async () => {
    const { url } = await start(() => Promise.reject(new Error('The provider is not connected.')));
    const response = await post(url);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.id).toBe(7);
    expect(body.error.message).toMatch(/^Ada’s Mac is offline/);
    expect(body.error.message).toContain('Twenty');
  });

  it('logs the first unreachable call with its slug and Circle, then at most one line a minute with a count', async () => {
    // Only Date is faked: the calls go over real sockets.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
      const log = vi.fn();
      const { url } = await start(() => Promise.reject(new Error('The provider is not connected.')), guard, {
        log,
        slug: 'ada-family',
        circle: 'c'.repeat(64),
      });
      const unreachable = () => log.mock.calls.filter(([message]) => message === 'shared service unreachable').map(([, data]) => data);
      await post(url);
      expect(unreachable()).toEqual([
        { service: 'twenty.main', slug: 'ada-family', circle: 'cccccccc', level: 'read', ms: expect.any(Number), count: 1 },
      ]);
      vi.setSystemTime(new Date('2026-12-05T10:00:20Z'));
      await post(url);
      vi.setSystemTime(new Date('2026-12-05T10:00:40Z'));
      await post(url);
      expect(unreachable()).toHaveLength(1);
      vi.setSystemTime(new Date('2026-12-05T10:01:00Z'));
      await post(url);
      expect(unreachable()).toHaveLength(2);
      expect(unreachable()[1]).toMatchObject({ slug: 'ada-family', count: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes the gateway’s refusal on with the provider’s name', async () => {
    const { url } = await start(() =>
      Promise.resolve(Response.json({ error: { message: 'You can look things up here but not make changes.' } }, { status: 403 }))
    );
    const response = await post(url, { token: WRITE });
    expect(response.status).toBe(403);
    expect((await response.json()).error.message).toBe('Ada’s Twenty: You can look things up here but not make changes.');
  });

  it('cancels the call when the client hangs up', async () => {
    let called!: (signal: AbortSignal) => void;
    const reached = new Promise<AbortSignal>((resolve) => (called = resolve));
    const { url } = await start((_request, signal) => {
      called(signal);
      return new Promise<Response>(() => undefined);
    });
    const pending = post(url).catch((): null => null);
    const signal = await reached;
    await listener!.close();
    listener = null;
    await pending;
    expect(signal.aborted).toBe(true);
  });

  it("refuses with the guard's status and reason", async () => {
    const { spy, url } = await start(ok, { ...guard, check: () => ({ status: 403, reason: 'nope' }) });
    const response = await post(url);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: 'nope' } });
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects with EADDRINUSE when the kept port is taken', async () => {
    await start(ok);
    await expect(
      startServiceListener({
        guard,
        port: listener!.port,
        tokens: { read: READ, write: WRITE },
        service: 'twenty.main',
        describe: () => ({ provider: 'Ada', service: 'Twenty' }),
        call: ok,
      })
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('passes no request header on under Twenty’s rules', async () => {
    const { spy, url } = await start(ok);
    await post(url, { headers: { 'Mcp-Session-Id': 's1' } });
    expect(spy.mock.calls[0]![0]).not.toHaveProperty('headers');
  });

  describe('under a session-keeping server’s rules (Actual)', () => {
    const SESSION = 'listener-session-secret';
    const ACTUAL: ServiceForward = {
      methods: ['POST', 'GET', 'DELETE'],
      path: '',
      query: [],
      headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] },
    };
    const withSession = (status = 200, body: string | null = '{}') => () =>
      Promise.resolve(
        new Response(body, {
          status,
          headers: { 'content-type': 'application/json', 'mcp-session-id': SESSION, 'x-other': 'dropped' },
        })
      );

    it('passes the session header on and back, and no other', async () => {
      const { spy, url } = await start(withSession(), guard, { forward: ACTUAL });
      const response = await post(url, { headers: { 'Mcp-Session-Id': SESSION, 'X-Other': '1' } });
      expect(response.headers.get('mcp-session-id')).toBe(SESSION);
      expect(response.headers.get('x-other')).toBeNull();
      expect(spy.mock.calls[0]![0].headers).toEqual({ 'mcp-session-id': SESSION });
    });

    it('sends a GET on with no body and streams its reply', async () => {
      const { spy, url } = await start(
        () => Promise.resolve(new Response(': ping\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })),
        guard,
        { forward: ACTUAL }
      );
      const response = await fetch(`${url}/mcp`, {
        headers: { Authorization: `Bearer ${READ}`, Accept: 'text/event-stream', 'Mcp-Session-Id': SESSION },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(': ping\n\n');
      expect(spy.mock.calls[0]![0]).toEqual({
        service: 'twenty.main',
        level: 'read',
        method: 'GET',
        path: '/mcp',
        accept: 'text/event-stream',
        headers: { 'mcp-session-id': SESSION },
      });
    });

    it('sends a DELETE on', async () => {
      const { spy, url } = await start(withSession(200, null), guard, { forward: ACTUAL });
      const response = await fetch(`${url}/mcp`, { method: 'DELETE', headers: { Authorization: `Bearer ${WRITE}`, 'Mcp-Session-Id': SESSION } });
      expect(response.status).toBe(200);
      expect(spy.mock.calls[0]![0]).toMatchObject({ method: 'DELETE', level: 'write' });
      expect(spy.mock.calls[0]![0]).not.toHaveProperty('body');
    });

    it('answers a method the rules don’t name with 405 and the ones they do', async () => {
      const { spy, url } = await start(ok, guard, { forward: ACTUAL });
      const response = await fetch(`${url}/mcp`, { method: 'PUT', headers: { Authorization: `Bearer ${READ}` }, body: '{}' });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST, GET, DELETE');
      expect(spy).not.toHaveBeenCalled();
    });

    it('keeps an unknown session’s 404 status, so the client starts a new session', async () => {
      const { url } = await start(withSession(404, 'Session not found'), guard, { forward: ACTUAL });
      const response = await post(url, { headers: { 'Mcp-Session-Id': 'gone' } });
      expect(response.status).toBe(404);
    });

    it('cancels the provider’s reply when it can’t write the reply head', async () => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({ cancel: () => void (cancelled = true) });
      const reply = new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      // A content type fetch's Headers takes but Node's writeHead refuses.
      Object.defineProperty(reply, 'headers', { value: { get: (name: string) => (name === 'content-type' ? 'text/plain\x01' : null) } });
      const { url } = await start(() => Promise.resolve(reply), guard, { forward: ACTUAL });
      const response = await fetch(`${url}/mcp`, { headers: { Authorization: `Bearer ${READ}` } });
      expect(response.status).toBe(500);
      await response.text();
      expect(cancelled).toBe(true);
    });

    it('never logs a session id', async () => {
      const log = vi.fn();
      const { url } = await start(withSession(), guard, { forward: ACTUAL, log });
      const response = await post(url, { headers: { 'Mcp-Session-Id': SESSION } });
      await response.text();
      await new Promise((resolve) => setImmediate(resolve));
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain(SESSION);
    });
  });
});
