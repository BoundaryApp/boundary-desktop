import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Store from 'electron-store';

const applyLlmConnectionToHermes = vi.hoisted(() => vi.fn(async () => ({ success: true })));

vi.mock('../../assistant/AssistantStackService', () => ({
  applyLlmConnectionToHermes,
  isAssistantStackReady: async () => true,
}));
const listRunningTurns = vi.hoisted(() => vi.fn((): unknown[] => []));
vi.mock('../../assistant/hermes/hermesRunningTurns', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listRunningTurns,
}));
vi.mock('../../assistant/hermes/hermesAgentStore', () => ({
  clearSessionInferenceForProvider: vi.fn(),
  retargetSessionInferenceModel: vi.fn(),
}));
vi.mock('../../assistant/hermes/hermesProjects', () => ({
  clearProjectInferenceForProvider: vi.fn(),
  retargetProjectInferenceModel: vi.fn(),
}));

import { registerOnboardingHandlers } from '../ipcHandlers';
import { captureIpcHandlers } from '../../__tests__/captureIpcHandlers';
import {
  clearOpenAiConfig,
  getSlotApiKey,
  saveLlmConnection,
  saveLocalLlmEndpoint,
  saveOAuthCredentials,
  updateLlmModel,
} from '../OpenAiOnboardingStore';
import { getAppDefaultModel, getAppDefaultSlot } from '../../inference/appInferenceChoice';
import { setLastAppliedLlm } from '../../assistant/AssistantStackStore';
import { clearSessionInferenceForProvider } from '../../assistant/hermes/hermesAgentStore';
import { clearProjectInferenceForProvider } from '../../assistant/hermes/hermesProjects';
import { MANUAL_LLM_CAPABILITIES, OAUTH_LLM_CAPABILITIES } from '../../../../shared/llmConnectionDefaults';

type Handler = (input: unknown) => Promise<any>;

const { handler } = captureIpcHandlers();

function handlerFor(channel: string): Handler {
  const fn = handler(channel);
  return (input) => fn({}, input) as Promise<any>;
}

function okChatFetch() {
  return vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'ready' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  );
}

function authorizationOf(fetchMock: ReturnType<typeof okChatFetch>): string | undefined {
  const init = fetchMock.mock.calls[0]?.[1];
  return (init?.headers as Record<string, string> | undefined)?.Authorization;
}

async function connectOpenRouterAsDefault(): Promise<void> {
  await saveOAuthCredentials({
    providerId: 'openrouter',
    providerDisplayName: 'OpenRouter',
    endpointUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-secret',
    authScheme: 'bearer',
    capabilities: OAUTH_LLM_CAPABILITIES,
  });
  await updateLlmModel('openai/gpt-4o', 'openrouter');
}

beforeAll(() => {
  registerOnboardingHandlers();
});

describe('onboarding:save-llm-connection', () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    applyLlmConnectionToHermes.mockClear();
    await clearOpenAiConfig();
  });

  it('does not send the app-default key to a custom endpoint saved with a blank key', async () => {
    await connectOpenRouterAsDefault();
    expect(getAppDefaultSlot()).toBe('openrouter');
    const fetchMock = okChatFetch();
    vi.stubGlobal('fetch', fetchMock);

    await handlerFor('onboarding:save-llm-connection')({
      endpointUrl: 'https://other.example/v1',
      modelId: 'm',
      provider: 'manual',
      providerDisplayName: 'Custom endpoint',
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://other.example/v1/chat/completions');
    expect(authorizationOf(fetchMock)).toBeUndefined();
    expect(await getSlotApiKey('infrastructure')).not.toBe('sk-or-secret');
  });

  it('does not reuse a slot key when the blank-key save points the slot at another URL', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://first.example/v1',
      apiKey: 'sk-first',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });
    const fetchMock = okChatFetch();
    vi.stubGlobal('fetch', fetchMock);

    const result = await handlerFor('onboarding:save-llm-connection')({
      endpointUrl: 'https://second.example/v1',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(authorizationOf(fetchMock)).toBeUndefined();
    expect(result.success).toBe(false);
    expect(await getSlotApiKey('infrastructure')).toBe('sk-first');
  });

  it('reuses the slot key when the blank-key save keeps the slot URL', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://first.example/v1',
      apiKey: 'sk-first',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });
    const fetchMock = okChatFetch();
    vi.stubGlobal('fetch', fetchMock);

    const result = await handlerFor('onboarding:save-llm-connection')({
      endpointUrl: 'https://first.example/v1/',
      modelId: 'other-model',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(authorizationOf(fetchMock)).toBe('Bearer sk-first');
    expect(result.success).toBe(true);
    expect(result.status?.slots.infrastructure?.modelId).toBe('other-model');
  });

  it('saves a keyless local server without borrowing the app-default key', async () => {
    await connectOpenRouterAsDefault();
    const fetchMock = okChatFetch();
    vi.stubGlobal('fetch', fetchMock);

    const result = await handlerFor('onboarding:save-llm-connection')({
      endpointUrl: 'http://127.0.0.1:8080/v1',
      modelId: 'm',
      provider: 'local-manual',
      providerDisplayName: 'Local server',
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(authorizationOf(fetchMock)).toBeUndefined();
    expect(result.success).toBe(true);
    expect(await getSlotApiKey('local')).not.toBe('sk-or-secret');
  });
});

