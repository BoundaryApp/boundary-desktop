import { app } from 'electron';
import { isCallLive } from './callQuit';

/**
 * Why the app can't restart itself to apply a setting now, or null when it can. Under `bun run dev`
 * the relaunched app would be cut off from the dev server. A relaunch armed before a quit the call
 * dialog cancels would fire on the next quit.
 */
export function restartRefusal(): string | null {
  if (!app.isPackaged) return 'Development build: quit and run bun run dev again.';
  if (isCallLive()) return 'End the call first, then restart.';
  return null;
}

/** Quits and opens the app again. The quit path stops the stack first; the relaunch runs once this process exits. */
export function relaunchApp(): void {
  app.relaunch();
  app.quit();
}
