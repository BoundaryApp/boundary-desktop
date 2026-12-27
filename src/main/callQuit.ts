import type { MessageBoxOptions } from 'electron';
import { handle } from './ipc';
import { onPageGone, type PageEvents } from './services/windows';
import { APP_NAME } from '../shared/buildIdentity';

type ShowDialog = (options: MessageBoxOptions) => Promise<{ response: number }>;

/** The parts of the main window the quit dialog needs. */
export interface QuitWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

let callLive = false;
let asking = false;
/** The page that last said a call is on; its going away ends the call. */
let liveSender: PageEvents | null = null;

export function setCallLive(live: boolean): void {
  callLive = live;
  if (!live) liveSender = null;
}

export function isCallLive(): boolean {
  return callLive;
}

function clearLiveFrom(page: PageEvents): void {
  if (liveSender === page) setCallLive(false);
}

/** The renderer reports whether a call is on. It sends false then true when switching calls. */
export function registerCallHandlers(): void {
  handle('calls:live', (event, live: unknown) => {
    if (typeof live !== 'boolean') throw new Error('calls:live takes a boolean.');
    setCallLive(live);
    const sender = event.sender;
    if (live && sender) {
      liveSender = sender;
      // Clear the flag when this page closes, crashes or loads another page, since it can't say so itself.
      onPageGone(sender, clearLiveFrom);
    }
  });
}

/**
 * How to show the quit dialog: as a sheet on the main window, shown and focused first when it's
 * hidden (the desktop button keeps a call running with the window closed), or with no parent when
 * there's no window.
 */
export function quitDialogOn<W extends QuitWindow>(
  win: W | null | undefined,
  sheet: (win: W, options: MessageBoxOptions) => Promise<{ response: number }>,
  plain: ShowDialog
): ShowDialog {
  return (options) => {
    if (!win || win.isDestroyed()) return plain(options);
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    return sheet(win, options);
  };
}

/**
 * Whether quitting may go ahead. True at once with no call live and no warnings. Otherwise it
 * asks, and answers true only for Quit; a dialog that fails counts as Cancel. During a call the
 * dialog keeps its call wording and lists the warnings under it. While the dialog is open a
 * further call answers false without asking again.
 */
export async function confirmQuit(show: ShowDialog, warnings: string[]): Promise<boolean> {
  if (!callLive && warnings.length === 0) return true;
  if (asking) return false;
  asking = true;
  try {
    const { response } = await show({
      type: 'question',
      message: callLive ? "You're in a call" : `Quit ${APP_NAME}?`,
      detail: [...(callLive ? ['Quitting leaves it.'] : []), ...warnings].join('\n\n'),
      buttons: ['Quit', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    });
    return response === 0;
  } catch {
    return false;
  } finally {
    asking = false;
  }
}