describe('onboarding:update-llm-model', () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    applyLlmConnectionToHermes.mockClear();
    await clearOpenAiConfig();
  });

  it('verifies the new model with the slot key, scheme and extra headers', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://headers.example/v1',
      apiKey: 'sk-headers',
      modelId: 'm',
      provider: 'manual',
      authScheme: 'api-key',
      capabilities: MANUAL_LLM_CAPABILITIES,
      extraHeaders: { 'X-Tenant': 'acme' },
      slot: 'infrastructure',
    });
    const fetchMock = okChatFetch();
    vi.stubGlobal('fetch', fetchMock);

    const result = await handlerFor('onboarding:update-llm-model')({
      modelId: 'other-model',
      slot: 'infrastructure',
    });

    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    expect(headers?.['X-Tenant']).toBe('acme');
    expect(headers?.Authorization).toBe('Api-Key sk-headers');
    expect(result.success).toBe(true);
    expect(result.status?.slots.infrastructure?.modelId).toBe('other-model');
  });
});

describe('onboarding:list-endpoint-models', () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    await clearOpenAiConfig();
  });

  it('lists a stored endpoint with its key and extra headers when the request has no key', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://headers.example/v1',
      apiKey: 'sk-headers',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
      extraHeaders: { 'X-Tenant': 'acme' },
      slot: 'infrastructure',
    });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ data: [{ id: 'm' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await handlerFor('onboarding:list-endpoint-models')({
      baseUrl: 'https://headers.example/v1/',
    });

    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    expect(headers?.Authorization).toBe('Bearer sk-headers');
    expect(headers?.['X-Tenant']).toBe('acme');
    expect(result.success).toBe(true);
  });
});

describe('onboarding:clear-llm-slot', () => {
  beforeEach(async () => {
    applyLlmConnectionToHermes.mockClear();
    await clearOpenAiConfig();
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'llama3',
    });
    await connectOpenRouterAsDefault();
  });

  it('leaves Hermes alone when the cleared slot is not the app default', async () => {
    expect(getAppDefaultSlot()).toBe('local');

    const result = await handlerFor('onboarding:clear-llm-slot')({ slot: 'openrouter' });

    expect(result.success).toBe(true);
    expect(getAppDefaultSlot()).toBe('local');
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
  });

  it('applies the next default to Hermes when the app default is cleared', async () => {
    const result = await handlerFor('onboarding:clear-llm-slot')({ slot: 'local' });

    expect(result.success).toBe(true);
    expect(getAppDefaultSlot()).toBe('openrouter');
    expect(applyLlmConnectionToHermes).toHaveBeenCalledTimes(1);
  });
});

