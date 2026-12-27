import { useEffect, useState } from 'react';
import { isVisibleChatProvider } from '../../../shared/inferenceDisplay';
import { storedSlotIds } from '../../../shared/inferenceSlots';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import type { InferenceSlotId, ListedModel, LlmSlotStatus } from '../../../shared/types/onboarding';

/**
 * Each cloud slot's model listing, for the stack rows' names, context and prices (inference stack
 * spec decision 9). Listings are read once per slot and endpoint while the app runs, so opening
 * Inference again doesn't ask the provider again. A failed read is forgotten so a later open
 * retries, and leaves that slot missing.
 */
const cache = new Map<string, Promise<ListedModel[] | null>>();

function read(slot: InferenceSlotId, endpointUrl: string): Promise<ListedModel[] | null> {
  const key = `${slot}\n${endpointUrl}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = window.electronAPI.onboarding
      .listConfiguredEndpointModels({ slot })
      .then((result) => (result.success ? result.models : null))
      .catch((): null => null)
      .then((models): ListedModel[] | null => {
        if (!models) cache.delete(key);
        return models;
      });
    cache.set(key, pending);
  }
  return pending;
}

/** Every chat slot as an entry, so a list of models to add can read the listings of slots not in the stack. */
export const EVERY_SLOT: readonly InferenceChainEntry[] = storedSlotIds()
  .filter(isVisibleChatProvider)
  .map((slot) => ({ slot }));

/** For tests: forget every listing read so far. */
export function forgetListedModels(): void {
  cache.clear();
}

/** The listings of the configured cloud slots `entries` use; local and shared models have none here. */
export function useListedModels(
  entries: readonly InferenceChainEntry[],
  slots: Partial<Record<InferenceSlotId, LlmSlotStatus>>
): Partial<Record<InferenceSlotId, ListedModel[]>> {
  const [listed, setListed] = useState<Partial<Record<InferenceSlotId, ListedModel[]>>>({});
  const wanted = [
    ...new Set(
      entries.flatMap((entry) =>
        entry.slot === 'peer' || entry.slot === 'confidential' || entry.slot === 'local' || !slots[entry.slot]?.configured
          ? []
          : [`${entry.slot}\n${slots[entry.slot]?.endpointUrl ?? ''}`]
      )
    ),
  ].join('\t');
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    for (const key of wanted.split('\t')) {
      const [slot, endpointUrl] = key.split('\n') as [InferenceSlotId, string];
      void read(slot, endpointUrl).then((models): void => {
        if (live && models) setListed((before) => ({ ...before, [slot]: models }));
      });
    }
    return () => {
      live = false;
    };
  }, [wanted]);
  return listed;
}
