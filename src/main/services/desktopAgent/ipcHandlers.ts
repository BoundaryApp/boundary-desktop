import { Menu, type BrowserWindow } from 'electron';
import { AGENT_BUTTON_CORNERS } from '../../../shared/types/desktopAgent';
import { handle, handleResult } from '../../ipc';
import {
  desktopAgentOn,
  desktopAgentState,
  setDesktopAgentOn,
  storedShortcut,
  thisBuild,
  type DesktopAgentStore,
} from './desktopAgentSetting';
import {
  buttonMenuTemplate,
  buttonWindow,
  dragButton,
  dropButton,
  isButtonHidden,
  moveButtonToCorner,
  setButtonHidden,
  type ButtonCorner,
} from './desktopAgentWindows';
import { panelShortcutError, registerPanelShortcut } from './panelShortcut';

const CORNER_NAMES = Object.keys(AGENT_BUTTON_CORNERS) as ButtonCorner[];

/** A point from the page, or null when it isn't two finite numbers. */
function point(value: unknown): { x: number; y: number } | null {
  const { x, y } = (value ?? {}) as { x?: unknown; y?: unknown };
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/**
 * The switch, and what the page asks of the desktop windows (ADR 0058 §5, §10, §11, §17).
 * `startDesktopAgent` registers these; `showWindow` brings Boundary's window forward for ⤢.
 */
export function registerDesktopAgentSettingHandlers(store: DesktopAgentStore, showWindow: () => void): void {
  handle('desktop-agent:get', () => ({
    ...desktopAgentState(store, process.platform, thisBuild()),
    hidden: isButtonHidden(),
    shortcut: storedShortcut(store),
  }));
  handleResult('desktop-agent:set-shortcut', (_event, value: unknown) => {
    if (value !== null && typeof value !== 'string') return { success: false, error: 'Expected a shortcut or none.' };
    const accelerator = value as string | null;
    const refused = accelerator === null ? null : panelShortcutError(accelerator);
    if (refused) return { success: false, error: refused };
    const result = desktopAgentOn(store) ? registerPanelShortcut(accelerator) : { ok: true };
    if (!result.ok) {
      store.set('desktopAgentShortcut', null);
      return { success: false, error: result.error ?? 'That shortcut can’t be used.' };
    }
    store.set('desktopAgentShortcut', accelerator);
    return { success: true };
  });
  handleResult('desktop-agent:set', (_event, on: unknown) => {
    if (typeof on !== 'boolean') return { success: false, error: 'Expected on or off.' };
    setDesktopAgentOn(store, process.platform, thisBuild(), on);
    return { success: true };
  });
  handleResult('desktop-agent:set-hidden', (_event, hidden: unknown) => {
    if (typeof hidden !== 'boolean') return { success: false, error: 'Expected shown or hidden.' };
    setButtonHidden(hidden);
    return { success: true };
  });
  handle('desktop-agent:drag', (_event, center: unknown) => {
    const at = point(center);
    if (at) dragButton(at);
  });
  handle('desktop-agent:drop', (_event, center: unknown) => {
    const at = point(center);
    return at ? dropButton(at) : null;
  });
  handle('desktop-agent:corner', (_event, corner: unknown) => {
    if (CORNER_NAMES.includes(corner as ButtonCorner)) moveButtonToCorner(corner as ButtonCorner);
  });
  handle('desktop-agent:show-window', () => showWindow());
  handle('desktop-agent:context-menu', () => {
    const window = buttonWindow() as BrowserWindow | undefined;
    Menu.buildFromTemplate(buttonMenuTemplate()).popup(window ? { window } : {});
  });
}
