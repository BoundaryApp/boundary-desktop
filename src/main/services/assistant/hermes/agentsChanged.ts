import { broadcast } from '../../windows';

/** Tells every window the agents changed, so open pickers and the inspector list them again. */
export function notifyAgentsChanged(): void {
  broadcast('hermes-agents:changed');
}
