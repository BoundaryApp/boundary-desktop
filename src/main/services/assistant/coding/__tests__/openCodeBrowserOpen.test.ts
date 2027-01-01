import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenCodeClient } from '../openCodeClient';
import { openTaskInOpenCode, PAGE_TIMEOUT_MS } from '../openCodeBrowserOpen';

const log = vi.hoisted(() => vi.fn());
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: log }));
vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }));

const BASE = 'http://127.0.0.1:14096';
const SESSION = `${BASE}/server/${Buffer.from(BASE).toString('base64url')}/session/ses_a`;
const CODE = 'made-up-code';
const SET = 'opencode_session_14096=new.signed; Max-Age=34560000; Path=/; HttpOnly; SameSite=Lax';

/** OpenCode 2.5.1's sign-in, as seen in a container of the stack's image. */
function fakeOpenCode() {
  const fake = {
    calls: [] as string[],
    validCookie: 'opencode_session_14096=good.signed',
    infoStatus: null as number | null,
    pairStatus: 200,
    connectStatus: 302,
    down: false,
    client: async (): Promise<OpenCodeClient> => ({
      base: BASE,
      headers: { Authorization: 'Basic made-up' },
      getJson: async () => null,
      fetchFn: async (url, init = {}) => {
        if (fake.down) throw new TypeError('fetch failed');
        const path = url.slice(BASE.length);
        const headers = new Headers(init.headers);
        const signedIn = headers.get('authorization') === 'Basic made-up';
        fake.calls.push(`${init.method ?? 'GET'} ${path}`);
        if (path === '/api/info') {
          const cookie = headers.get('cookie');
          if (cookie && fake.infoStatus) return new Response(null, { status: fake.infoStatus });
          return new Response('{}', { status: signedIn || cookie === fake.validCookie ? 200 : 401 });
        }
        if (path === '/api/pair' && init.method === 'POST' && signedIn) {
          return new Response(JSON.stringify({ code: CODE, expires_in: 300 }), { status: fake.pairStatus });
        }
        if (path === `/auth/connect/${CODE}` && headers.get('accept') === 'text/html' && init.redirect === 'manual') {
          return fake.connectStatus === 302
            ? new Response(null, { status: 302, headers: { Location: '/', 'Set-Cookie': SET } })
            : new Response('This pairing link expired', { status: fake.connectStatus });
        }
        return new Response(null, { status: 404 });
      },
    }),
  };
  return fake;
}

interface Answer { status: number; headers: http.IncomingHttpHeaders }
function visit(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http
      .request(url, { method, headers, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers }));
      })
      .on('error', reject)
      .end();
  });
}

let fake: ReturnType<typeof fakeOpenCode>;
const openExternal = vi.fn<(url: string) => Promise<void>>();
const press = (id: unknown = 'ses_a') => openTaskInOpenCode(id, { client: fake.client, openExternal });
const opened = () => openExternal.mock.calls.at(-1)![0];
const paired = () => fake.calls.filter((call) => call === 'POST /api/pair').length;

describe('openTaskInOpenCode', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    log.mockClear();
    openExternal.mockReset().mockResolvedValue(undefined);
    fake = fakeOpenCode();
  });
  afterEach(() => {
    // Closes a page no test visited.
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it('pairs a browser without a sign-in and sends it to the session', async () => {
    expect(await press()).toEqual({ success: true });
    expect(opened()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/);
    expect(paired()).toBe(0);
    const { status, headers } = await visit(opened());
    expect(status).toBe(302);
    expect(headers.location).toBe(SESSION);
    expect(headers['set-cookie']).toEqual([SET]);
    expect(headers['cache-control']).toBe('no-store');
    expect(paired()).toBe(1);
  });

  it('doesn’t pair a browser that is signed in', async () => {
    await press();
    const { headers } = await visit(opened(), { Cookie: `other=1; ${fake.validCookie}` });
    expect(headers.location).toBe(SESSION);
    expect(headers['set-cookie']).toBeUndefined();
    expect(paired()).toBe(0);
  });

  it('pairs again when OpenCode refuses the cookie, as after a password change', async () => {
    await press();
    const { headers } = await visit(opened(), { Cookie: 'opencode_session_14096=old.signed' });
    expect(headers['set-cookie']).toEqual([SET]);
  });

  it('pairs when the only cookie is for OpenCode on another port', async () => {
    await press();
    await visit(opened(), { Cookie: 'opencode_session_4096=good.signed' });
    expect(paired()).toBe(1);
  });

  it.each([
    ['the code has expired', { connectStatus: 401 }],
    ['OpenCode gives no code', { pairStatus: 500 }],
    ['OpenCode stops answering', { down: true }],
  ])('still sends the browser to the session when %s', async (_why, broken) => {
    await press();
    Object.assign(fake, broken);
    const { status, headers } = await visit(opened());
    expect([status, headers.location, headers['set-cookie']]).toEqual([302, SESSION, undefined]);
    expect(log).toHaveBeenCalledWith('coding', 'coding task opened', expect.objectContaining({ signIn: 'failed' }));
  });

  it('doesn’t pair when OpenCode can’t say whether the cookie holds', async () => {
    await press();
    fake.infoStatus = 503;
    await visit(opened(), { Cookie: fake.validCookie });
    expect(paired()).toBe(0);
  });

  it('answers one browser only', async () => {
    await press();
    await visit(opened());
    await expect(visit(opened())).rejects.toThrow('ECONNREFUSED');
    expect(paired()).toBe(1);
  });

  it('refuses another path, method or host name, and still waits for the browser', async () => {
    await press();
    const { origin, port } = new URL(opened());
    expect((await visit(`${origin}/`)).status).toBe(404);
    expect((await visit(opened(), {}, 'HEAD')).status).toBe(404);
    expect((await visit(opened(), { Host: `example.com:${port}` })).status).toBe(404);
    expect((await visit(opened(), { Host: `localhost:${port}` })).status).toBe(404);
    expect(paired()).toBe(0);
    expect((await visit(opened())).status).toBe(302);
  });

  it('closes the page after a minute without a browser', async () => {
    await press();
    vi.advanceTimersByTime(PAGE_TIMEOUT_MS);
    await expect(visit(opened())).rejects.toThrow('ECONNREFUSED');
    expect(paired()).toBe(0);
  });

  it('opens nothing when OpenCode isn’t answering', async () => {
    fake.down = true;
    expect(await press()).toEqual({ success: false, error: 'OpenCode isn’t answering. Try again in a moment.' });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('closes the page when the browser can’t be opened, and keeps its address out of the answer', async () => {
    openExternal.mockImplementation(async (url) => { throw new Error(`no app for ${url}`); });
    expect(await press()).toEqual({ success: false, error: 'Couldn’t open OpenCode.' });
    await expect(visit(opened())).rejects.toThrow('ECONNREFUSED');
  });

  it.each([undefined, '', 'ses_a/../..', 'http://example.com'])('refuses %j as a session', async (id) => {
    expect((await openTaskInOpenCode(id, { client: fake.client, openExternal })).success).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it('logs no code, cookie or page address', async () => {
    await press();
    await visit(opened(), { Cookie: 'opencode_session_14096=old.signed' });
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('"signIn":"paired"');
    for (const secret of [CODE, 'signed', new URL(opened()).pathname, new URL(opened()).port]) expect(logged).not.toContain(secret);
  });
});
