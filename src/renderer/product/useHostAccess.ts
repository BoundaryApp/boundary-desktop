import { useEffect, useState } from 'react';
import { APP_NAME } from '../../shared/buildIdentity';
import type { HostAccessLevel, HostAccessView } from '../../shared/types/hostBridge';

export const HOST_ACCESS_LEVELS: { value: HostAccessLevel; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'standard', label: 'Standard' },
  { value: 'full', label: 'Full access' },
];

/** Shown while Full access is chosen but calls run as Standard (macOS without Full Disk Access). */
export const FULL_ACCESS_WAITING = `Full access starts once ${APP_NAME} has Full Disk Access.`;

/** Full access is chosen and not yet in effect. */
export function fullAccessWaiting(view: HostAccessView): boolean {
  return view.level === 'full' && view.effective !== 'full';
}

/**
 * The host access level and hidden-folder list (ADR 0077), following changes from main. Settings
 * → Computer access and the composer chip read the same view, so a change in one shows in the other.
 * It reads the view again when the window regains focus, so a Full Disk Access grant made in System
 * Settings shows on return; main then tells every other window if the grant or the level in effect
 * changed.
 */
export function useHostAccess(): [HostAccessView | null, (next: HostAccessView) => void] {
  const [view, setView] = useState<HostAccessView | null>(null);
  useEffect(() => {
    let alive = true;
    const read = (): void => void window.electronAPI.hostBridge.getHostAccess().then((next) => alive && setView(next));
    read();
    const off = window.electronAPI.hostBridge.onHostAccess((next) => setView(next));
    window.addEventListener('focus', read);
    return () => {
      alive = false;
      off();
      window.removeEventListener('focus', read);
    };
  }, []);
  return [view, setView];
}
