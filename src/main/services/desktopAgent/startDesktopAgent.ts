import { app, globalShortcut, screen } from 'electron';
import { persistDebugLog } from '../../persistDebugLog';
import { broadcast, getMainWindow } from '../windows';
import { desktopAgentOn, onDesktopAgentChange, storedShortcut, type DesktopAgentStore } from './desktopAgentSetting';
import { closeDesktopAgentWindows, initDesktopAgentWindows } from './desktopAgentWindows';
import { registerDesktopAgentSettingHandlers } from './ipcHandlers';
import { applyPanelShortcut, initPanelShortcut } from './panelShortcut';

/** Hold the stored shortcut for the switch's position, and log one that couldn't be held. */
function holdShortcut(on: boolean, store: DesktopAgentStore): void {
  const result = applyPanelShortcut(on, storedShortcut(store));
  if (!result.ok) persistDebugLog('desktop-agent', 'panel shortcut not held', { error: result.error ?? null });
}

/**
 * The desktop agent at start-up: its shortcut, its windows, the page's handlers, and the one
 * reaction to the switch (ADR 0058 §17). `showWindow` brings Boundary's window forward for ⤢;
 * `togglePanel` is what the shortcut from any app does.
 */
export function startDesktopAgent({
  store,
  showWindow,
  togglePanel,
}: {
  store: DesktopAgentStore;
  showWindow: () => void;
  togglePanel: () => void;
}): void {
  initPanelShortcut({ api: globalShortcut, onPress: togglePanel });
  // Electron takes global shortcuts only once the app is ready.
  void app.whenReady().then(() => holdShortcut(desktopAgentOn(store), store));
  void initDesktopAgentWindows({
    store,
    isOn: () => desktopAgentOn(store),
    whenReady: () => app.whenReady(),
    screen,
    onHiddenChange: (hidden) => broadcast('desktop-agent:hidden', hidden),
  });
  registerDesktopAgentSettingHandlers(store, showWindow);
  onDesktopAgentChange((on) => {
    holdShortcut(on, store);
    broadcast('desktop-agent:changed', on);
    const win = getMainWindow();
    if (win) {
      win.webContents.setBackgroundThrottling(!on);
      // Turned off while hidden: bring the window back before its button goes.
      if (!on && !win.isVisible()) win.show();
    }
    if (!on) closeDesktopAgentWindows();
  });
}
