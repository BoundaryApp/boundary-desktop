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

// What changed since the store started. Newer than the first read, which may still be on its way.
let changed: Partial<DesktopAgentSwitch> = {};

/**
 * **Keep the agent button on the desktop** and whether the button is hidden, shared by every screen
 * that reads it. Asks main once, when first read, and follows its two events from then on. Off
 * until main answers.
 */
const switchStore = createIpcStore<DesktopAgentSwitch>({
  initial: { available: false, on: false, hidden: false, shortcut: null },
  start: (store) => {
    const api = window.electronAPI.desktopAgent;
    changed = {};
    // Not `followMain`: each event carries one field, so the read still supplies the others.
    api.onChanged((on) => change({ on }));
    api.onHiddenChanged((hidden) => change({ hidden }));
    api.get().then((first) => store.set({ ...first, ...changed }), (): void => undefined);
  },
});

function change(fields: Partial<DesktopAgentSwitch>): void {
  changed = { ...changed, ...fields };
  switchStore.update((was) => ({ ...was, ...fields }));
}

export function useDesktopAgentSwitch(): DesktopAgentSwitch {
  return useIpcStore(switchStore);
}

/** Main sends no event for the shortcut, so Settings records the one it saved. */
export function noteDesktopAgentShortcut(shortcut: string | null): void {
  change({ shortcut });
}
