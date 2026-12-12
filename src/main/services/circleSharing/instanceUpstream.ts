/** The gateway's upstream for any add-on instance Boundary shares: Twenty's workspaces and Actual's budgets. */
import type { ServiceUpstream } from '@boundary/circles/main';
import type { AddonInstance } from '../addons/addonInstances';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * Where the gateway reaches an instance's MCP endpoint (ADR 0072 §2): the URL `addon.sh instances`
 * reports, as the stack's host reaches it, with `/mcp` and without a query. A path before `/mcp`
 * stays, so Actual's `/<slug>/mcp` reaches that budget. A URL on the host's
 * loopback goes through the stack endpoints, so a remote host's port is reached the way the app
 * reaches its other ports.
 */
export function instanceUpstream(
  instance: AddonInstance | null,
  portUrl: (port: number) => string
): ServiceUpstream | null {
  if (!instance?.url || instance.endpoint) return null;
  let url: URL;
  try {
    url = new URL(instance.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.hostname === 'host.docker.internal') return null;
  if (LOOPBACK_HOSTS.has(url.hostname)) {
    const base = new URL(portUrl(Number(url.port || (url.protocol === 'https:' ? 443 : 80))));
    url.protocol = base.protocol;
    url.host = base.host;
  }
  url.search = '';
  url.hash = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '')}/mcp`;
  return { mcpUrl: url.toString() };
}
