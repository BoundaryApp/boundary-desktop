import type { CallbackState } from '../../../shared/stackCapabilities';

/**
 * The callback state of the open SSH link, as activeStack publishes it (remote stack plan,
 * phase 6b). Kept apart from activeStack so capabilities can read it without loading the
 * stack store.
 */
let current: CallbackState | null = null;
const listeners = new Set<(state: CallbackState | null) => void>();

/**
 * Whether the SSH host's containers reach this computer. Null for a local stack, before the first
 * probe, once reconnecting stopped, and while the `BOUNDARY_STACK_CALLBACKS` feature flag is off.
 * While reconnecting it keeps the last probe's answer.
 */
export function getCallbackState(): CallbackState | null {
  return current;
}

/** Calls `listener` on each change of {@link getCallbackState}; returns the unsubscribe. */
export function onCallbackStateChange(listener: (state: CallbackState | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** For activeStack: the open link's state changed, or there is no link any more (null). */
export function publishCallbackState(state: CallbackState | null): void {
  if (JSON.stringify(current) === JSON.stringify(state)) return;
  current = state;
  for (const listener of listeners) {
    try {
      listener(state);
    } catch {
      // A listener's failure (a broadcast to a closing window) doesn't stop the others.
    }
  }
}
