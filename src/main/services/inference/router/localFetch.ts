import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

/**
 * The part of `fetch` the router uses, without its time limits. Node's `fetch` gives up after
 * 300 s without headers, and a local model can take longer than that to read a long prompt. A cloud
 * model alone in its chain uses it too, so llm-proxy's limits are the ones that count. The
 * caller's signal is the only thing that ends a request early. Redirects are returned, not
 * followed.
 */

export interface LocalFetchInit {
  method: string;
  headers: Record<string, string>;
  body: string | Buffer;
  signal: AbortSignal;
}

export type LocalFetch = (url: string, init: LocalFetchInit) => Promise<Response>;

/** Statuses a `Response` refuses to have a body with. */
const NO_BODY = new Set([204, 205, 304]);

function toResponse(incoming: http.IncomingMessage): Response {
  const headers = new Headers();
  for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
    headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
  }
  const status = incoming.statusCode ?? 0;
  const noBody = NO_BODY.has(status);
  if (noBody) incoming.resume();
  // Throws on a status outside 200 to 599.
  return new Response(noBody ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>), { status, headers });
}

export const localFetch: LocalFetch = async (url, { method, headers: given, body, signal }) => {
  signal.throwIfAborted();
  const headers = new Headers(given);
  // The router passes bodies on as they are, and Content-Encoding only for a lone cloud model.
  headers.set('Accept-Encoding', 'identity');
  headers.set('Content-Length', String(Buffer.byteLength(body)));
  const target = new URL(url);

  return new Promise<Response>((resolve, reject) => {
    // `agent: false` gives each request its own connection: a pooled one may be closing just as
    // it is reused, which would look like a server that can't be reached.
    const request = (target.protocol === 'https:' ? https : http).request(target, {
      method,
      headers: Object.fromEntries(headers),
      agent: false,
    });
    let incoming: http.IncomingMessage | null = null;
    const onAbort = (): void => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      reject(reason);
      (incoming ?? request).destroy(reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    request.once('close', () => {
      signal.removeEventListener('abort', onAbort);
      // A 101 closes the request with neither a response nor an error. Does nothing once settled.
      reject(new Error('The connection closed before a response'));
    });
    // Stays for the whole request: once there is a response, its body reports the failure.
    request.on('error', reject);
    request.once('response', (response) => {
      incoming = response;
      try {
        resolve(toResponse(response));
      } catch (error) {
        reject(error as Error);
        request.destroy();
      }
    });
    request.end(body);
  });
};
