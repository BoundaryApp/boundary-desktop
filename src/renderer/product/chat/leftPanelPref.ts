import { createStoredValue, RAW_STRING_CODEC, type StoredValueCodec } from '../../lib/valueStore';

// Whether the chat screen's left panel is pinned beside the chat (ADR 0084 §1, quiet start spec
// decision 1). Only the renderer reads it, so localStorage is the store, as for the inspector's
// open state (ADR 0069 §2).
//
// A new install starts hidden and an existing one pinned, since its user already had the rail
// open. Nothing stored means an install from before this choice existed, so it reads pinned; the
// setup flow stores "hidden" first on a new install (`markLeftPanelNewInstall`).

export const LEFT_PANEL_STORAGE_KEY = 'boundary:left-panel';

type LeftPanelState = 'pinned' | 'hidden';

const leftPanel = createStoredValue<LeftPanelState>(
  LEFT_PANEL_STORAGE_KEY,
  'pinned',
  (value): value is LeftPanelState => value === 'pinned' || value === 'hidden',
  RAW_STRING_CODEC as StoredValueCodec<LeftPanelState>
);

function stored(): string | null {
  try {
    return window.localStorage.getItem(LEFT_PANEL_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Whether the panel is pinned, and a setter that stores the choice and updates every reader. */
export function useLeftPanelPinned(): [boolean, (pinned: boolean) => void] {
  return [leftPanel.use() === 'pinned', setLeftPanelPinned];
}

function setLeftPanelPinned(pinned: boolean): void {
  const next: LeftPanelState = pinned ? 'pinned' : 'hidden';
  // The store skips a value it already holds, so write the first choice here as well.
  if (stored() === null) {
    try {
      window.localStorage.setItem(LEFT_PANEL_STORAGE_KEY, next);
    } catch {
      // Storage is unavailable; the choice lasts until the window closes.
    }
  }
  leftPanel.set(next);
}

/**
 * Called while setup runs on a new install: the chat then opens as one column. Does nothing once
 * a choice is stored, so an existing install keeps its panel.
 */
export function markLeftPanelNewInstall(): void {
  if (stored() === null) setLeftPanelPinned(false);
}

/**
 * Called when the chat screen opens: an install with nothing stored keeps the pinned panel it
 * had, and storing it stops a later setup run from hiding it.
 */
export function settleLeftPanel(): void {
  if (stored() === null) setLeftPanelPinned(leftPanel.get() === 'pinned');
}

/** @internal Vitest only: read storage again on next use. */
export function resetLeftPanelPrefForTests(): void {
  leftPanel.reset();
}
