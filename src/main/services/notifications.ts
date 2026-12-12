import { Notification, type BrowserWindow, type NotificationConstructorOptions } from 'electron';
import { persistDebugLog, serializeError } from '../persistDebugLog';
import { getMainWindow, showMainWindow } from './windows';

/** Held until closed: an unreferenced Notification can be collected before macOS shows it. */
const liveNotifications = new Set<Notification>();
const RETAIN_MS = 10 * 60_000;

/**
 * A notification that this module holds a reference to until it closes or ten minutes pass.
 * `release` drops the reference early.
 */
export function heldNotification(options: NotificationConstructorOptions & { title: string; body: string }): {
  notification: Notification;
  release: () => void;
} {
  const notification = new Notification(options);
  liveNotifications.add(notification);
  const release = () => {
    liveNotifications.delete(notification);
  };
  notification.once('close', release);
  setTimeout(release, RETAIN_MS).unref();
  return { notification, release };
}

/**
 * Shows a notification when the system supports them. A click brings the main window forward,
 * re-opening it if it was closed, and passes it to `onClick` once its page has loaded.
 */
export function showWindowNotification(
  notice: { title: string; body: string },
  onClick?: (win: BrowserWindow) => void
): void {
  if (!Notification.isSupported()) return;
  const { notification, release } = heldNotification({ title: notice.title, body: notice.body });
  notification.once('click', () => {
    release();
    // Metadata only, so a click can be traced: whether the window was open or had to be re-created.
    const window = getMainWindow() ? 'open' : 'created';
    showMainWindow()
      .then((win) => {
        const loading = win?.webContents.isLoading() ?? false;
        persistDebugLog('notifications', 'notification clicked', { window, shown: win !== undefined, loading });
        if (!win || !onClick) return;
        // A re-opened window has no page yet to receive what onClick sends.
        if (loading) win.webContents.once('did-finish-load', () => onClick(win));
        else onClick(win);
      })
      .catch((error: unknown) => {
        persistDebugLog('notifications', 'click could not show the window', serializeError(error));
      });
  });
  notification.show();
}
