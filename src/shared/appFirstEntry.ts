import type { InferenceChainEntry } from './types/inferenceChain';
import type { InferenceSlotId } from './types/onboarding';

/**
 * The first entry of the app's stack, from the fields that store it: a shared model or pool, else
 * the default slot with the model it names. An entry with no `modelId` uses the slot's own model.
 */
export function appFirstEntry({
  appDefault,
  appDefaultModel,
  shared,
}: {
  appDefault: InferenceSlotId | null;
  appDefaultModel?: string | null;
  shared?: InferenceChainEntry | null;
}): InferenceChainEntry | null {
  if (shared) return shared;
  if (!appDefault) return null;
  return { slot: appDefault, ...(appDefaultModel ? { modelId: appDefaultModel } : {}) };
}

/** The model the app's default slot answers with: the one the first entry names, else the slot's own. */
export function appFirstModel<T extends string | undefined>(
  appDefaultModel: string | null | undefined,
  slotModelId: T
): string | T {
  return appDefaultModel || slotModelId;
}