describe('handlers that take a slot (ADR 0074 §3)', () => {
  const baseSave = {
    endpointUrl: 'https://router.huggingface.co/v1',
    apiKey: 'hf-secret',
    modelId: 'm',
    provider: 'huggingface',
    capabilities: MANUAL_LLM_CAPABILITIES,
  };
  const calls: Array<[string, (slot: unknown) => unknown]> = [
    ['onboarding:clear-llm-slot', (slot) => ({ slot })],
    ['onboarding:set-app-default', (slot) => ({ slot })],
    ['onboarding:probe-slot-health', (slot) => ({ slot })],
    ['onboarding:list-configured-endpoint-models', (slot) => ({ slot })],
    ['onboarding:save-llm-connection', (slot) => ({ ...baseSave, slot })],
    ['onboarding:update-llm-model', (slot) => ({ modelId: 'other', slot })],
    ['onboarding:send-llm-test-message', (slot) => ({ message: 'hi', slot })],
  ];
  const rawDocument = () =>
    JSON.stringify(new Store<Record<string, unknown>>({ name: 'openai-onboarding' }).store);

  beforeEach(async () => {
    vi.unstubAllGlobals();
    applyLlmConnectionToHermes.mockClear();
    await clearOpenAiConfig();
    await connectOpenRouterAsDefault();
  });

  for (const [channel, input] of calls) {
    for (const slot of ['provider:evil', '__proto__', 'provider:__proto__', 42]) {
      it(`${channel} refuses ${String(slot)} before touching the store`, async () => {
        const fetchMock = okChatFetch();
        vi.stubGlobal('fetch', fetchMock);
        const before = rawDocument();

        const result = await handlerFor(channel)(input(slot));

        expect(result).toMatchObject({ success: false, error: 'Unknown model source.' });
        expect(rawDocument()).toBe(before);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
      });
    }
  }

  it('saves a connection to a catalog slot', async () => {
    vi.stubGlobal('fetch', okChatFetch());
    const result = await handlerFor('onboarding:save-llm-connection')({
      ...baseSave,
      slot: 'provider:huggingface',
    });
    expect(result.success).toBe(true);
    expect(result.status?.slots['provider:huggingface']?.configured).toBe(true);
    expect(await getSlotApiKey('provider:huggingface')).toBe('hf-secret');
  });

  it('saves a pasted catalog key without verifying it first, encrypted on disk', async () => {
    // A refused key (401) or an account with no credits (402) is still kept (spec: when the key
    // doesn't work); the card's probe after the save reports health.
    const fetchMock = vi.fn(async () => new Response('{"error":"no credits"}', { status: 402 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await handlerFor('onboarding:save-llm-connection')({
      ...baseSave,
      slot: 'provider:huggingface',
      makeDefault: false,
    });

    expect(result.success).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getSlotApiKey('provider:huggingface')).toBe('hf-secret');
    expect(rawDocument()).not.toContain('hf-secret');
    expect(getAppDefaultSlot()).toBe('openrouter');
  });

  it('does not make an unchecked catalog key the default when the caller omits makeDefault', async () => {
    await clearOpenAiConfig();
    vi.stubGlobal('fetch', vi.fn());

    const result = await handlerFor('onboarding:save-llm-connection')({
      ...baseSave,
      slot: 'provider:huggingface',
    });

    expect(result.success).toBe(true);
    expect(result.status?.slots['provider:huggingface']?.configured).toBe(true);
    expect(getAppDefaultSlot()).toBeNull();
  });

  it('still verifies a save to a non-catalog slot and keeps nothing the endpoint refuses', async () => {
    const fetchMock = vi.fn(async () => new Response('denied', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await handlerFor('onboarding:save-llm-connection')({
      endpointUrl: 'https://other.example/v1',
      apiKey: 'sk-other',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(await getSlotApiKey('infrastructure')).toBeNull();
  });

  it('clears chats and pins on a cleared catalog slot and moves the default on', async () => {
    await clearOpenAiConfig();
    await saveLlmConnection({ ...baseSave, slot: 'provider:huggingface' });
    await connectOpenRouterAsDefault();
    expect(getAppDefaultSlot()).toBe('provider:huggingface');
    vi.mocked(clearSessionInferenceForProvider).mockClear();
    vi.mocked(clearProjectInferenceForProvider).mockClear();

    const result = await handlerFor('onboarding:clear-llm-slot')({ slot: 'provider:huggingface' });

    expect(result.success).toBe(true);
    expect(getAppDefaultSlot()).toBe('openrouter');
    expect(clearSessionInferenceForProvider).toHaveBeenCalledWith('provider:huggingface');
    expect(clearProjectInferenceForProvider).toHaveBeenCalledWith('provider:huggingface');
  });
});

describe('moving Hermes to the app default while a reply runs (BD-0376)', () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', okChatFetch());
    await clearOpenAiConfig();
    await saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://127.0.0.1:11434/v1', modelId: 'llama3' });
    await connectOpenRouterAsDefault();
    await handlerFor('onboarding:set-app-default')({ slot: 'openrouter' });
    // What Hermes runs now: OpenRouter's model.
    setLastAppliedLlm({
      slot: 'openrouter',
      endpointUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openai/gpt-4o',
      appliedAt: new Date(0).toISOString(),
    });
    applyLlmConnectionToHermes.mockClear();
    listRunningTurns.mockReturnValue([{ requestId: 'r1', sessionIds: ['s1'] }]);
  });

  it('stores the model a first entry names on its account', async () => {
    const result = await handlerFor('onboarding:set-app-default')({ slot: 'openrouter', modelId: ' qwen/qwen3-8b ' });

    expect(result).toMatchObject({ success: true });
    expect(getAppDefaultSlot()).toBe('openrouter');
    expect(getAppDefaultModel()).toBe('qwen/qwen3-8b');
    expect(result.status?.appDefaultModel).toBe('qwen/qwen3-8b');
  });

  it('saves a model change but leaves Hermes for the next message', async () => {
    const result = await handlerFor('onboarding:update-llm-model')({ slot: 'openrouter', modelId: 'anthropic/claude' });

    expect(result).toMatchObject({ success: true, deferred: true });
    expect(result.status?.slots.openrouter?.modelId).toBe('anthropic/claude');
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
  });

  it('applies a model change at once when no reply is running', async () => {
    listRunningTurns.mockReturnValue([]);
    const result = await handlerFor('onboarding:update-llm-model')({ slot: 'openrouter', modelId: 'anthropic/claude' });

    expect(result.success).toBe(true);
    expect(result.deferred).toBeUndefined();
    expect(applyLlmConnectionToHermes).toHaveBeenCalledTimes(1);
  });

  it('applies a new key for the same model at once, since only llm-proxy changes', async () => {
    const result = await handlerFor('onboarding:save-llm-connection')({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-new',
      modelId: 'openai/gpt-4o',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
      slot: 'openrouter',
    });

    expect(result.success).toBe(true);
    expect(result.deferred).toBeUndefined();
    expect(applyLlmConnectionToHermes).toHaveBeenCalledTimes(1);
  });

  it('defers moving to the next default when the default is cleared', async () => {
    const result = await handlerFor('onboarding:clear-llm-slot')({ slot: 'openrouter' });

    expect(result).toMatchObject({ success: true, deferred: true });
    expect(getAppDefaultSlot()).toBe('local');
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
  });
});
