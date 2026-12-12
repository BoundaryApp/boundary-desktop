import { useEffect, useState } from 'react';
import type { HostAccessLevel, HostAccessView } from '../../shared/types/hostBridge';

/** The levels offered today. Full access is phase 4, so it isn't listed. */
export const HOST_ACCESS_LEVELS: { value: HostAccessLevel; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'standard', label: 'Standard' },
];

/**
 * The host access level and hidden-folder list (ADR 0077), following changes from main. Settings
 * → Computer access and the composer chip read the same view, so a change in one shows in the other.
 */
export function useHostAccess(): [HostAccessView | null, (next: HostAccessView) => void] {
  const [view, setView] = useState<HostAccessView | null>(null);
  useEffect(() => {
    let alive = true;
    void window.electronAPI.hostBridge.getHostAccess().then((next) => alive && setView(next));
    const off = window.electronAPI.hostBridge.onHostAccess((next) => setView(next));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return [view, setView];
}
