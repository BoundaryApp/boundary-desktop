import { APP_NAME } from '../../../shared/buildIdentity';
/**
 * What the browser relay lets through (ADR 0027 §5–6). Pure functions so they can be tested
 * without a browser.
 *
 * Commands: a denylist of the methods that read or export credentials wholesale, those that open a
 * local file by path, and a few that hand control to someone else. Everything else passes and is counted, so a traced run of
 * Hermes's driver can turn this into an allowlist later.
 *
 * Sites: every navigation the relay can see is checked. `file:` and browser-internal pages are
 * always refused (the agent's browser runs on the Mac and could read local files or settings).
 */

/** Refused outright, whatever the session. */
const BLOCKED_METHODS = new Set([
  'Network.getAllCookies',
  'Network.getCookies',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Storage.getCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'Storage.clearDataForOrigin',
  'Storage.clearDataForStorageKey',
  'IO.read',
  // Gives page JavaScript a CDP binding of its own.
  'Target.exposeDevToolsProtocol',
]);

/**
 * Drives a non-flat session by wrapping a call in a string, which these checks never read: it
 * could carry `Network.getAllCookies`, `IO.read` or a `file:` navigation.
 */
const WRAPPED_CALL = 'Target.sendMessageToTarget';

/**
 * Methods that open sessions. Every session must be flat, so each call on it reaches the relay
 * on its own with a `sessionId` and passes these checks. CDP's `flatten` defaults to false, so it
 * has to be `true`; for setAutoAttach only when it turns auto-attach on. The same rule as the
 * stack's browser gateway (`compose/web-browser/gateway/rules.py`, `_attach_verdict`).
 */
function notFlatReason(method: string, params: Record<string, unknown> | undefined): string | null {
  if (method !== 'Target.attachToTarget' && method !== 'Target.setAutoAttach') return null;
  if (method === 'Target.setAutoAttach' && params?.autoAttach !== true) return null;
  return params?.flatten === true ? null : `${APP_NAME}'s browser only supports flattened sessions.`;
}

/** Whole domains that are storage or request interception. */
const BLOCKED_DOMAINS = ['Fetch.', 'DOMStorage.', 'IndexedDB.', 'CacheStorage.'];

/**
 * Methods that give Chrome a path to open. Chrome runs on the user's computer, so a page could be
 * handed any file Chrome can read and page script could read it back. `Input.dispatchDragEvent` is
 * refused with or without `data.files`; a drag made of `Input.dispatchMouseEvent` calls passes. The
 * same list as the stack's browser gateway (`compose/web-browser/gateway/rules.py`).
 */
const FILE_METHODS = new Set(['DOM.setFileInputFiles', 'Page.handleFileChooser', 'Input.dispatchDragEvent']);

/** Whole domains that install or open things from a path. */
const FILE_DOMAINS = ['PWA.', 'Extensions.'];

/**
 * Hermes answers page dialogs (alert, confirm) through a "dialog bridge": a page script sends a
 * request to this fake host, and Hermes intercepts it with Fetch and replies. Interception is
 * allowed for this host only, so nothing can intercept real traffic.
 */
const HERMES_DIALOG_BRIDGE_PREFIX = 'http://hermes-dialog-bridge.invalid/';

/** Answering a paused request. Only bridge requests can be paused, since that's all Fetch.enable allows. */
const FETCH_ANSWERS = new Set(['Fetch.fulfillRequest', 'Fetch.continueRequest', 'Fetch.failRequest', 'Fetch.disable']);

function isDialogBridgeFetchEnable(params: Record<string, unknown> | undefined): boolean {
  const patterns = params?.patterns;
  return (
    params?.handleAuthRequests !== true &&
    Array.isArray(patterns) &&
    patterns.length > 0 &&
    patterns.every(
      (pattern) =>
        typeof pattern?.urlPattern === 'string' && pattern.urlPattern.startsWith(HERMES_DIALOG_BRIDGE_PREFIX)
    )
  );
}

/**
 * Who a relay connection belongs to, chosen by the token it presented (ADR 0065).
 *
 * - `agent`: Hermes's driver and dialog supervisor. The denylist above applies.
 * - `credentials`: the stack's credential backend (the Bitwarden broker), which writes a login or
 *   a sign-in session into a page the agent already opened. It gets an allowlist instead.
 */
export type CdpClientRole = 'agent' | 'credentials';

/**
 * The credential client's whole vocabulary, the same as the stack's own browser gateway
 * (`compose/web-browser/gateway/rules.py`, `_CREDENTIALS_ALLOWED`): find the page, attach,
 * run the fill function, write the handover's cookies, reload, detach. `Browser.close` is
 * answered by the relay for every client.
 */
const CREDENTIAL_METHODS = new Set([
  'Target.getTargetInfo',
  'Target.attachToTarget',
  'Target.detachFromTarget',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Network.setCookies',
  'Page.reload',
  'Browser.close',
]);

/** Of those, the ones that act on a page and so must name a session the client attached. */
export const CREDENTIAL_SESSION_METHODS: ReadonlySet<string> = new Set([
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Network.setCookies',
  'Page.reload',
]);

