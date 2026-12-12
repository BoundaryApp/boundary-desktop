/**
 * Whether a hosted Twenty workspace takes a handed-out key (ADR 0072 §7): an MCP `initialize`
 * with the key, sent where the stack registers the workspace (`<url>?mode=meta`), as the stack's
 * own probe does (`mcp_status` in `scripts/lib/mcp-probe.sh`). 401 and 403 mean Twenty refuses
 * the key; anything else that isn't a 2xx, or no answer, says nothing about the key.
 */

export type KeyCheck = 'ok' | 'refused' | 'unreachable';

const CHECK_TIMEOUT_MS = 20_000;

/** The MCP `initialize` body this check sends; a used service's connection check sends it too. */
export const MCP_INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'boundary-key-check', version: '0' } },
});

export async function checkServiceKey(
  url: string,
  token: string,
  fetchImpl: typeof fetch = fetch
): Promise<KeyCheck> {
  try {
    const response = await fetchImpl(`${url}?mode=meta`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: MCP_INITIALIZE,
      redirect: 'error',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    await response.body?.cancel().catch((): void => undefined);
    if (response.status === 401 || response.status === 403) return 'refused';
    return response.ok ? 'ok' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}
