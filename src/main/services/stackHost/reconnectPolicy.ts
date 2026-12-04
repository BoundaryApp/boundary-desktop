import type { SshStackHostErrorCode } from './sshStackHost';
import type { SshStackSelectionFailure } from './stackHostSelection';

/** Waits before each reconnect attempt; the last one repeats with no attempt limit. */
export const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000] as const;

/** The wait before attempt `attempt` (0 for the first after a drop). */
export function reconnectDelayMs(attempt: number): number {
  return RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
}

/**
 * Failures waiting won't fix, and sign-ins that keep failing can get this computer banned by the
 * host's sshd. A stopped engine is what a Mac shows until someone logs in, so it retries.
 */
const STOPS: ReadonlySet<SshStackSelectionFailure> = new Set<SshStackSelectionFailure>([
  'host_key_changed',
  'host_key_unconfirmed',
  'key_unavailable',
  'auth_failed',
  'listener_refused',
  'needs_install',
  'needs_upgrade',
  'not_a_stack',
]);

/** True when a reconnect that failed for `reason` ends the loop rather than trying again. */
export function stopsReconnecting(reason: SshStackSelectionFailure, hostError?: SshStackHostErrorCode): boolean {
  if (reason === 'host_failed') return hostError !== 'engine_down';
  return STOPS.has(reason);
}