export function blockedMethodReason(
  method: string,
  params?: Record<string, unknown>,
  role: CdpClientRole = 'agent'
): string | null {
  if (role === 'credentials') {
    if (!CREDENTIAL_METHODS.has(method)) return `${APP_NAME}'s browser doesn't allow ${method} for the credential client.`;
    return notFlatReason(method, params);
  }
  if (method === 'Fetch.enable' && isDialogBridgeFetchEnable(params)) return null;
  if (FETCH_ANSWERS.has(method)) return null;
  if (method === 'Target.attachToBrowserTarget') {
    // Sent on a page session too, not only on the browser.
    return `${APP_NAME}'s browser doesn't allow a browser-wide session.`;
  }
  if (method === WRAPPED_CALL) {
    return `${APP_NAME}'s browser doesn't allow ${method}: send each call on a flattened session instead.`;
  }
  if (BLOCKED_METHODS.has(method) || BLOCKED_DOMAINS.some((prefix) => method.startsWith(prefix))) {
    return `${APP_NAME}'s browser doesn't allow ${method}: it reads or changes stored logins and site data.`;
  }
  if (FILE_METHODS.has(method) || FILE_DOMAINS.some((prefix) => method.startsWith(prefix))) {
    return `${APP_NAME}'s browser doesn't allow ${method}: the agent can't open files on this computer through it.`;
  }
  return notFlatReason(method, params);
}

const DOWNLOAD_METHODS = new Set(['Browser.setDownloadBehavior', 'Page.setDownloadBehavior']);

/**
 * The params to forward for `method`. A client that names a download folder could have a page's
 * download written anywhere Chrome can write, over a file already there. So the folder is dropped
 * and anything but `deny` becomes `default`: Chrome's own download folder, which never overwrites.
 * Rewritten, not refused, because Playwright fails to connect when this call fails.
 */
export function forwardedParams(method: string, params: Record<string, unknown>): Record<string, unknown> {
  if (!DOWNLOAD_METHODS.has(method)) return params;
  const { downloadPath: _dropped, behavior, ...rest } = params;
  return { ...rest, behavior: behavior === 'deny' ? 'deny' : 'default' };
}

export interface SitePolicy {
  /** Domains (and their subdomains) the agent may not open. */
  blocked: string[];
  /** When not empty, the only domains (and subdomains) the agent may open. */
  allowed: string[];
}

/** Email, password managers, payments and banks: blocked until the user says otherwise. */
export const DEFAULT_BLOCKED_SITES: readonly string[] = [
  'mail.google.com',
  'myaccount.google.com',
  'passwords.google.com',
  'outlook.live.com',
  'outlook.office.com',
  'outlook.office365.com',
  'mail.yahoo.com',
  'mail.proton.me',
  'icloud.com',
  '1password.com',
  'bitwarden.com',
  'lastpass.com',
  'dashlane.com',
  'keepersecurity.com',
  'paypal.com',
  'venmo.com',
  'wise.com',
  'stripe.com',
  'coinbase.com',
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'citi.com',
  'capitalone.com',
  'americanexpress.com',
  'schwab.com',
  'fidelity.com',
  'vanguard.com',
];

/** Schemes that never leave the page or the network: always fine. */
const NEUTRAL_SCHEMES = new Set(['about:', 'data:', 'blob:', 'javascript:']);

/** Normalise a user-entered site to a bare host: "https://Example.com/x" → "example.com". */
export function normalizeSite(entry: string): string | null {
  const trimmed = entry.trim().toLowerCase().replace(/^\*\./, '');
  if (!trimmed) return null;
  try {
    const host = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).hostname;
    return host.replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

function hostMatches(host: string, site: string): boolean {
  return host === site || host.endsWith(`.${site}`);
}

/**
 * `null` when the credential client may write `cookies` into a page at `pageUrl`, otherwise why
 * not. Each cookie's domain (or its `url`'s host) must be the page's host or a parent of it, as
 * the broker itself selects them (`cookie_domain_allowed` in its `origins.py`), and must pass the
 * site policy. A handover can then only add to the session of the page it signs in to.
 */
export function blockedCookiesReason(cookies: unknown, pageUrl: string | undefined, policy: SitePolicy): string | null {
  const refused = `${APP_NAME}'s browser only takes cookies for the page they are written into.`;
  let pageHost: string;
  try {
    pageHost = new URL(pageUrl ?? '').hostname.toLowerCase();
  } catch {
    return refused;
  }
  if (!pageHost || !Array.isArray(cookies)) return refused;
  for (const cookie of cookies) {
    if (!cookie || typeof cookie !== 'object') return refused;
    const { domain, url } = cookie as { domain?: unknown; url?: unknown };
    let host: string;
    if (typeof domain === 'string' && domain) {
      host = domain.toLowerCase().replace(/^\./, '');
    } else if (typeof url === 'string') {
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        return refused;
      }
    } else {
      return refused;
    }
    // A parent domain needs a dot of its own: "com" would cover every .com site.
    const related = host === pageHost || (host.includes('.') && pageHost.endsWith(`.${host}`));
    if (!related) return refused;
    const reason = blockedUrlReason(`https://${host}/`, policy);
    if (reason) return reason;
  }
  return null;
}

/** `null` when the agent may open `url`, otherwise why not. */
export function blockedUrlReason(url: string, policy: SitePolicy): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null; // Not a URL Chrome would navigate to either.
  }
  if (NEUTRAL_SCHEMES.has(parsed.protocol)) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `${APP_NAME}'s browser doesn't open ${parsed.protocol} pages.`;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const blocked = policy.blocked.find((site) => hostMatches(host, site));
  if (blocked) return `${blocked} is on ${APP_NAME}'s blocked-sites list.`;
  if (policy.allowed.length && !policy.allowed.some((site) => hostMatches(host, site))) {
    return `${host} isn't on ${APP_NAME}'s allowed-sites list.`;
  }
  return null;
}
