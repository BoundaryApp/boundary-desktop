import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { bearerToken, checkBridgeRequest, checkBrowserRequest, hostAllowed, queryToken, readLimitedBody, tokenMatches } from '../requestGuard';

const PORT = 47123;
const TOKEN = 'secret-token-abc';

function headers(extra: Record<string, string | undefined> = {}) {
  return { host: `host.docker.internal:${PORT}`, authorization: `Bearer ${TOKEN}`, ...extra };
}

describe('checkBridgeRequest', () => {
  it('passes the container alias and loopback with the right token', () => {
    expect(checkBridgeRequest(headers(), { port: PORT, token: TOKEN })).toBeNull();
    expect(checkBridgeRequest(headers({ host: `127.0.0.1:${PORT}` }), { port: PORT, token: TOKEN })).toBeNull();
    expect(checkBridgeRequest(headers({ host: `localhost:${PORT}` }), { port: PORT, token: TOKEN })).toBeNull();
  });

  it('refuses anything carrying an Origin header, even with a valid token', () => {
    expect(checkBridgeRequest(headers({ origin: 'https://evil.example' }), { port: PORT, token: TOKEN })).toEqual({
      status: 403,
      reason: expect.any(String),
    });
    expect(checkBridgeRequest(headers({ origin: 'null' }), { port: PORT, token: TOKEN })?.status).toBe(403);
  });

  it('refuses a foreign Host (DNS rebinding) and a Host on another port', () => {
    expect(checkBridgeRequest(headers({ host: `rebind.evil.example:${PORT}` }), { port: PORT, token: TOKEN })?.status).toBe(421);
    expect(checkBridgeRequest(headers({ host: 'host.docker.internal:1' }), { port: PORT, token: TOKEN })?.status).toBe(421);
    expect(checkBridgeRequest(headers({ host: 'host.docker.internal' }), { port: PORT, token: TOKEN })?.status).toBe(421);
    expect(checkBridgeRequest(headers({ host: undefined }), { port: PORT, token: TOKEN })?.status).toBe(421);
  });

  it('refuses a missing, wrong or malformed token', () => {
    expect(checkBridgeRequest(headers({ authorization: undefined }), { port: PORT, token: TOKEN })?.status).toBe(401);
    expect(checkBridgeRequest(headers({ authorization: 'Bearer nope' }), { port: PORT, token: TOKEN })?.status).toBe(401);
    expect(checkBridgeRequest(headers({ authorization: TOKEN }), { port: PORT, token: TOKEN })?.status).toBe(401);
    expect(checkBridgeRequest(headers({ authorization: `Basic ${TOKEN}` }), { port: PORT, token: TOKEN })?.status).toBe(401);
  });

  it('never accepts an empty expected token', () => {
    expect(checkBridgeRequest(headers({ authorization: 'Bearer ' }), { port: PORT, token: '' })?.status).toBe(401);
  });
});

describe('helpers', () => {
  it('reads a bearer token case-insensitively and rejects extra words', () => {
    expect(bearerToken({ authorization: 'bearer abc' })).toBe('abc');
    expect(bearerToken({ authorization: 'Bearer abc def' })).toBeUndefined();
  });

  it('compares tokens of different lengths without throwing', () => {
    expect(tokenMatches('a', 'a-much-longer-token')).toBe(false);
    expect(tokenMatches('same', 'same')).toBe(true);
  });

  it('matches Host case-insensitively', () => {
    expect(hostAllowed(`HOST.DOCKER.INTERNAL:${PORT}`, PORT)).toBe(true);
  });
});

describe('query token', () => {
  it('is read from ?token=', () => {
    expect(queryToken('/devtools/browser/boundary?token=abc%2Bd')).toBe('abc+d');
    expect(queryToken('/devtools/browser/boundary')).toBeUndefined();
  });

  it('is not accepted by checkBridgeRequest, which reads the bearer header only', () => {
    const headers = { host: `host.docker.internal:${PORT}` };
    expect(checkBridgeRequest(headers, { port: PORT, token: TOKEN })?.status).toBe(401);
  });
});

