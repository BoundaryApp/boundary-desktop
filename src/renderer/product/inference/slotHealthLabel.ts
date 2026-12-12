import type { LlmSlotHealth } from '../../../shared/types/onboarding';

/** The label a connected slot's pill shows for its health; the Inference cards and the chat notice share it. */
export function slotHealthLabel(health: LlmSlotHealth | undefined): string {
  if (health === 'unauthorized') return 'Unauthorized';
  if (health === 'unreachable') return 'Unreachable';
  return 'Connected';
}
