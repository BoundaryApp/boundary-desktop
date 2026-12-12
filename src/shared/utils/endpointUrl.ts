/** Joining, comparing and naming endpoint URLs, for main and the renderer. */

/** `base` joined to `path` with one slash, e.g. `endpointPath(url, 'models')`. */
export function endpointPath(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

function canonicalEndpoint(url: string): string {
  const trimmed = url.trim();
  try {
    return new URL(trimmed).toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

/**
 * Whether two endpoint URLs name the same endpoint: scheme and host compared without case,
 * a default port and trailing slashes ignored. A missing URL matches nothing.
 */
export function sameEndpoint(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a?.trim() || !b?.trim()) return false;
  return canonicalEndpoint(a) === canonicalEndpoint(b);
}

/** Whether the URL's host is OpenRouter's. An unparsable URL is not. */
export function isOpenRouterUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname.includes('openrouter.ai');
  } catch {
    return false;
  }
}

/** The URL's host for a message, e.g. `vault.example.com:8443`; the URL itself when it has none or doesn't parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * True for host names that point at this machine. `URL.hostname` keeps the brackets on IPv6,
 * so both `::1` and `[::1]` are accepted. A server bound to `0.0.0.0` is reached on the host.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0'
  );
}

/** Whether the URL's host is this machine. A missing or unparsable URL is not. */
export function isLoopbackUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}