describe('checkBrowserRequest', () => {
  const PORT = 4321;
  const head = (extra: Record<string, string | undefined> = {}) => ({ host: `host.docker.internal:${PORT}`, ...extra });
  const check = (url: string, extra: Record<string, string | undefined> = {}) =>
    checkBrowserRequest(head(extra), { port: PORT, url, agentToken: 'agent-tok', credentialTokens: ['cred-now', 'cred-before'] });

  it('picks the client by token, each on its own path', () => {
    expect(check('/devtools/browser/boundary?token=agent-tok')).toEqual({ role: 'agent' });
    expect(check('/devtools/browser/credentials?token=cred-now')).toEqual({ role: 'credentials' });
    // The previous token still works during a rotation's grace.
    expect(check('/devtools/browser/credentials?token=cred-before')).toEqual({ role: 'credentials' });
    expect(check('/devtools/browser/credentials', { authorization: 'Bearer cred-now' })).toEqual({ role: 'credentials' });
  });

  it('refuses a token on the other client\'s path, an unknown token, and web pages', () => {
    expect(check('/devtools/browser/credentials?token=agent-tok')).toMatchObject({ status: 401 });
    expect(check('/devtools/browser/boundary?token=cred-now')).toMatchObject({ status: 401 });
    expect(check('/devtools/browser/credentials?token=nope')).toMatchObject({ status: 401 });
    expect(check('/devtools/browser/credentials?token=cred-now', { origin: 'https://evil.example' })).toMatchObject({ status: 403 });
    expect(check('/devtools/browser/credentials?token=cred-now', { host: 'evil.example:4321' })).toMatchObject({ status: 421 });
  });
});

describe('readLimitedBody', () => {
  const LIMIT = 1024;
  let server: http.Server | null = null;

  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = null;
  });

  /** A server that reads one body with LIMIT and answers 413 or 200, and a chunked request to it. */
  async function open(waitFor = 1) {
    let arrived: () => void;
    /** Resolves once the server has read `waitFor` bytes. */
    const received = new Promise<void>((resolve) => (arrived = resolve));
    let read: (body: Promise<Buffer | null>) => void;
    const body = new Promise<Buffer | null>((resolve) => (read = resolve));
    body.catch((): void => undefined);
    server = http.createServer((req, res) => {
      const reading = readLimitedBody(req, LIMIT);
      read(reading);
      let seen = 0;
      req.on('data', (chunk: Buffer) => {
        seen += chunk.length;
        if (seen >= waitFor) arrived();
      });
      reading.then(
        (raw) => res.writeHead(raw === null ? 413 : 200).end(),
        (): void => undefined
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const client = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST' });
    const status = new Promise<number | 'dropped'>((resolve) => {
      client.on('response', (res) => resolve(res.resume().statusCode ?? 0));
      client.on('error', () => resolve('dropped'));
    });
    return { client, received, body, status };
  }

  it('returns a body of exactly the limit', async () => {
    const { client, body, status } = await open();
    client.end(Buffer.alloc(LIMIT, 'a'));
    expect(await body).toEqual(Buffer.alloc(LIMIT, 'a'));
    expect(await status).toBe(200);
  });

  it('reads and drops an oversized body up to eight times the limit, so the answer arrives', async () => {
    const { client, body, status } = await open();
    client.end(Buffer.alloc(8 * LIMIT, 'a'));
    expect(await body).toBeNull();
    expect(await status).toBe(413);
  });

  it('drops the request past eight times the limit, though the client is still sending', async () => {
    const { client, body, status } = await open();
    client.write(Buffer.alloc(8 * LIMIT + 1, 'a'));
    expect(await body).toBeNull();
    expect(await status).toBe('dropped');
  });

  it('settles when the client goes away while the rest is being dropped', async () => {
    const { client, received, body } = await open(2 * LIMIT);
    client.write(Buffer.alloc(2 * LIMIT, 'a'));
    await received;
    client.destroy();
    expect(await body).toBeNull();
  });

  it('rejects when the client goes away before the limit', async () => {
    const { client, received, body } = await open();
    client.write('a');
    await received;
    client.destroy();
    await expect(body).rejects.toThrow('aborted');
  });
});
