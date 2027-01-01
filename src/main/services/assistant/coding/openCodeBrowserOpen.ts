import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { shell } from 'electron';
import type { IpcResult } from '../../../../shared/ipc/result';
import { errorName } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import { openCodeClient, openCodeSessionUrl, type OpenCodeClient } from './openCodeClient';

/**
 * **Open in OpenCode**: a task's session in the system browser, signed in to OpenCode.
 *
 * OpenCode's pairing link signs a browser in but always ends on its home page, and Boundary can't
 * see whether the browser is signed in already. Browsers send a host's cookies to every port, so
 * the browser is sent to a page Boundary serves once on OpenCode's own host. It sees OpenCode's
 * cookie, pairs when that is missing or refused, and redirects to the session.
 *
 * The pairing code, the cookie and the page's address are never logged, stored or sent to the renderer.
 */

const HOST = '127.0.0.1';
/** A browser that has to start first takes a while. */
export const PAGE_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 5_000;
const SESSION_ID = /^ses_[A-Za-z0-9]+$/;

const NOT_ANSWERING = 'OpenCode isn’t answering. Try again in a moment.';
const NOT_OPENED = 'Couldn’t open OpenCode.';

/** What the page did: the browser was signed in, it was paired, or OpenCode will ask it to sign in. */
type SignIn = 'kept' | 'paired' | 'failed';

export interface OpenCodeOpenDeps {
  client?: () => Promise<OpenCodeClient>;
  openExternal?: (url: string) => Promise<void>;
}

function ask(client: OpenCodeClient, path: string, init: RequestInit = {}): Promise<Response> {
  return client.fetchFn(`${client.base}${path}`, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/** OpenCode names its cookie after the port the browser asked for, and leaves a default port out. */
function cookieName(base: string): string {
  const { port } = new URL(base);
  return port ? `opencode_session_${port}` : 'opencode_session';
}

/** OpenCode's answer to the browser's cookie. One kept from before a password change is refused. */
async function cookieAccepted(client: OpenCodeClient, cookies: string | undefined): Promise<boolean> {
  const name = `${cookieName(client.base)}=`;
  const cookie = cookies?.split(';').map((part) => part.trim()).find((part) => part.startsWith(name));
  if (!cookie) return false;
  const { status } = await ask(client, '/api/info', { headers: { Cookie: cookie } });
  if (status === 200) return true;
  if (status === 401) return false;
  throw new Error('OpenCode did not check the cookie');
}

/** Creates a pairing code, uses it at once, and returns the cookie OpenCode sets for it. */
async function pair(client: OpenCodeClient): Promise<string> {
  const created = await ask(client, '/api/pair', { method: 'POST', headers: client.headers });
  const { code } = (created.ok ? await created.json() : {}) as { code?: unknown };
  if (typeof code !== 'string' || !code) throw new Error('OpenCode gave no pairing code');
  const connected = await ask(client, `/auth/connect/${encodeURIComponent(code)}`, {
    // Asked for JSON, OpenCode answers with a token instead of the cookie.
    headers: { Accept: 'text/html' },
    redirect: 'manual',
  });
  const cookie = connected.headers.getSetCookie().find((c) => c.startsWith(`${cookieName(client.base)}=`));
  if (!cookie) throw new Error('OpenCode set no cookie');
  return cookie;
}

/** Serves the page and returns its address. It answers one browser, or closes after a minute. */
async function servePage(client: OpenCodeClient, sessionId: string): Promise<{ url: string; close: () => void }> {
  const path = `/${randomBytes(32).toString('base64url')}`;
  const target = openCodeSessionUrl(client.base, sessionId);
  let used = false;

  const server = http.createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    // The Host check keeps out a site whose name was pointed at this computer.
    if (used || req.method !== 'GET' || req.url !== path || req.headers.host !== `${HOST}:${port}`) {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    used = true;
    void (async () => {
      let signIn: SignIn = 'failed';
      let cookie: string | null = null;
      let error: string | undefined;
      try {
        if (await cookieAccepted(client, req.headers.cookie)) signIn = 'kept';
        else {
          cookie = await pair(client);
          signIn = 'paired';
        }
      } catch (caught) {
        // The session's address still works in a signed-in browser, and asks in any other.
        error = errorName(caught);
      }
      res
        .writeHead(302, {
          Location: target,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          Connection: 'close',
          ...(cookie ? { 'Set-Cookie': cookie } : {}),
        })
        .end();
      close();
      persistDebugLog('coding', 'coding task opened', { openCodeSessionId: sessionId, signIn, error });
    })();
  });

  const timer = setTimeout(() => {
    persistDebugLog('coding', 'coding task not opened', { openCodeSessionId: sessionId, reason: 'no browser came' });
    close();
  }, PAGE_TIMEOUT_MS);
  timer.unref?.();
  const close = (): void => {
    clearTimeout(timer);
    // Lets an answer in progress finish.
    server.close();
  };

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, HOST, resolve);
    });
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
  server.unref();
  return { url: `http://${HOST}:${(server.address() as AddressInfo).port}${path}`, close };
}

export async function openTaskInOpenCode(sessionId: unknown, deps: OpenCodeOpenDeps = {}): Promise<IpcResult> {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { success: false, error: NOT_OPENED };
  const failed = (reason: string, error: string): IpcResult => {
    persistDebugLog('coding', 'coding task not opened', { openCodeSessionId: sessionId, reason });
    return { success: false, error };
  };

  let client: OpenCodeClient;
  try {
    client = await (deps.client ?? openCodeClient)();
    const { status } = await ask(client, '/api/info', { headers: client.headers });
    if (status !== 200) return failed(`status ${status}`, NOT_ANSWERING);
  } catch (error) {
    return failed(errorName(error), NOT_ANSWERING);
  }

  let page: Awaited<ReturnType<typeof servePage>> | null = null;
  try {
    page = await servePage(client, sessionId);
    await (deps.openExternal ?? ((url) => shell.openExternal(url)))(page.url);
    return { success: true };
  } catch (error) {
    page?.close();
    // Class only: the message can quote the page's address.
    return failed(errorName(error), NOT_OPENED);
  }
}
