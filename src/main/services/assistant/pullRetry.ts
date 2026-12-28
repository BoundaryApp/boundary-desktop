import { errorText } from '../../../shared/utils/errorText';
/**
 * `compose up` pulls every missing image in one run and stops at the first failed request, so a
 * single dropped connection to a registry ends a first install or a pin upgrade. Running `up`
 * again resumes: layers that finished downloading are kept.
 */

/** Waits before the second and third tries. */
export const PULL_RETRY_DELAYS_MS = [5_000, 15_000] as const;

// Failures of the connection itself, as Docker and Podman word them.
const NETWORK_FAILURE =
  /TLS handshake timeout|i\/o timeout|connection reset by peer|unexpected EOF|request canceled while waiting for connection|Client\.Timeout exceeded|no such host|server misbehaving|Temporary failure in name resolution|network is unreachable|503 Service Unavailable|502 Bad Gateway|504 Gateway Timeout/i;

// The failure came from talking to a registry, not from starting a container.
const REGISTRY_REQUEST = /https?:\/\/|\bpull|\bregistry|\bblobs?\b|\bmanifests?\b|download failed/i;

// A retry won't help: a rate limit gets worse with more requests, and a compose run that hit
// its own time limit has already spent minutes.
const NOT_RETRIED = /toomanyrequests|too many requests|rate limit|Compose timed out/i;

export function isTransientPullError(error: unknown): boolean {
  const message = errorText(error);
  return !NOT_RETRIED.test(message) && NETWORK_FAILURE.test(message) && REGISTRY_REQUEST.test(message);
}

/**
 * Run `run`; while it fails on a transient registry error, wait and run it again, up to
 * `PULL_RETRY_DELAYS_MS.length` more times. Any other failure, or the last one, is thrown as is.
 */
export async function withPullRetry<T>(
  run: () => Promise<T>,
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const delayMs = PULL_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || !isTransientPullError(error)) throw error;
      onRetry?.(error, attempt + 1, delayMs);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
