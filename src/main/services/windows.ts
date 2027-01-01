import { app, BrowserWindow } from 'electron';
import type { IpcEventChannel } from '../../shared/ipc/channels';
import { fanOut, sendEvent, type EventContents, type IpcEventArgs } from '../ipc';
import { isDesktopAgentWindow } from './desktopAgent/desktopAgentWindows';

function eventWindows(): BrowserWindow[] {
  // The desktop button and panel are drawn by the main window's page and have none of their own.
  return BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed() && !isDesktopAgentWindow(win));
}

/** Send one event to every open window, skipping destroyed ones. */
export function broadcast<C extends IpcEventChannel>(channel: C, ...args: IpcEventArgs<C>): void {
  for (const win of eventWindows()) sendEvent(win.webContents, channel, ...args);
}

/** Every open window as one target. Not `broadcast`, which would tell the payload watches twice. */
export function everyWindow(): EventContents {
  return fanOut(() => eventWindows().map((win) => win.webContents));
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

const pageGoneCallbacks = new WeakMap<object, Set<(page: PageEvents) => void>>();

/**
 * Call `cb(page)` when this page closes, crashes or loads another page. Each page gets one set of
 * listeners however many callers watch it, and every caller's callback runs. Pass a stable `cb`
 * (not a fresh closure per call): watching a page again with the same `cb` adds nothing.
 */
export function onPageGone<P extends PageEvents>(page: P, cb: (page: P) => void): void {
  const known = pageGoneCallbacks.get(page);
  if (known) {
    known.add(cb as (page: PageEvents) => void);
    return;
  }
  const callbacks = new Set([cb as (page: PageEvents) => void]);
  pageGoneCallbacks.set(page, callbacks);
  const gone = () => {
    for (const each of [...callbacks]) each(page);
  };
  page.on('destroyed', gone);
  page.on('render-process-gone', gone);
  page.on('did-start-navigation', (details) => {
    if (isPageNavigation(details)) gone();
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
