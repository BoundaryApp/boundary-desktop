import { PROVIDER_CATALOG, catalogEntryForSlot, catalogSlotId, type CatalogSlotId } from './providerCatalog';
import type { InferenceSlotId } from './types/onboarding';

/**
 * The stored slots in the order the app default falls back through after a clear (ADR 0074 §8):
 * local, OpenRouter, the catalog's slots in catalog order, then infrastructure.
 */
const STORED_SLOT_IDS: readonly InferenceSlotId[] = [
  'local',
  'openrouter',
  ...PROVIDER_CATALOG.map((entry) => catalogSlotId(entry.id)),
  'infrastructure',
];

const STORED_SLOT_SET: ReadonlySet<string> = new Set(STORED_SLOT_IDS);

export function storedSlotIds(): InferenceSlotId[] {
  return [...STORED_SLOT_IDS];
}

/** True for a slot the store keeps. A `provider:` id counts only while the catalog lists it. */
export function isStoredSlotId(value: unknown): value is InferenceSlotId {
  return typeof value === 'string' && STORED_SLOT_SET.has(value);
}

export function isCatalogSlot(slot: unknown): slot is CatalogSlotId {
  return catalogEntryForSlot(slot) !== undefined;
}
