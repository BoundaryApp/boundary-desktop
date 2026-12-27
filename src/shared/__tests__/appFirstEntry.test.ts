import { describe, expect, it } from 'vitest';
import { appFirstEntry, appFirstModel } from '../appFirstEntry';
import type { InferenceChainEntry } from '../types/inferenceChain';

describe('appFirstEntry', () => {
  it('is the shared model or pool when one is chosen', () => {
    const shared: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };
    expect(appFirstEntry({ appDefault: null, shared })).toBe(shared);
    expect(appFirstEntry({ appDefault: 'local', appDefaultModel: 'x/model', shared })).toBe(shared);
  });

  it('is the default slot with the model it names', () => {
    expect(appFirstEntry({ appDefault: 'openrouter', appDefaultModel: 'x/model', shared: null })).toEqual({
      slot: 'openrouter',
      modelId: 'x/model',
    });
  });

  it('has no modelId when the slot’s own model answers', () => {
    for (const appDefaultModel of [undefined, null, '']) {
      expect(appFirstEntry({ appDefault: 'local', appDefaultModel })).toStrictEqual({ slot: 'local' });
    }
  });

  it('is null when nothing is chosen', () => {
    expect(appFirstEntry({ appDefault: null, appDefaultModel: 'x/model', shared: null })).toBeNull();
  });
});

describe('appFirstModel', () => {
  it('prefers the model the entry names', () => {
    expect(appFirstModel('x/model', 'own')).toBe('x/model');
  });

  it('falls back to the slot’s own model', () => {
    for (const named of [undefined, null, '']) expect(appFirstModel(named, 'own')).toBe('own');
    expect(appFirstModel(null, undefined)).toBeUndefined();
  });
});
