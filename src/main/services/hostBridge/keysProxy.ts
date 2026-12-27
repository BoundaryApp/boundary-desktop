import dns from 'node:dns';
import type http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { IntegrationKeyBinding, KeyPlacement } from '../../../shared/types/integrationKeys';
import { validKeyName } from '../../../shared/integrationKeyHost';
import { isDeniedAddress } from './keysProxyAddress';
import { bearerToken, tokenMatches } from './requestGuard';

/**
 * The `/keys/<VAR>/…` route (ADR 0082 §3). A request carrying a key's placeholder in the key's
 * placement is sent on over HTTPS to the key's bound host with the placeholder swapped for the
 * key. The caller has already passed the listener's Host and Origin checks; the general bridge
 * token plays no part here.
 */

export const KEYS_PATH_PREFIX = '/keys/';

/** One metadata line per request. Never the path, query, headers or bodies. */
export interface KeysRequestLine {
  name: string;
  host: string;
  method: string;
  status: number;
  bytesIn: number;
  bytesOut: number;
  /** `client`: the caller closed before the reply was sent, logged as status 499. */
  refused?: 'placeholder' | 'address' | 'upstream' | 'client';
}

/** Tests only: a local TLS upstream. */
export interface UpstreamOptions {
  port?: number;
  ca?: string;
  allowDenied?: boolean;
}

export interface KeysRoute {
  /** Read on every request, so a removed key stops working at once. */
  bindings: () => readonly IntegrationKeyBinding[];
  onRequest: (line: KeysRequestLine) => void;
  upstream?: UpstreamOptions;
}

const UPSTREAM_IDLE_MS = 60_000;

/** Never forwarded either way; nor are the headers a `Connection` header names. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  'transfer-encoding',
]);

function forwardableHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const named = String(headers.connection ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || named.includes(name)) continue;
    out[name] = value;
  }
  return out;
}

function splitUrl(url: string): { pathname: string; query: string | null } {
  const at = url.indexOf('?');
  return at === -1 ? { pathname: url, query: null } : { pathname: url.slice(0, at), query: url.slice(at + 1) };
}

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part.replace(/\+/g, ' '));
  } catch {
    return part;
  }
}

function queryValue(query: string | null, name: string): string | undefined {
  if (!query) return undefined;
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq !== -1 && decodePart(pair.slice(0, eq)) === name) return decodePart(pair.slice(eq + 1));
  }
  return undefined;
}

function presentedFor(placement: KeyPlacement, headers: http.IncomingHttpHeaders, query: string | null): string | undefined {
  if (placement.kind === 'bearer') return bearerToken(headers);
  if (placement.kind === 'header') {
    const value = headers[placement.name.toLowerCase()];
    return typeof value === 'string' ? value.trim() : undefined;
  }
  return queryValue(query, placement.name);
}

/** Every binding is compared, so the time taken doesn't depend on which one matched. */
function findBinding(
  bindings: readonly IntegrationKeyBinding[],
  headers: http.IncomingHttpHeaders,
  query: string | null
): IntegrationKeyBinding | null {
  let found: IntegrationKeyBinding | null = null;
  for (const binding of bindings) {
    if (tokenMatches(presentedFor(binding.placement, headers, query), binding.placeholder) && !found) found = binding;
  }
  return found;
}

/** The query with the placeholder's parameter set to the key; every other byte kept. */
function swapQuery(query: string, name: string, placeholder: string, key: string): string {
  return query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1 || decodePart(pair.slice(0, eq)) !== name || decodePart(pair.slice(eq + 1)) !== placeholder) return pair;
      return `${pair.slice(0, eq)}=${encodeURIComponent(key)}`;
    })
    .join('&');
}

function sendJson(res: http.ServerResponse, status: number, error: string): void {
  if (res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error }));
}

/** Resolves every address and fails when any is denied, so the address checked is the one used. */
function guardedLookup(allowDenied: boolean, onDenied: () => void): LookupFunction {
  return ((hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err);
        return;
      }
      const list = addresses as dns.LookupAddress[];
      if (list.length === 0 || (!allowDenied && list.some((entry) => isDeniedAddress(entry.address)))) {
        onDenied();
        callback(Object.assign(new Error('upstream address not allowed'), { code: 'EADDRNOTALLOWED' }));
        return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  }) as LookupFunction;
}

