import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appChoiceStorage,
  clearLlmSlot,
  clearOpenAiConfig,
  getLlmConnection,
  getOpenAiOnboardingStatus,
  saveLlmConnection,
} from '../../onboarding/OpenAiOnboardingStore';
import {
  dropAppEntries,
  getAppDefaultModel,
  getAppDefaultSlot,
  getAppFallbacks,
  getAppSharedModel,
  setAppDefault,
  setAppFallbacks,
  readAppInferenceChoice,
  restoreAppInferenceChoice,
  setAppSharedModel,
} from '../appInferenceChoice';
import { MANUAL_LLM_CAPABILITIES, OAUTH_LLM_CAPABILITIES } from '../../../../shared/llmConnectionDefaults';

describe('a shared model as the app default (ADR 0036)', () => {
  const shared = {
    slot: 'peer' as const,
    modelId: 'qwen3-8b',
    peer: { circleId: 'c'.repeat(64), providerId: 'b'.repeat(64) },
  };
  const openRouter = () =>
    saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearOpenAiConfig();
  });

  it('counts as configured with no provider, so setup can finish', async () => {
    expect((await setAppSharedModel(shared)).success).toBe(true);
    const status = await getOpenAiOnboardingStatus();
    expect(status).toMatchObject({ configured: true, appDefault: null, appSharedModel: shared });
    expect(await getLlmConnection()).toBeNull();
  });

  it('refuses a malformed entry', async () => {
    expect((await setAppSharedModel({ slot: 'peer', modelId: 'x' })).success).toBe(false);
    expect((await setAppSharedModel({ ...shared, modelId: ' ' })).success).toBe(false);
    expect(getAppSharedModel()).toBeNull();
  });

  it('replaces a slot default, and a slot default replaces it', async () => {
    await openRouter();
    await setAppSharedModel(shared);
    expect(getAppDefaultSlot()).toBeNull();
    expect((await setAppDefault('openrouter')).success).toBe(true);
    expect(getAppSharedModel()).toBeNull();
    expect(getAppDefaultSlot()).toBe('openrouter');
  });

  it('isn’t displaced by connecting a provider', async () => {
    await setAppSharedModel(shared);
    await openRouter();
    expect(getAppDefaultSlot()).toBeNull();
    expect(getAppSharedModel()).toEqual(shared);
  });

  it('keeps fallbacks, drops one naming the same model, and refuses it as a new one', async () => {
    await openRouter();
    await setAppFallbacks([shared]);
    await setAppSharedModel(shared);
    expect(getAppFallbacks()).toEqual([]);
    await setAppFallbacks([shared, { slot: 'openrouter' }]);
    expect(getAppFallbacks()).toEqual([{ slot: 'openrouter' }]);
  });

  it('drops every fallback when asked to be the only entry', async () => {
    await openRouter();
    await setAppSharedModel(shared);
    await setAppFallbacks([{ slot: 'openrouter' }]);
    expect(getAppFallbacks()).toEqual([{ slot: 'openrouter' }]);
    expect((await setAppSharedModel(shared, { only: true })).success).toBe(true);
    expect(getAppSharedModel()).toEqual(shared);
    expect(getAppFallbacks()).toEqual([]);
  });

  it('goes with the rest when everything is cleared', async () => {
    await setAppSharedModel(shared);
    await clearOpenAiConfig();
    await setAppFallbacks([]);
    expect((await getOpenAiOnboardingStatus()).configured).toBe(false);
  });

  it('refuses setAppDefault on an empty slot', async () => {
    const result = await setAppDefault('openrouter');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Connect that provider/i);
    expect(getAppDefaultSlot()).toBeNull();
  });
});

