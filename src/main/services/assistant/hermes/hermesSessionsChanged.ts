import { broadcast } from '../../windows';

/**
 * Hermes's `sessions.changed` signal, for main-process code that keeps its own copy of a
 * session list (the WebUI list cache). Kept apart from the gateway session so listeners
 * can subscribe without importing it.
 */
type Listener = () => void;

const listeners = new Set<Listener>();

export function onHermesSessionsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitHermesSessionsChanged(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* one listener must not stop the rest */
    }
  }
}

/**
 * Tell every window a turn's end was noted for the chat (its fallback mark, its pool provider),
 * so a chip or transcript showing it fetches the snapshot after the record exists.
 */
const notedListeners = new Set<(sessionIds: string[]) => void>();

/** Main-process listeners for `broadcastInferenceNoted`, called with the same ids. */
export function onInferenceNoted(listener: (sessionIds: string[]) => void): () => void {
  notedListeners.add(listener);
  return () => notedListeners.delete(listener);
}

export function broadcastInferenceNoted(sessionIds: string[]): void {
  broadcast('hermes-chat:inference-noted', { sessionIds });
  for (const listener of notedListeners) {
    try {
      listener(sessionIds);
    } catch {
      /* one listener must not stop the rest */
    }
  }
}

/** Tell every window to list sessions again. */
export function broadcastSessionsChanged(): void {
  broadcast('hermes-chat:sessions-changed');
}
