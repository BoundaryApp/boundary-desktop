import { getStackEndpoints, getStackFiles } from '../../stackHost/activeStack';
import { readStackEnv } from '../stackEnv';

/** OpenCode's HTTP API on the loopback port: its address, its sign-in and JSON reads. */

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface OpenCodeClientOptions {
  fetchFn?: FetchFn;
  port?: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
}

export interface OpenCodeClient {
  base: string;
  headers: { Authorization: string };
  fetchFn: FetchFn;
  /** The JSON body of a 2xx answer, or null for any other status or a body that isn't JSON. */
  getJson(path: string): Promise<unknown>;
}

export async function openCodeClient(options: OpenCodeClientOptions = {}): Promise<OpenCodeClient> {
  const env = options.password === undefined ? await readStackEnv(getStackFiles(), 'stack', '.env') : {};
  // 2.x always signs in as `opencode`; stack v0.3.23's hook removes OPENCODE_SERVER_USERNAME.
  const username = options.username ?? env.OPENCODE_SERVER_USERNAME ?? 'opencode';
  const password = options.password ?? env.OPENCODE_SERVER_PASSWORD ?? '';
  const endpoints = getStackEndpoints();
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const base = options.port === undefined ? endpoints.url('opencode') : endpoints.portUrl(options.port);
  const headers = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
  return {
    base,
    headers,
    fetchFn,
    getJson: async (path) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchFn(`${base}${path}`, { headers, signal: controller.signal });
        if (!response.ok) return null;
        try {
          return (await response.json()) as unknown;
        } catch {
          return null;
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** A session's page in OpenCode 2.x's web UI, whose server key is the page's own origin. */
export function openCodeSessionUrl(base: string, sessionId: string): string {
  const { origin } = new URL(base);
  return `${origin}/server/${Buffer.from(origin).toString('base64url')}/session/${encodeURIComponent(sessionId)}`;
}