export function handleKeysRequest(req: http.IncomingMessage, res: http.ServerResponse, route: KeysRoute): Promise<void> {
  const method = req.method ?? 'GET';
  const { pathname, query } = splitUrl(req.url ?? '');
  const match = /^\/keys\/([^/]+)(\/.*)?$/.exec(pathname);
  // Only a segment that could be a variable name reaches the audit log: a pasted
  // placeholder or any other stray text in the path stays out of it.
  const segment = match?.[1] ?? '';
  const name = validKeyName(segment) ? segment : '';
  const binding = match ? findBinding(route.bindings(), req.headers, query) : null;

  if (!binding || binding.name !== name) {
    route.onRequest({ name, host: '', method, status: 401, bytesIn: 0, bytesOut: 0, refused: 'placeholder' });
    sendJson(res, 401, 'Missing or invalid key placeholder.');
    req.resume();
    return Promise.resolve();
  }

  const upstream = route.upstream ?? {};
  const port = upstream.port ?? 443;
  const headers = forwardableHeaders(req.headers);
  headers.host = port === 443 ? binding.host : `${binding.host}:${port}`;
  let forwardQuery = query;
  if (binding.placement.kind === 'bearer') headers.authorization = `Bearer ${binding.key}`;
  else if (binding.placement.kind === 'header') headers[binding.placement.name.toLowerCase()] = binding.key;
  else if (query !== null) forwardQuery = swapQuery(query, binding.placement.name, binding.placeholder, binding.key);
  const forwardPath = `${match?.[2] ?? '/'}${forwardQuery === null ? '' : `?${forwardQuery}`}`;

  let bytesIn = 0;
  let bytesOut = 0;
  let denied = false;
  let clientGone = false;
  let logged = false;
  const finish = (status: number, refused?: KeysRequestLine['refused']) => {
    if (logged) return;
    logged = true;
    route.onRequest({ name, host: binding.host, method, status, bytesIn, bytesOut, ...(refused ? { refused } : {}) });
  };

  return new Promise<void>((resolve) => {
    let outgoing: http.ClientRequest;
    try {
      outgoing = https.request({
        host: binding.host,
        servername: binding.host,
        port,
        method,
        path: forwardPath,
        headers,
        ca: upstream.ca,
        agent: false,
        lookup: guardedLookup(upstream.allowDenied === true, () => {
          denied = true;
        }),
      });
    } catch {
      // A key Node won't put in a header (a stray newline or non-Latin-1 text) throws here.
      finish(502, 'upstream');
      sendJson(res, 502, 'The saved key cannot be sent. Replace it in Settings.');
      req.resume();
      resolve();
      return;
    }
    outgoing.setTimeout(UPSTREAM_IDLE_MS, () => {
      outgoing.destroy(Object.assign(new Error('upstream timed out'), { code: 'ETIMEDOUT_UPSTREAM' }));
    });
    outgoing.on('error', (err: NodeJS.ErrnoException) => {
      if (clientGone) {
        finish(499, 'client');
      } else if (denied) {
        finish(502, 'address');
        sendJson(res, 502, 'upstream address not allowed');
      } else if (err.code === 'ETIMEDOUT_UPSTREAM') {
        finish(504, 'upstream');
        sendJson(res, 504, 'upstream timed out');
      } else {
        finish(502, 'upstream');
        sendJson(res, 502, 'upstream unreachable');
      }
      req.resume();
      resolve();
    });
    outgoing.on('response', (incoming) => {
      res.writeHead(incoming.statusCode ?? 502, forwardableHeaders(incoming.headers));
      incoming.on('data', (chunk: Buffer) => {
        bytesOut += chunk.length;
      });
      incoming.on('end', () => finish(incoming.statusCode ?? 502));
      incoming.on('error', () => {
        finish(incoming.statusCode ?? 502, clientGone ? 'client' : 'upstream');
        res.destroy();
      });
      incoming.pipe(res);
    });
    // The caller closing before the reply is fully sent ends the upstream request too, rather
    // than leaving it open until the idle timeout. `req` emits nothing for this once its own
    // body has arrived (a GET), so this listens on the response.
    res.on('close', () => {
      if (!res.writableFinished) {
        clientGone = true;
        outgoing.destroy();
      }
      resolve();
    });
    req.on('data', (chunk: Buffer) => {
      bytesIn += chunk.length;
    });
    req.pipe(outgoing);
  });
}
