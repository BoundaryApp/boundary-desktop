/** Fired with `{ circleKey }` after this device's notification preferences for a Circle are saved. */
const NOTIFY_PREFS_EVENT = 'boundary:circle-notify-prefs';

/** Tells open views that a Circle's notification preferences changed, so they read them again. */
export function announceNotifyPrefs(circleKey: string): void {
  window.dispatchEvent(new CustomEvent(NOTIFY_PREFS_EVENT, { detail: { circleKey } }));
}

/** Calls `listener` with the Circle key each time `announceNotifyPrefs` runs; returns a remover. */
export function onNotifyPrefs(listener: (circleKey: string) => void): () => void {
  const handle = (event: Event): void => listener((event as CustomEvent<{ circleKey: string }>).detail.circleKey);
  window.addEventListener(NOTIFY_PREFS_EVENT, handle);
  return () => window.removeEventListener(NOTIFY_PREFS_EVENT, handle);
}
