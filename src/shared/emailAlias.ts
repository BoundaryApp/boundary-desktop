import type { AliasServiceId } from './types/addons';
import { ADDON_SLUG } from './utils/slug';

// Rules for an email alias account (add-on `email-alias`, stack v0.3.24) that main and the connect
// sheet share, so the sheet refuses what main would.

export const ALIAS_SERVICES: Record<AliasServiceId, { name: string; url: string }> = {
  simplelogin: { name: 'SimpleLogin', url: 'https://app.simplelogin.io' },
  // The stack's own default when `url` is empty (compose/alias-mcp/alias_api.py ADDY_DEFAULT_URL).
  addy: { name: 'addy.io', url: 'https://app.addy.io' },
};

const BAD_SLUG = 'Start the name with a letter, and use up to 31 lowercase letters, numbers and dashes.';
const BAD_URL = 'Enter the service’s address, starting with https://.';
const URL_EXTRAS = 'Leave user names, passwords and anything after a ? or # out of the address.';
const BAD_DOMAIN = 'Enter only the domain, such as example.com.';

export const aliasSlugProblem = (slug: string): string | null => (ADDON_SLUG.test(slug) ? null : BAD_SLUG);

/**
 * The line for an address Boundary won't connect to, or null. The stack also takes `http`, but the
 * API key goes with every request, so Boundary requires `https`.
 */
export function aliasUrlProblem(url: string): string | null {
  if (!/^https:\/\//.test(url)) return BAD_URL;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return BAD_URL;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return URL_EXTRAS;
  return null;
}

/** The line for a domain that isn't one, or null. Empty is fine: the service picks. */
export const aliasDomainProblem = (domain: string): string | null =>
  domain === '' || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain) ? null : BAD_DOMAIN;
