import { describe, expect, it } from 'vitest';
import { isCatalogSlot, isStoredSlotId, storedSlotIds } from '../inferenceSlots';

describe('inference slot ids', () => {
  it('lists the stored slots in fallback order, catalog slots before infrastructure', () => {
    expect(storedSlotIds()).toEqual(['local', 'openrouter', 'provider:huggingface', 'provider:venice', 'provider:near', 'infrastructure']);
  });

  it('accepts every stored slot id', () => {
    for (const slot of storedSlotIds()) expect(isStoredSlotId(slot)).toBe(true);
  });

  it('refuses ids that are not stored slots', () => {
    for (const value of ['provider:nope', 'peer', 'confidential', '__proto__', 'provider:__proto__', 42, null, undefined]) {
      expect(isStoredSlotId(value)).toBe(false);
    }
  });

  it('recognises catalog slots only when the catalog lists them', () => {
    expect(isCatalogSlot('provider:huggingface')).toBe(true);
    expect(isCatalogSlot('provider:nope')).toBe(false);
    expect(isCatalogSlot('openrouter')).toBe(false);
  });
});
