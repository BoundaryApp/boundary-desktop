import type { VikunjaInstance, VikunjaStoreView } from './types/addons';
import type { HostNoun } from './hostRunLabel';
import { ADDON_SLUG } from './utils/slug';

// Rules for a Todo lists list store (a Vikunja instance, CR 0051 R1) that main and the connect
// sheet share, so the sheet refuses what main would.

const BAD_SLUG = 'Start the name with a letter, and use up to 31 lowercase letters, numbers and dashes.';
const BAD_URL = 'Enter the Vikunja address, starting with http:// or https://.';
const URL_CREDENTIALS = 'Leave the user name and password out of the address. The token signs in.';

/** The person-facing line for a slug that can't name a list store, or null. */
export function vikunjaSlugProblem(slug: string, host: HostNoun = 'this Mac'): string | null {
  if (slug === 'main') return `main is ${host}’s server. Pick another name.`;
  return ADDON_SLUG.test(slug) ? null : BAD_SLUG;
}

/**
 * The person-facing line for an address that isn't http or https or holds a user name or
 * password, or null. The path is kept: the stack strips a trailing slash and `/api/v2/mcp`.
 * The scheme must be lowercase and followed by `//`, as the stack's `URL_SAFE_RE` requires.
 */
export function vikunjaUrlProblem(url: string): string | null {
  if (!/^https?:\/\//.test(url.trim())) return BAD_URL;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return BAD_URL;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return BAD_URL;
  if (parsed.username || parsed.password) return URL_CREDENTIALS;
  return null;
}

/** The address a person opens a remote store at: no trailing slash or `/api/v2/mcp`, as the stack keeps it. */
export function vikunjaWebAddress(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/api\/v2\/mcp$/, '').replace(/\/+$/, '');
}

/** A remote store's host for display, or '' when the address doesn't parse. */
function vikunjaHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * What the renderer gets of a store: its host for display in place of the stored URL and path,
 * and its agent entry from `entryName`, such as `todos-{slug}`.
 */
export function vikunjaStoreView(store: VikunjaInstance, entryName: string): VikunjaStoreView {
  return {
    slug: store.slug,
    local: store.local,
    host: store.local ? '' : vikunjaHost(store.url),
    access: store.access,
    entry: entryName.replaceAll('{slug}', store.slug),
  };
}
