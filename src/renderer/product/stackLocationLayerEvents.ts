import { createAppEvent } from '../lib/appEvent';

const openEvent = createAppEvent<StackLocationLayerRequest | undefined>('boundary:open-stack-location');

export interface StackLocationLayerRequest {
  /** The card to start on: **Use another computer…** opens on Another computer. */
  choice?: 'local' | 'ssh';
}

/**
 * Opens **Where the agent stack runs** as a layer over whatever screen shows. The start-up
 * screen uses it, since Settings can't be reached while the stack isn't up.
 */
export function openStackLocationLayer(request: StackLocationLayerRequest = {}): void {
  openEvent.send(request);
}

export function useStackLocationLayerRequests(onOpen: (request: StackLocationLayerRequest) => void): void {
  openEvent.useListener((request) => onOpen(request ?? {}));
}