describe('dropAppEntries with catalog slots (ADR 0074 §8, §9)', () => {
  const shared = {
    slot: 'peer' as const,
    modelId: 'qwen3-8b',
    peer: { circleId: 'c'.repeat(64), providerId: 'b'.repeat(64) },
  };
  const save = (slot: 'provider:huggingface' | 'infrastructure', endpointUrl: string) =>
    saveLlmConnection({
      endpointUrl,
      apiKey: 'key',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
      slot,
    });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearOpenAiConfig();
  });

  it('picks a connected catalog slot before infrastructure when the shared default is gone', async () => {
    await setAppSharedModel(shared);
    await save('infrastructure', 'https://infra.example/v1');
    await save('provider:huggingface', 'https://router.huggingface.co/v1');

    dropAppEntries(() => true, () => false);

    expect(getAppSharedModel()).toBeNull();
    expect(getAppDefaultSlot()).toBe('provider:huggingface');
  });

  it('drops fallbacks naming a provider that left the catalog', async () => {
    await save('provider:huggingface', 'https://router.huggingface.co/v1');
    appChoiceStorage.setFallbacks([
      { slot: 'provider:gone' as never },
      { slot: 'provider:huggingface' },
    ]);

    dropAppEntries(() => false, () => false);

    expect(getAppFallbacks()).toEqual([{ slot: 'provider:huggingface' }]);
  });
});

describe('an app first entry that names a model of its account', () => {
  const openRouter = () =>
    saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearOpenAiConfig();
    await openRouter();
  });

  it('stores the model and serves it in place of the account’s own', async () => {
    expect((await setAppDefault('openrouter', ' qwen/qwen3-8b ')).success).toBe(true);
    expect(getAppDefaultModel()).toBe('qwen/qwen3-8b');
    expect((await getLlmConnection())?.modelId).toBe('qwen/qwen3-8b');
    expect((await getOpenAiOnboardingStatus()).appDefaultModel).toBe('qwen/qwen3-8b');
  });

  it('goes back to the account’s own model when set without one', async () => {
    await setAppDefault('openrouter', 'qwen/qwen3-8b');
    await setAppDefault('openrouter');
    expect(getAppDefaultModel()).toBeNull();
    expect((await getLlmConnection())?.modelId).toBe('anthropic/claude');
    expect((await getOpenAiOnboardingStatus()).appDefaultModel).toBeUndefined();
  });

  it('stores no model for a blank id and refuses one over 200 characters', async () => {
    expect((await setAppDefault('openrouter', ' ')).success).toBe(true);
    expect(getAppDefaultModel()).toBeNull();
    expect((await setAppDefault('openrouter', 'm'.repeat(201))).success).toBe(false);
    expect(getAppDefaultModel()).toBeNull();
  });

  it('is cleared by a shared model or pool taking the first place', async () => {
    await setAppDefault('openrouter', 'qwen/qwen3-8b');
    await setAppSharedModel({ slot: 'confidential', modelId: 'qwen3-8b' });
    expect(getAppDefaultModel()).toBeNull();
  });

  it('survives a read and restore of the choice', async () => {
    await setAppDefault('openrouter', 'qwen/qwen3-8b');
    const choice = readAppInferenceChoice();
    await setAppDefault('openrouter');
    restoreAppInferenceChoice(choice);
    expect(getAppDefaultModel()).toBe('qwen/qwen3-8b');
  });

  it('keeps a promoted fallback’s model when the first entry goes', async () => {
    const gone = { slot: 'peer' as const, modelId: 'm', peer: { circleId: 'c'.repeat(64), providerId: 'b'.repeat(64) } };
    await setAppSharedModel(gone);
    appChoiceStorage.setFallbacks([{ slot: 'openrouter', modelId: 'y/model' }]);
    dropAppEntries((entry) => entry.slot === 'peer', () => true);
    expect(getAppDefaultSlot()).toBe('openrouter');
    expect(getAppDefaultModel()).toBe('y/model');
  });

  it('is cleared when its account is disconnected', async () => {
    await setAppDefault('openrouter', 'qwen/qwen3-8b');
    await clearLlmSlot('openrouter');
    expect(getAppDefaultModel()).toBeNull();
  });

  it('checks fallbacks against the model the first entry names', async () => {
    await setAppDefault('openrouter', 'qwen/qwen3-8b');
    expect((await setAppFallbacks([{ slot: 'openrouter' }])).success).toBe(true);
    expect(getAppFallbacks()).toEqual([{ slot: 'openrouter' }]);
    expect((await setAppFallbacks([{ slot: 'openrouter', modelId: 'qwen/qwen3-8b' }])).success).toBe(true);
    expect(getAppFallbacks()).toEqual([]);
  });
});
