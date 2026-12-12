import { useEffect, useRef } from 'react';
import { createAppEvent } from '../../lib/appEvent';
import { isMacPlatform } from '../useAppShortcuts';

const reportEvent = createAppEvent<void>('boundary:report-bug');

/** Open the report sheet from anywhere in the renderer (the rail button). */
export function openBugReport(): void {
  reportEvent.send();
}

/** ⇧⌘B on macOS, Ctrl+Shift+B elsewhere. */
export function isReportShortcut(event: KeyboardEvent, isMac = isMacPlatform()): boolean {
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b';
}

/**
 * Calls `onOpen` for Help › Report a Bug…, its shortcut and `openBugReport`. It listens on its
 * own rather than through `useAppCommand`, because the ready shell that turns keys and menu
 * clicks into commands isn't mounted during setup and start-up, and the Help menu works there.
 */
export function useBugReportRequests(onOpen: () => void): void {
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  reportEvent.useListener(() => openRef.current());
  useEffect(() => {
    const open = () => openRef.current();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isReportShortcut(event)) return;
      event.preventDefault();
      open();
    };
    window.addEventListener('keydown', onKeyDown);
    const offMenu = window.electronAPI?.appMenu?.onCommand((command) => {
      if (command === 'report-bug') open();
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      offMenu?.();
    };
  }, []);
}
