import { app, BrowserWindow } from 'electron';
import type { IpcEventChannel } from '../../shared/ipc/channels';
import { sendEvent, type IpcEventArgs } from '../ipc';
import { isDesktopAgentWindow } from './desktopAgent/desktopAgentWindows';

/** Send one event to every open window, skipping destroyed ones. */
export function broadcast<C extends IpcEventChannel>(channel: C, ...args: IpcEventArgs<C>): void {
  for (const win of BrowserWindow.getAllWindows()) {
    // The desktop button and panel are drawn by the main window's page and have none of their own.
    if (!win.isDestroyed() && !isDesktopAgentWindow(win)) sendEvent(win.webContents, channel, ...args);
  }
}

declare global {
  var mainWindow: Electron.BrowserWindow | undefined;
}

/** mainWindow.ts records the window it builds here, and clears it when that window closes. */
export function setMainWindow(win: BrowserWindow | undefined): void {
  global.mainWindow = win;
}

/** The parts of a page's webContents that tell when it goes away. */
export interface PageEvents {
  on(event: 'destroyed' | 'render-process-gone', listener: () => void): unknown;
  on(event: 'did-start-navigation', listener: (details: NavigationDetails) => void): unknown;
}

export interface NavigationDetails {
  isMainFrame?: boolean;
  isSameDocument?: boolean;
}

/** A navigation that replaces the page: main frame, and not a hash or history-state change. */
export function isPageNavigation(details: NavigationDetails | undefined): boolean {
  return !!details?.isMainFrame && !details.isSameDocument;
}

const watchedPages = new WeakSet<object>();

/**
 * Call `cb` when this page closes, crashes or loads another page. Watching the same page twice
 * adds no second listener (the first callback stays).
 */
export function onPageGone(page: PageEvents, cb: () => void): void {
  if (watchedPages.has(page)) return;
  watchedPages.add(page);
  page.on('destroyed', cb);
  page.on('render-process-gone', cb);
  page.on('did-start-navigation', (details) => {
    if (isPageNavigation(details)) cb();
  });
}

let mainWindowFactory: (() => Promise<void>) | undefined;

/** index.ts registers the main window factory (mainWindow.ts) here on start-up, so `showMainWindow` can re-create a closed window. */
export function setMainWindowFactory(factory: () => Promise<void>): void {
  mainWindowFactory = factory;
}

/**
 * The main window while it is open. Never another window: the desktop button's windows stay
 * open while the main window is closed, and `getAllWindows()` makes no promise about order.
 */
export function getMainWindow(): BrowserWindow | undefined {
  const win = global.mainWindow;
  return win && !win.isDestroyed() ? win : undefined;
}

/**
 * Bring the main window forward, re-creating it if it was closed (macOS keeps the app running
 * with no window). Resolves to the window, or undefined before the app is ready.
 */
export async function showMainWindow(): Promise<BrowserWindow | undefined> {
  if (!app.isReady()) return undefined;
  const existing = getMainWindow();
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
  } else {
    await mainWindowFactory?.();
  }
  app.focus();
  return getMainWindow();
}
