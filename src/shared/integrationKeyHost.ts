/**
 * The host rule for integration keys (ADR 0082 §2): a public DNS name the route may forward to.
 * Shared so the card validates the same way main does. No Node imports: the renderer uses it.
 */

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIXES = ['.local', '.internal', '.localhost', '.test', '.home.arpa'];
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** A lower-cased host name, or null for a URL, a port, a path, an IP literal or a local name. */
export function parseKeyHost(input: string): string | null {
  const host = input.trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253) return null;
  if (IPV4.test(host) || host.includes(':') || host.includes('[')) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  if (!labels.every((label) => LABEL.test(label))) return null;
  // An all-digit last label is an IP form (e.g. 1.2.3) rather than a TLD.
  if (/^\d+$/.test(labels[labels.length - 1])) return null;
  if (host === 'localhost' || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  return host;
}

/** The host of a skill's `help` when it's an https URL the host rule accepts. */
export function hostFromHelp(help: string | undefined): string | null {
  if (!help) return null;
  let url: URL;
  try {
    url = new URL(help.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  return parseKeyHost(url.hostname);
}

/**
 * A variable name Boundary can keep a key under: it must be a `keys.env` line the worker's shell
 * can load and a `/keys/<VAR>/` path segment the route accepts.
 */
export function validKeyName(name: string): boolean {
  return /^[A-Z_][A-Z0-9_]{0,63}$/.test(name);
}

const REFUSED_NAMES = new Set(['host', 'cookie', 'content-length', 'transfer-encoding', 'connection']);

/** A header or query parameter name the key may go in. */
export function validPlacementName(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(name) && !REFUSED_NAMES.has(name.toLowerCase());
}
