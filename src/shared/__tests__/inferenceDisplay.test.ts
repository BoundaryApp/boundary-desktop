import { describe, expect, it } from 'vitest';
import type { ResolvedSessionInference, SessionInferenceMark } from '../types/hermesChat';
import { inferenceSlotLabel, isVisibleChatProvider, servingFallback } from '../inferenceDisplay';

describe('inference slot display', () => {
  it('names a catalog slot after its catalog entry', () => {
    expect(inferenceSlotLabel('provider:huggingface')).toBe('Hugging Face');
  });

  it('keeps the fixed labels', () => {
    expect(inferenceSlotLabel('local')).toBe('Local');
    expect(inferenceSlotLabel('openrouter')).toBe('OpenRouter');
    expect(inferenceSlotLabel('infrastructure')).toBe('Custom');
  });

  it('shows catalog slots in chat choices and hides infrastructure', () => {
    expect(isVisibleChatProvider('provider:huggingface')).toBe(true);
    expect(isVisibleChatProvider('local')).toBe(true);
    expect(isVisibleChatProvider('openrouter')).toBe(true);
    expect(isVisibleChatProvider('infrastructure')).toBe(false);
    expect(isVisibleChatProvider('provider:nope')).toBe(false);
  });
});

describe('servingFallback under the privacy lock', () => {
  const resolved = (privacyLocked: boolean): ResolvedSessionInference =>
    ({
      slot: 'local',
      modelId: 'qwen3:14b',
      configured: true,
      privacyLocked,
      fallbacks: [{ slot: 'openrouter' }, { slot: 'provider:huggingface' }],
    }) as ResolvedSessionInference;
  const mark = (provider: string): SessionInferenceMark =>
    ({ id: 'm1', at: '2026-11-24T00:00:00.000Z', kind: 'fell-back', provider, modelId: 'x/y' }) as SessionInferenceMark;

  it('hides a mark from any cloud provider, catalog slots included', () => {
    expect(servingFallback(resolved(true), [mark('openrouter')])).toBeNull();
    expect(servingFallback(resolved(true), [mark('provider:huggingface')])).toBeNull();
  });

  it('shows a catalog fallback when the chat is not private', () => {
    const last = mark('provider:huggingface');
    expect(servingFallback(resolved(false), [last])).toBe(last);
  });
});
