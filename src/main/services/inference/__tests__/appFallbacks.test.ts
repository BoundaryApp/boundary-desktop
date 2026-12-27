import { beforeEach, describe, expect, it } from 'vitest';
import { MANUAL_LLM_CAPABILITIES, OAUTH_LLM_CAPABILITIES } from '../../../../shared/llmConnectionDefaults';
import {
  clearLlmSlot,
  clearOpenAiConfig,
  getOpenAiOnboardingStatus,
  saveLlmConnection,
  saveLocalLlmEndpoint,
} from '../../onboarding/OpenAiOnboardingStore';
import {
  getAppFallbacks,
  restoreAppInferenceChoice,
  setAppFallbacks,
} from '../appInferenceChoice';

describe('app default fallbacks', () => {
  beforeEach(async () => {
    await clearOpenAiConfig();
    // clearOpenAiConfig keeps the fallback list; each test starts from none.
    restoreAppInferenceChoice({ appDefault: null, appDefaultModel: null, shared: null, fallbacks: [] });
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
  });

  it('refuses a provider that is not connected', async () => {
    const result = await setAppFallbacks([{ slot: 'openrouter' }]);
    expect(result.success).toBe(false);
    expect(getAppFallbacks()).toEqual([]);
  });

  it('keeps each slot and model once, never the app default itself, and blank models blank', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    const result = await setAppFallbacks([
      { slot: 'local' },
      { slot: 'openrouter' },
      { slot: 'openrouter', modelId: 'anthropic/claude-sonnet-4' },
      { slot: 'openrouter', modelId: ' google/gemini-3-flash ' },
    ]);
    expect(result.success).toBe(true);
    expect(getAppFallbacks()).toEqual([
      { slot: 'openrouter' },
      { slot: 'openrouter', modelId: 'google/gemini-3-flash' },
    ]);
    expect((await getOpenAiOnboardingStatus()).appFallbacks).toEqual(getAppFallbacks());
  });

  it('keeps a fallback whose provider is disconnected later, so it shows as stale', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    await setAppFallbacks([{ slot: 'openrouter' }]);
    await clearLlmSlot('openrouter');
    expect(getAppFallbacks()).toEqual([{ slot: 'openrouter' }]);
  });

  it('keeps shared models in order, once each, and refuses a malformed one', async () => {
    const peer = { circleId: 'c'.repeat(64), providerId: 'a'.repeat(64) };
    const result = await setAppFallbacks([
      { slot: 'peer', modelId: ' qwen3-8b ', peer },
      { slot: 'peer', modelId: 'qwen3-8b', peer },
      { slot: 'peer', modelId: 'llama', peer: { ...peer, providerId: 'b'.repeat(64) } },
    ]);
    expect(result.success).toBe(true);
    expect(getAppFallbacks()).toEqual([
      { slot: 'peer', modelId: 'qwen3-8b', peer },
      { slot: 'peer', modelId: 'llama', peer: { ...peer, providerId: 'b'.repeat(64) } },
    ]);

    for (const bad of [
      { slot: 'peer' as const, modelId: 'm' },
      { slot: 'peer' as const, modelId: '', peer },
      { slot: 'peer' as const, modelId: 'm', peer: { circleId: 'nope', providerId: peer.providerId } },
    ]) {
      expect((await setAppFallbacks([bad])).success).toBe(false);
    }
    expect(getAppFallbacks()).toHaveLength(2);
  });

  it('keeps a confidential pool once by its trimmed model, and drops one without a model', async () => {
    const result = await setAppFallbacks([
      { slot: 'confidential', modelId: ' qwen ' },
      { slot: 'confidential' },
      { slot: 'confidential', modelId: '  ' },
      { slot: 'confidential', modelId: 'qwen' },
    ]);
    expect(result.success).toBe(true);
    expect(getAppFallbacks()).toEqual([{ slot: 'confidential', modelId: 'qwen' }]);
  });

  describe('catalog slots', () => {
    const saveHuggingFace = () =>
      saveLlmConnection({
        endpointUrl: 'https://router.huggingface.co/v1',
        apiKey: 'hf-key',
        modelId: 'm',
        provider: 'manual',
        capabilities: MANUAL_LLM_CAPABILITIES,
        slot: 'provider:huggingface',
      });

    it('keeps a configured catalog slot as a fallback', async () => {
      await saveHuggingFace();
      const result = await setAppFallbacks([{ slot: 'local' }, { slot: 'provider:huggingface' }]);
      expect(result.success).toBe(true);
      // local is the app default here, so only the catalog slot is a fallback.
      expect(getAppFallbacks()).toEqual([{ slot: 'provider:huggingface' }]);
    });

    it('refuses a catalog slot that is not configured', async () => {
      const result = await setAppFallbacks([{ slot: 'local' }, { slot: 'provider:huggingface' }]);
      expect(result).toMatchObject({
        success: false,
        error: 'Connect that provider before adding it as a fallback.',
      });
      expect(getAppFallbacks()).toEqual([]);
    });

    it('drops a provider that left the catalog without refusing the save', async () => {
      await saveHuggingFace();
      const result = await setAppFallbacks([
        { slot: 'provider:gone' as never },
        { slot: 'provider:huggingface' },
      ]);
      expect(result.success).toBe(true);
      expect(getAppFallbacks()).toEqual([{ slot: 'provider:huggingface' }]);
    });

    it('refuses a fallback whose slot is not a string, as it does an unknown id', async () => {
      await saveHuggingFace();
      const result = await setAppFallbacks([{ slot: 42 as never }, { slot: 'provider:huggingface' }]);
      expect(result).toMatchObject({
        success: false,
        error: 'Connect that provider before adding it as a fallback.',
      });
      expect(getAppFallbacks()).toEqual([]);
    });
  });
});