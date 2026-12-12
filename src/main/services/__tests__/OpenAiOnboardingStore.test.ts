import { safeStorage } from 'electron';
import Store from 'electron-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyInferenceSlot,
  clearLlmSlot,
  clearOpenAiConfig,
  ensureV2Document,
  getLlmConnection,
  getOpenAiOnboardingStatus,
  getSlotApiKey,
  getSlotConnectionMaterial,
  getStoredLlmConnectionMaterial,
  saveLlmConnection,
  getSlotLlmConnection,
  storedApiKeys,
  storedMaterialFor,
  saveLocalLlmEndpoint,
  saveOAuthCredentials,
  updateLlmModel,
  writeV1DocumentForTesting,
} from '../onboarding/OpenAiOnboardingStore';
import { getAppDefaultSlot } from '../inference/appInferenceChoice';
import {
  LOCAL_LLM_CAPABILITIES,
  MANUAL_LLM_CAPABILITIES,
  OAUTH_LLM_CAPABILITIES,
} from '../../../shared/llmConnectionDefaults';

/** The options the store module opened its store with, taken before any test resets the mock. */
const onboardingStoreOptions = vi
  .mocked(Store)
  .mock.calls.map(([options]) => options)
  .find((options) => options?.name === 'openai-onboarding');

describe('OpenAiOnboardingStore', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearOpenAiConfig();
  });

  it('is unconfigured by default', async () => {
    expect(await getOpenAiOnboardingStatus()).toEqual({
      configured: false,
      encryptionAvailable: true,
      appDefault: null,
      appFallbacks: [],
      slots: {},
    });
  });

  it('saves a remote manual connection into infrastructure without clobbering later local', async () => {
    const result = await saveLlmConnection({
      endpointUrl: 'https://example.test/v1/',
      apiKey: 'sk-test-key',
      modelId: 'openai/gpt-4o',
      provider: 'manual',
      providerDisplayName: 'Custom endpoint',
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(result.success).toBe(true);
    expect(result.status?.configured).toBe(true);
    expect(result.status?.appDefault).toBe('infrastructure');
    expect(result.status?.slots.infrastructure?.endpointUrl).toBe('https://example.test/v1');
    expect(result.status?.slots.infrastructure?.modelId).toBe('openai/gpt-4o');
    expect(await getSlotApiKey(getAppDefaultSlot())).toBe('sk-test-key');
    expect((await getLlmConnection())?.modelId).toBe('openai/gpt-4o');
  });

  it('keeps Local after OpenRouter is added and does not flip appDefault', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'llama3:latest',
    });
    const oauth = await saveOAuthCredentials({
      providerId: 'openrouter',
      providerDisplayName: 'OpenRouter',
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-persisted',
      authScheme: 'bearer',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    expect(oauth.status?.appDefault).toBe('local');
    expect(oauth.status?.slots.local?.modelId).toBe('llama3:latest');

    // The save handler passes the stored key back in (storedMaterialFor).
    const saved = await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-persisted',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });

    expect(saved.success).toBe(true);
    expect(saved.status?.appDefault).toBe('local');
    expect(saved.status?.slots.local?.modelId).toBe('llama3:latest');
    expect(saved.status?.slots.openrouter?.modelId).toBe('anthropic/claude-sonnet-4');
    expect((await getLlmConnection())?.modelId).toBe('llama3:latest');
    expect((await getSlotConnectionMaterial('openrouter'))?.apiKey).toBe('sk-or-persisted');
  });

  it('still has both slots and appDefault after a store reload', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'openai/gpt-4o',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });

    ensureV2Document();
    const status = await getOpenAiOnboardingStatus();
    expect(status.appDefault).toBe('local');
    expect(status.slots.local?.modelId).toBe('qwen3:14b');
    expect(status.slots.openrouter?.modelId).toBe('openai/gpt-4o');
  });

  it('persists OAuth credentials before model selection on the openrouter slot', async () => {
    const result = await saveOAuthCredentials({
      providerId: 'openrouter',
      providerDisplayName: 'OpenRouter',
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-persisted',
      authScheme: 'bearer',
      capabilities: OAUTH_LLM_CAPABILITIES,
      extraHeaders: { 'HTTP-Referer': 'https://boundary.local' },
    });

    expect(result.success).toBe(true);
    expect(result.status?.configured).toBe(false);
    expect(result.status?.appDefault).toBe('openrouter');
    expect(result.status?.slots.openrouter?.endpointUrl).toBe('https://openrouter.ai/api/v1');
    expect(result.status?.slots.openrouter?.provider).toBe('openrouter');
    expect(result.status?.slots.openrouter?.apiKey?.configured).toBe(true);
    expect(result.status?.slots.openrouter?.modelId).toBeUndefined();
    expect((await getStoredLlmConnectionMaterial())?.apiKey).toBe('sk-or-persisted');
    expect(await getLlmConnection()).toBeNull();
  });

  it('keeps the OpenRouter model when the user signs in again', async () => {
    const oauthInput = {
      providerId: 'openrouter',
      providerDisplayName: 'OpenRouter',
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-first',
      authScheme: 'bearer' as const,
      capabilities: OAUTH_LLM_CAPABILITIES,
    };
    await saveOAuthCredentials(oauthInput);
    await updateLlmModel('openai/gpt-4o', 'openrouter');

    const result = await saveOAuthCredentials({ ...oauthInput, apiKey: 'sk-or-second' });

    expect(result.status?.slots.openrouter?.modelId).toBe('openai/gpt-4o');
    expect(result.status?.configured).toBe(true);
    expect(await getSlotApiKey('openrouter')).toBe('sk-or-second');
  });

  it('classifies IPv6 loopback endpoints as local', () => {
    expect(classifyInferenceSlot({ provider: 'manual', endpointUrl: 'http://[::1]:8080/v1' })).toBe('local');
    expect(classifyInferenceSlot({ provider: 'manual', endpointUrl: 'https://other.example/v1' })).toBe(
      'infrastructure'
    );
  });

  it('updates a selectable model on the app-default slot', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://example.test/v1',
      apiKey: 'sk-test-key',
      modelId: 'openai/gpt-4o',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    const result = await updateLlmModel('anthropic/claude-sonnet-4.6');
    expect(result.success).toBe(true);
    expect(result.status?.slots.infrastructure?.modelId).toBe('anthropic/claude-sonnet-4.6');
  });

  it('requires a key on a blank-key save to a remote slot, leaving the stored connection', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://first.example/v1',
      apiKey: 'sk-first',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    // Reusing the stored key is the caller's job (storedMaterialFor), so the store never copies it.
    const blank = await saveLlmConnection({
      endpointUrl: 'https://first.example/v1/',
      modelId: 'm2',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });
    expect(blank.success).toBe(false);
    expect(blank.error).toBe('Enter an API key.');
    expect(blank.status?.slots.infrastructure?.modelId).toBe('m');
    expect(await getSlotApiKey('infrastructure')).toBe('sk-first');
  });

  it('returns stored material only for the endpoint it was saved with', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://first.example/v1',
      apiKey: 'sk-first',
      modelId: 'm',
      provider: 'manual',
      authScheme: 'api-key',
      capabilities: MANUAL_LLM_CAPABILITIES,
      extraHeaders: { 'X-Tenant': 'acme' },
      slot: 'infrastructure',
    });

    const bySlot = await storedMaterialFor({ slot: 'infrastructure' });
    expect(bySlot).toMatchObject({ apiKey: 'sk-first', authScheme: 'api-key', extraHeaders: { 'X-Tenant': 'acme' } });
    expect(await storedMaterialFor({ slot: 'infrastructure', endpointUrl: 'https://first.example/v1/' })).toMatchObject({
      apiKey: 'sk-first',
    });
    expect(await storedMaterialFor({ slot: 'infrastructure', endpointUrl: 'https://second.example/v1' })).toBeNull();
    expect(await storedMaterialFor({ slot: 'local', endpointUrl: 'https://first.example/v1' })).toBeNull();
    expect(await storedMaterialFor({ endpointUrl: 'https://first.example/v1' })).toMatchObject({ apiKey: 'sk-first' });
    expect(await storedMaterialFor({ endpointUrl: 'https://second.example/v1' })).toBeNull();
    expect(await storedMaterialFor({})).toBeNull();
  });

  it('saves a first keyless local server with a placeholder key', async () => {
    const result = await saveLlmConnection({
      endpointUrl: 'http://127.0.0.1:8080/v1',
      modelId: 'm',
      provider: 'local-manual',
      providerDisplayName: 'Local server',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(result.success).toBe(true);
    expect(result.status?.slots.local?.configured).toBe(true);
    expect(await getSlotApiKey('local')).toBe('local');
  });

  it('disconnects the default and falls back to the other configured visible slot', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'llama3:latest',
    });
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'openai/gpt-4o',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });

    const result = await clearLlmSlot('local');
    expect(result.success).toBe(true);
    expect(result.status?.appDefault).toBe('openrouter');
    expect(result.status?.slots.local).toBeUndefined();
    expect((await getLlmConnection())?.provider).toBe('openrouter');
  });

  it('saves a local LLM endpoint with modelId', async () => {
    const result = await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'llama3:latest',
    });

    expect(result.success).toBe(true);
    expect(result.status?.slots.local?.modelId).toBe('llama3:latest');
    expect(await getSlotApiKey(getAppDefaultSlot())).toBe('ollama');
  });

  it('migrates a v1 local document into the local slot as appDefault', async () => {
    const encryptedApiKey = (await safeStorage.encryptStringAsync('ollama')).toString('base64');
    writeV1DocumentForTesting({
      endpointUrl: 'http://127.0.0.1:11434/v1',
      encryptedApiKey,
      modelId: 'qwen3:14b',
      provider: 'ollama',
      providerDisplayName: 'Ollama',
      authScheme: 'bearer',
      capabilities: LOCAL_LLM_CAPABILITIES,
    });

    const status = await getOpenAiOnboardingStatus();
    expect(status.appDefault).toBe('local');
    expect(status.configured).toBe(true);
    expect(status.slots.local?.modelId).toBe('qwen3:14b');
    expect((await getLlmConnection())?.modelId).toBe('qwen3:14b');
  });

  it('migrates a v1 OpenRouter document into the openrouter slot', async () => {
    const encryptedApiKey = (await safeStorage.encryptStringAsync('sk-or-legacy')).toString('base64');
    writeV1DocumentForTesting({
      endpointUrl: 'https://openrouter.ai/api/v1',
      encryptedApiKey,
      modelId: 'openai/gpt-4o',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });

    const status = await getOpenAiOnboardingStatus();
    expect(status.appDefault).toBe('openrouter');
    expect((await getLlmConnection())?.apiKey).toBe('sk-or-legacy');
  });

  it('migrates a v1 Baseten document into infrastructure', async () => {
    const encryptedApiKey = (await safeStorage.encryptStringAsync('bt-legacy')).toString('base64');
    writeV1DocumentForTesting({
      endpointUrl: 'https://model-abc.api.baseten.co/environments/production/sync/v1',
      encryptedApiKey,
      modelId: 'model-abc',
      provider: 'baseten',
    });

    const status = await getOpenAiOnboardingStatus();
    expect(status.appDefault).toBe('infrastructure');
    expect(status.slots.infrastructure?.provider).toBe('baseten');
    expect((await getLlmConnection())?.modelId).toBe('model-abc');
  });

  it('leaves no v1 root keys behind after migrating, even once defaults are written back', async () => {
    const encryptedApiKey = (await safeStorage.encryptStringAsync('ollama')).toString('base64');
    writeV1DocumentForTesting({
      endpointUrl: 'http://127.0.0.1:11434/v1',
      encryptedApiKey,
      modelId: 'qwen3:14b',
      provider: 'ollama',
      authScheme: 'bearer',
    });
    ensureV2Document();

    // conf fills the store's defaults in on every write; opening the store again with the same
    // defaults makes the mock do the same.
    expect(onboardingStoreOptions?.defaults).toBeDefined();
    const raw = new Store<Record<string, unknown>>(onboardingStoreOptions);
    for (const key of ['endpointUrl', 'encryptedApiKey', 'modelId', 'provider', 'authScheme']) {
      expect(raw.has(key)).toBe(false);
    }
    expect(raw.get('slots')).toHaveProperty('local');
  });

  it('does not save API keys when OS encryption is unavailable', async () => {
    vi.spyOn(safeStorage, 'isAsyncEncryptionAvailable').mockResolvedValue(false);

    const result = await saveLlmConnection({
      endpointUrl: 'https://example.test/v1',
      apiKey: 'sk-test-key',
      modelId: 'openai/gpt-4o',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('OS encryption is not available');
    expect(await getSlotApiKey(getAppDefaultSlot())).toBeNull();
  });
});

