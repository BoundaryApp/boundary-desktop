import { createIpcStore, useIpcStore } from '../../lib/ipcStore';

export interface DesktopAgentSwitch {
  /** Whether this platform has the desktop button (macOS, ADR 0058 §16). */
  available: boolean;
  on: boolean;
  /** **Hide button** was chosen; Settings or the Window menu brings it back (§5). */
  hidden: boolean;
  /** The shortcut that toggles the panel from any app, or null for none (§11). */
  shortcut: string | null;
}

/**
 * **Keep the agent button on the desktop** and whether the button is hidden, shared by every screen
 * that reads it. Asks main once, when first read, and follows its two events from then on. Off
 * until main answers.
 */
const switchStore = createIpcStore<DesktopAgentSwitch>({
  initial: { available: false, on: false, hidden: false, shortcut: null },
  start: (store) => {
    const api = window.electronAPI.desktopAgent;
    // Not `followMain`: each event carries one field, so hearing one can't stand in for the read.
    api.onChanged((on) => store.update((was) => ({ ...was, on })));
    api.onHiddenChanged((hidden) => store.update((was) => ({ ...was, hidden })));
    api.get().then(store.set, (): void => undefined);
  },
});

export function useDesktopAgentSwitch(): DesktopAgentSwitch {
  return useIpcStore(switchStore);
}

/** Main sends no event for the shortcut, so Settings records the one it saved. */
export function noteDesktopAgentShortcut(shortcut: string | null): void {
  switchStore.update((was) => ({ ...was, shortcut }));
}
