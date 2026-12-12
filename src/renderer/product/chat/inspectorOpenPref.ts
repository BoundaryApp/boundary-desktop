import { useEffect, useState } from 'react';
import { createStoredValue, type StoredValueCodec } from '../../lib/valueStore';

// Whether the chat inspector is open on a wide window (ADR 0069 §2). Only the renderer reads it,
// so localStorage is the store, as for the busy-send choice. Closed unless the user opened it.

export const INSPECTOR_OPEN_STORAGE_KEY = 'boundary:inspector-open';

/** The width from which the inspector sits beside the center pane instead of over it. */
export const INSPECTOR_SIDE_QUERY = '(min-width: 1280px)';

// Stored as "open" or "closed", as it was before this used lib/valueStore. Anything else reads closed.
const OPEN_CLOSED_CODEC: StoredValueCodec<boolean> = {
  parse: (raw) => raw === 'open',
  stringify: (open) => (open ? 'open' : 'closed'),
};

const inspectorOpen = createStoredValue<boolean>(
  INSPECTOR_OPEN_STORAGE_KEY,
  false,
  (value): value is boolean => typeof value === 'boolean',
  OPEN_CLOSED_CODEC
);

/** The stored choice and a setter that stores it and updates every mounted reader. */
export function useInspectorOpenPref(): [boolean, (next: boolean) => void] {
  return [inspectorOpen.use(), inspectorOpen.set];
}

/** @internal Vitest only: read storage again on next use. */
export function resetInspectorOpenPrefForTests(): void {
  inspectorOpen.reset();
}

/**
 * Whether the window is wide enough for the inspector to sit beside the center pane. Without
 * `matchMedia` (tests) it counts as wide.
 */
export function useInspectorBeside(): boolean {
  const query = (): MediaQueryList | null =>
    typeof window.matchMedia === 'function' ? window.matchMedia(INSPECTOR_SIDE_QUERY) : null;
  const [beside, setBeside] = useState(() => query()?.matches ?? true);

  useEffect(() => {
    const list = query();
    if (!list) return;
    const onChange = () => setBeside(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, []);

  return beside;
}
