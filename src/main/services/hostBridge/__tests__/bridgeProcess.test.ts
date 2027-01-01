import http from 'node:http';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** The real bridge entry on loopback ports, with a fake parent port standing in for main. */

const MCP_TOKEN = 'mcp-token-for-tests';
const posted: Array<Record<string, unknown>> = [];
const parentPort = Object.assign(new EventEmitter(), {
  postMessage: (m: Record<string, unknown>) => posted.push(m),
});

function send(
  port: number,
  method: string,
  body?: unknown,
  session?: string,
  { path = '/mcp', token = MCP_TOKEN }: { path?: string; token?: string } = {}
): Promise<{ status: number; session?: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        // A new connection per request. The global agent keeps sockets alive, so a request sent
        // right after stop could reuse a socket the bridge has closed and fail with ECONNRESET
        // or "socket hang up" instead of reaching the closed listener.
        agent: false,
        headers: {
          host: `host.docker.internal:${port}`,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(session ? { 'mcp-session-id': session } : {}),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, session: res.headers['mcp-session-id'] as string | undefined, body })
        );
      }
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** Polls the real sockets' effects; fails naming the condition if it doesn't hold within 2 s. */
const waitFor = async (pred: () => boolean) => {
  for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!pred()) throw new Error(`Timed out waiting for ${pred.toString()}`);
};

const clientCounts = () => posted.filter((m) => m.type === 'hermes-clients').map((m) => m.count);

describe('bridge process', () => {
  const realExit = process.exit;
  let mcpPort = 0;
  let exits = 0;

  beforeAll(async () => {
    (process as unknown as { parentPort: unknown }).parentPort = parentPort;
    // Keep the bridge's own exit from ending the test worker.
    (process as unknown as { exit: unknown }).exit = () => {
      exits += 1;
    };
    await import('../bridgeProcess');
  });

  // Each test gets its own start of the bridge, since one test stops it and the rest need it up.
  beforeEach(async () => {
    posted.length = 0;
    exits = 0;
    parentPort.emit('message', { data: { type: 'calendar-tokens', tokens: {} } });
    parentPort.emit('message', {
      data: {
        type: 'start',
        mcpToken: MCP_TOKEN,
        browserToken: 'browser-token',
        mcpPort: 0,
        browserPort: 0,
        browser: { enabled: false },
        listing: { offerCalendarSetup: false, providerSignup: false, hostRun: false, stepPlans: false },
        sessionIdleMs: 60_000,
      },
    });
    await waitFor(() => posted.some((m) => m.type === 'ready'));
    mcpPort = (posted.find((m) => m.type === 'ready') as { mcpPort: number }).mcpPort;
  });

  afterEach(async () => {
    if (!posted.some((m) => m.type === 'stopped')) {
      parentPort.emit('message', { data: { type: 'stop' } });
      await waitFor(() => posted.some((m) => m.type === 'stopped'));
    }
    // The bridge exits on the turn after it stops; wait for that while the stub is in place.
    await waitFor(() => exits > 0);
  });

  afterAll(() => {
    (process as unknown as { exit: unknown }).exit = realExit;
  });

  it('counts one Hermes process that re-initializes three times as one client', async () => {
    for (let i = 0; i < 3; i++) {
      const init = await send(mcpPort, 'POST', {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hermes', version: '1' } },
      });
      expect(init.status).toBe(200);
      await send(mcpPort, 'POST', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, init.session);
      await waitFor(() => clientCounts().length === 2 * i + 1);
      if (i === 2) break;
      // Hermes ends the old session before it reconnects.
      expect((await send(mcpPort, 'DELETE', undefined, init.session)).status).toBe(200);
      await waitFor(() => clientCounts().length === 2 * i + 2);
    }
    expect(clientCounts()).toEqual([1, 0, 1, 0, 1]);
  });

  it('forwards calendar listings and calls to main with the agent its token belongs to', async () => {
    const asWork = { path: '/calendar', token: 'calendar-token-work' };
    // No calendar tokens yet: refused.
    expect((await send(mcpPort, 'POST', { jsonrpc: '2.0', id: 5, method: 'ping' }, undefined, asWork)).status).toBe(401);
    parentPort.emit('message', { data: { type: 'calendar-tokens', tokens: { 'calendar-token-work': 'work' } } });

    const list = send(mcpPort, 'POST', { jsonrpc: '2.0', id: 6, method: 'tools/list' }, undefined, asWork);
    await waitFor(() => posted.some((m) => m.type === 'calendar-tool-list'));
    const listRequest = posted.find((m) => m.type === 'calendar-tool-list') as { id: number; agent: string };
    expect(listRequest.agent).toBe('work');
    const tool = { name: 'caldav_list_calendars', title: 't', description: 'd', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } };
    parentPort.emit('message', { data: { type: 'calendar-tool-list-result', id: listRequest.id, tools: [tool] } });
    expect(JSON.parse((await list).body).result.tools).toEqual([tool]);

    const call = send(mcpPort, 'POST', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'caldav_list_calendars', arguments: {} } }, undefined, asWork);
    await waitFor(() => posted.some((m) => m.type === 'calendar-tool-call'));
    const callRequest = posted.find((m) => m.type === 'calendar-tool-call') as { id: number; agent: string; name: string };
    expect(callRequest).toMatchObject({ agent: 'work', name: 'caldav_list_calendars', args: {} });
    parentPort.emit('message', { data: { type: 'tool-result', id: callRequest.id, result: { content: [{ type: 'text', text: 'listed' }] } } });
    expect(JSON.parse((await call).body).result.content[0].text).toBe('listed');

    // The map is replaced whole: a dropped token stops working at once.
    parentPort.emit('message', { data: { type: 'calendar-tokens', tokens: {} } });
    expect((await send(mcpPort, 'POST', { jsonrpc: '2.0', id: 8, method: 'ping' }, undefined, asWork)).status).toBe(401);
  });

  it('on stop, answers a call in flight with the reason and stops listening', async () => {
    const call = send(mcpPort, 'POST', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'clipboard_read', arguments: {} },
    });
    await waitFor(() => posted.some((m) => m.type === 'tool-call'));
    parentPort.emit('message', { data: { type: 'stop', reason: 'Computer access is stopped.' } });
    const reply = await call;
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body).result).toEqual({
      content: [{ type: 'text', text: 'Computer access is stopped.' }],
      isError: true,
    });
    await waitFor(() => posted.some((m) => m.type === 'stopped'));
    await expect(send(mcpPort, 'POST', { jsonrpc: '2.0', id: 4, method: 'ping' })).rejects.toThrow(/ECONNREFUSED/);
  });
});