describe('catalog provider slots (ADR 0074)', () => {
  const HF = 'provider:huggingface' as const;
  const saveHuggingFace = (makeDefault?: boolean) =>
    saveLlmConnection({
      endpointUrl: 'https://router.huggingface.co/v1',
      apiKey: 'hf-secret-token',
      modelId: 'deepseek-ai/DeepSeek-V4.1-Flash',
      provider: 'huggingface',
      providerDisplayName: 'Hugging Face',
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
      slot: HF,
      ...(makeDefault === undefined ? {} : { makeDefault }),
    });
  const saveOpenRouter = () =>
    saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'openai/gpt-4o',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
  const saveInfrastructure = () =>
    saveLlmConnection({
      endpointUrl: 'https://example.test/v1',
      apiKey: 'sk-infra',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });
  /** The raw document, as electron-store's mock shares it by name. */
  const rawStore = () => new Store<Record<string, any>>({ name: 'openai-onboarding' });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearOpenAiConfig();
  });

  it('stores the key encrypted and shows only a preview in status', async () => {
    const result = await saveHuggingFace();
    expect(result.success).toBe(true);
    const stored = rawStore().get('slots')[HF];
    expect(stored.encryptedApiKey).toBeTruthy();
    expect(stored.encryptedApiKey).not.toBe('hf-secret-token');

    const status = await getOpenAiOnboardingStatus();
    expect(status.slots[HF]).toMatchObject({ configured: true, modelId: 'deepseek-ai/DeepSeek-V4.1-Flash' });
    expect(status.slots[HF]?.apiKey?.configured).toBe(true);
    expect(JSON.stringify(status)).not.toContain('hf-secret-token');
  });

  it('reads the connection back decrypted and lists its key for masking', async () => {
    await saveHuggingFace();
    const connection = await getSlotLlmConnection(HF);
    expect(connection).toMatchObject({
      endpointUrl: 'https://router.huggingface.co/v1',
      apiKey: 'hf-secret-token',
      authScheme: 'bearer',
    });
    expect(await storedApiKeys()).toContain('hf-secret-token');
  });

  it('stores a re-encrypted key in the catalog slot', async () => {
    await saveHuggingFace();
    const before = rawStore().get('slots')[HF].encryptedApiKey;
    vi.spyOn(safeStorage, 'decryptStringAsync').mockImplementation(async (buf: Buffer) => ({
      result: buf.toString('utf-8'),
      shouldReEncrypt: true,
    }));
    vi.spyOn(safeStorage, 'encryptStringAsync').mockImplementation(async (value: string) =>
      Buffer.from(`rotated:${value}`, 'utf-8')
    );
    await getSlotApiKey(HF);
    const after = rawStore().get('slots')[HF].encryptedApiKey;
    expect(after).not.toBe(before);
    expect(Buffer.from(after, 'base64').toString('utf-8')).toBe('rotated:hf-secret-token');
  });

  /** Electron asks to re-encrypt until a value has been rotated once; counts the re-encryptions. */
  const rotateKeysOnce = () => {
    vi.spyOn(safeStorage, 'decryptStringAsync').mockImplementation(async (buf: Buffer) => {
      const text = buf.toString('utf-8');
      const rotated = text.startsWith('rotated:');
      return { result: rotated ? text.slice('rotated:'.length) : text, shouldReEncrypt: !rotated };
    });
    return vi.spyOn(safeStorage, 'encryptStringAsync').mockImplementation(async (value: string) =>
      Buffer.from(`rotated:${value}`, 'utf-8')
    );
  };

  it('stores a re-encrypted saved OpenRouter key, so the next status read leaves it alone', async () => {
    await saveOpenRouter();
    await clearLlmSlot('openrouter');
    const encrypt = rotateKeysOnce();

    expect((await getOpenAiOnboardingStatus()).savedOpenRouterKey).toBeDefined();
    expect(encrypt).toHaveBeenCalledTimes(1);
    const stored = rawStore().get('savedOpenRouterConnection').encryptedApiKey;
    expect(Buffer.from(stored, 'base64').toString('utf-8')).toBe('rotated:sk-or-key');

    await getOpenAiOnboardingStatus();
    expect(encrypt).toHaveBeenCalledTimes(1);
  });

  it('stores a re-encrypted key in a slot whose provider left the catalog', async () => {
    await saveHuggingFace();
    const raw = rawStore();
    raw.set('slots', { 'provider:gone': raw.get('slots')[HF] });
    const encrypt = rotateKeysOnce();

    expect(await storedApiKeys()).toContain('hf-secret-token');
    expect(await storedApiKeys()).toContain('hf-secret-token');
    expect(encrypt).toHaveBeenCalledTimes(1);
    const stored = raw.get('slots')['provider:gone'].encryptedApiKey;
    expect(Buffer.from(stored, 'base64').toString('utf-8')).toBe('rotated:hf-secret-token');
  });

  it('makes the first saved slot the app default unless makeDefault is false', async () => {
    await saveHuggingFace(false);
    expect(getAppDefaultSlot()).toBeNull();
    await saveHuggingFace();
    expect(getAppDefaultSlot()).toBe(HF);
  });

  it('moves the default to openrouter when the default catalog slot is cleared', async () => {
    await saveHuggingFace();
    await saveOpenRouter();
    await saveInfrastructure();
    expect(getAppDefaultSlot()).toBe(HF);

    const result = await clearLlmSlot(HF);
    expect(result.status?.appDefault).toBe('openrouter');
    expect(result.status?.slots[HF]).toBeUndefined();
  });

  it('moves the default to infrastructure when nothing else is configured', async () => {
    await saveHuggingFace();
    await saveInfrastructure();
    const result = await clearLlmSlot(HF);
    expect(result.status?.appDefault).toBe('infrastructure');
  });

  it('picks the catalog slot before infrastructure when openrouter is cleared', async () => {
    await saveOpenRouter();
    await saveInfrastructure();
    await saveHuggingFace();
    expect(getAppDefaultSlot()).toBe('openrouter');
    const result = await clearLlmSlot('openrouter');
    expect(result.status?.appDefault).toBe(HF);
  });

  it('loads a slot whose provider left the catalog, leaving it out of status', async () => {
    await saveHuggingFace();
    const raw = rawStore();
    const slots = raw.get('slots');
    raw.set('slots', { ...slots, 'provider:gone': slots[HF] });
    raw.set('appDefault', 'provider:gone');

    const status = await getOpenAiOnboardingStatus();
    expect(status.appDefault).toBeNull();
    expect(status.configured).toBe(false);
    expect(Object.keys(status.slots)).toEqual([HF]);
    expect(getAppDefaultSlot()).toBeNull();
    expect(await getLlmConnection()).toBeNull();
    expect(raw.get('slots')['provider:gone']).toBeDefined();
  });

  it('keeps a left provider\'s slot on disk through other saves, with its key still masked', async () => {
    await saveHuggingFace();
    const raw = rawStore();
    const slots = raw.get('slots');
    raw.set('slots', { [HF]: slots[HF], 'provider:gone': slots[HF] });
    await clearLlmSlot(HF);
    await saveOpenRouter();

    expect(raw.get('slots')['provider:gone']).toBeDefined();
    expect(await storedApiKeys()).toContain('hf-secret-token');
  });
});
