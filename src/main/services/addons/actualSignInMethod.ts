import type { ActualSignInMethod } from '../../../shared/types/addons';

// How a remote Actual server signs people in, so the connect sheet asks for the credential that
// works there. Actual's `GET /account/needs-bootstrap` answers without sign-in (checked in
// actualbudget/actual v26.11.0, packages/sync-server/src/app-account.js): `loginMethod` is the
// active method (`password`, `openid` or `header`), and `bootstrapped` is false until someone
// opens the server and sets its password. Only those two fields leave this module.

const PROBE_TIMEOUT_MS = 5_000;

type FetchImpl = (url: string, init: { signal: AbortSignal; redirect: 'error' }) => Promise<Pick<Response, 'ok' | 'json'>>;

/** The probe URL for a server address the user typed, or null when it isn't an http(s) address. */
export function signInProbeUrl(server: string): string | null {
  let url: URL;
  try {
    url = new URL(server.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // Actual can sit under a path prefix behind a proxy, so keep the path and add to it.
  const base = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  return `${url.origin}${base}account/needs-bootstrap`;
}

/** Asks the server how it signs in. Any failure (unreachable, not Actual, odd reply) is `unknown`. */
export async function probeActualSignIn(
  server: string,
  fetchImpl: FetchImpl = fetch,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<ActualSignInMethod> {
  const url = signInProbeUrl(server);
  if (!url) return { method: 'unknown' };
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!res.ok) return { method: 'unknown' };
    const body = (await res.json()) as { status?: unknown; data?: { loginMethod?: unknown; bootstrapped?: unknown } } | null;
    const data = body?.status === 'ok' ? body.data : undefined;
    const method = data?.loginMethod;
    if (method !== 'password' && method !== 'openid' && method !== 'header') return { method: 'unknown' };
    return { method, setUp: data?.bootstrapped !== false };
  } catch {
    return { method: 'unknown' };
  }
}
