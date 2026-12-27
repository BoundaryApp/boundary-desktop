import { useCallback } from 'react';
import { createStoredValue } from '../../lib/valueStore';

// What the user collapsed in Who's here (quiet start decision 7): the Channels dock as a whole,
// and each channel or agent row with side chats. Only the renderer reads it, so localStorage is
// the store, as for the left panel's pin. Everything starts open.

export const WHOS_HERE_STORAGE_KEY = 'boundary:whos-here-collapsed';

interface Collapsed {
  dock: boolean;
  /** Row keys from `whosHereRowKey`. */
  rows: string[];
}

const OPEN: Collapsed = { dock: false, rows: [] };

const collapsed = createStoredValue<Collapsed>(
  WHOS_HERE_STORAGE_KEY,
  OPEN,
  (value): value is Collapsed =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Collapsed).dock === 'boolean' &&
    Array.isArray((value as Collapsed).rows) &&
    (value as Collapsed).rows.every((row) => typeof row === 'string')
);

export function whosHereRowKey(kind: 'channel' | 'agent', id: string): string {
  return `${kind}:${id}`;
}

export interface WhosHereCollapse {
  dockOpen: boolean;
  toggleDock: () => void;
  isOpen: (rowKey: string) => boolean;
  toggle: (rowKey: string) => void;
}

/** Stores one row as open or collapsed, or the dock when `rowKey` is null. */
export function setWhosHereOpen(rowKey: string | null, open: boolean): void {
  const now = collapsed.get();
  if (rowKey === null) {
    collapsed.set({ ...now, dock: !open });
    return;
  }
  const rows = now.rows.filter((row) => row !== rowKey);
  collapsed.set({ ...now, rows: open ? rows : [...rows, rowKey] });
}

/** The stored choices, and setters that store them and update every mounted reader. */
export function useWhosHereCollapse(): WhosHereCollapse {
  const state = collapsed.use();
  const toggleDock = useCallback(() => setWhosHereOpen(null, collapsed.get().dock), []);
  const toggle = useCallback(
    (rowKey: string) => setWhosHereOpen(rowKey, collapsed.get().rows.includes(rowKey)),
    []
  );
  const isOpen = useCallback((rowKey: string) => !state.rows.includes(rowKey), [state]);
  return { dockOpen: !state.dock, toggleDock, isOpen, toggle };
}

/** @internal Vitest only: read storage again on next use. */
export function resetWhosHerePrefForTests(): void {
  collapsed.reset();
}
