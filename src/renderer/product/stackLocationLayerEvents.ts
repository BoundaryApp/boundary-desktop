import { useEffect, useRef } from 'react';

const OPEN_EVENT = 'boundary:open-stack-location';

export interface StackLocationLayerRequest {
  /** The card to start on: **Use another computer…** opens on Another computer. */
  choice?: 'local' | 'ssh';
}

/**
 * Opens **Where the agent stack runs** as a layer over whatever screen shows. The start-up
 * screen uses it, since Settings can't be reached while the stack isn't up.
 */
export function openStackLocationLayer(request: StackLocationLayerRequest = {}): void {
  window.dispatchEvent(new CustomEvent<StackLocationLayerRequest>(OPEN_EVENT, { detail: request }));
}

export function useStackLocationLayerRequests(onOpen: (request: StackLocationLayerRequest) => void): void {
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  useEffect(() => {
    const listener = (event: Event) => openRef.current((event as CustomEvent<StackLocationLayerRequest>).detail ?? {});
    window.addEventListener(OPEN_EVENT, listener);
    return () => window.removeEventListener(OPEN_EVENT, listener);
  }, []);
}
