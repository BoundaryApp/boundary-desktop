import type { StackFiles } from '../stackHost/types';
import { readStackEnv } from './stackEnv';
import { redactSecrets } from '../secrets/redact';
import { errorText } from '../../../shared/utils/errorText';

/**
 * Client for the stack's llm-proxy admin API (compose/llm-proxy/proxy.py). The proxy holds
 * the model upstreams in memory; clients inside the stack (Hermes, OpenCode, LightRAG,
 * GPT Researcher) send a placeholder key to it on the compose network.
 *
 * Pushed keys never go to disk and are never logged here. Error text is scrubbed.
 */

/** What clients inside the stack use instead of the real endpoint and key. */
export const LLM_PROXY_CLIENT_BASE_URL = 'http://llm-proxy:4000/v1';
export const LLM_PROXY_PLACEHOLDER_KEY = 'local-llm';

export interface LlmProxyUpstream {
  /** OpenAI-compatible base URL as seen from inside a container. */
  url: string;
  apiKey: string;
}

export interface LlmProxyRouteStatus {
  url: string;
  apiKeySet: boolean;
  /** An admin POST named this route since the proxy started. */
  pushed: boolean;
}

export interface LlmProxyStatus {
  chat: LlmProxyRouteStatus;
  lightrag: LlmProxyRouteStatus;
  embed: LlmProxyRouteStatus;
  /** Changes on every proxy start. */
  proxy: { bootId: string; startedAt: number };
}

/**
 * An admin call's outcome. `malformed` marks a proxy that answered without `boot_id` or a
 * route's `pushed`, which the pinned stack's proxy always reports.
 */
export type LlmProxyResult =
  | { ok: true; status: LlmProxyStatus }
  | { ok: false; error: string; malformed?: true };

type RawStatus = Record<string, { url?: unknown; api_key_set?: unknown; pushed?: unknown; boot_id?: unknown; started_at?: unknown }>;

/** The admin API's status, or null when it lacks `boot_id` or a route's `pushed`. */
function parseStatus(raw: RawStatus | null): LlmProxyStatus | null {
  const route = (name: string): LlmProxyRouteStatus | null => {
    const item = raw?.[name];
    if (typeof item?.pushed !== 'boolean') return null;
    return { url: typeof item.url === 'string' ? item.url : '', apiKeySet: Boolean(item.api_key_set), pushed: item.pushed };
  };
  const proxy = raw?.proxy;
  const [chat, lightrag, embed] = [route('chat'), route('lightrag'), route('embed')];
  if (!chat || !lightrag || !embed || typeof proxy?.boot_id !== 'string' || !proxy.boot_id) return null;
  return {
    chat,
    lightrag,
    embed,
    proxy: { bootId: proxy.boot_id, startedAt: typeof proxy.started_at === 'number' ? proxy.started_at : 0 },
  };
}

export interface LlmProxyTarget {
  /** The admin API's address on this machine, without a path. */
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function readLlmProxyAdminToken(files: StackFiles): Promise<string | null> {
  const token = (await readStackEnv(files, 'stack', '.env')).LLM_PROXY_ADMIN_TOKEN?.trim();
  return token || null;
}


async function call(
  target: LlmProxyTarget,
  method: 'GET' | 'POST',
  body: unknown | undefined,
  secrets: readonly string[]
): Promise<LlmProxyResult> {
  const fetchImpl = target.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), target.timeoutMs ?? 5_000);
  try {
    const response = await fetchImpl(`${target.baseUrl}/admin/upstreams`, {
      method,
      headers: {
        Authorization: `Bearer ${target.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        error: redactSecrets(`llm-proxy admin ${response.status}: ${text.slice(0, 200)}`, [
          target.token,
          ...secrets,
        ]),
      };
    }
    const status = parseStatus(JSON.parse(text) as RawStatus | null);
    if (!status) return { ok: false, error: 'llm-proxy admin: status without boot_id or pushed', malformed: true };
    return { ok: true, status };
  } catch (error) {
    const message = errorText(error);
    return {
      ok: false,
      error: redactSecrets(`llm-proxy admin unreachable: ${message}`, [target.token, ...secrets]),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Point the proxy's chat route (and LightRAG's, which Boundary keeps on the same model)
 * at `upstream`. Takes effect for the next request; no container restart.
 */
export function pushLlmProxyUpstream(
  target: LlmProxyTarget,
  upstream: LlmProxyUpstream
): Promise<LlmProxyResult> {
  const route = { url: upstream.url, api_key: upstream.apiKey };
  return call(target, 'POST', { chat: route, lightrag: route }, [upstream.apiKey]);
}

export function readLlmProxyStatus(
  target: LlmProxyTarget
): Promise<LlmProxyResult> {
  return call(target, 'GET', undefined, []);
}
