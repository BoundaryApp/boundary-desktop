import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_POOL_SETTINGS } from '../../../../../shared/types/confidential';
import { MANUAL_LLM_CAPABILITIES, OAUTH_LLM_CAPABILITIES } from '../../../../../shared/llmConnectionDefaults';
import { clearLastAppliedLlm, setLastAppliedLlm } from '../../AssistantStackStore';
import {
  clearOpenAiConfig,
  saveLlmConnection,
  saveLocalLlmEndpoint,
} from '../../../onboarding/OpenAiOnboardingStore';
import { setAppDefault, setAppFallbacks, setAppSharedModel } from '../../../inference/appInferenceChoice';
import type { ProjectInferencePin } from '../../../../../shared/types/inference';
import type { InferenceChainEntry } from '../../../../../shared/types/inferenceChain';
import { setConversationProjectId } from '../hermesChatProjects';
import {
  getStoredHermesProject,
  resetHermesProjectsStoreForTests,
  upsertStoredHermesProject,
} from '../hermesProjectStore';
import {
  resetHermesAgentsStoreForTests,
  setSessionInference,
} from '../hermesAgentStore';
import { beginRunningTurn, poolFloorSent, resetRunningTurnsForTests } from '../hermesRunningTurns';
import { checkInference, takePlace } from './checkInference';
import { resetWorkloadSchedulerForTests } from '../workloadScheduler';

const probeSlotHealth = vi.fn();
const applyLlmConnectionToHermes = vi.fn();

vi.mock('../../../onboarding/probeSlotHealth', () => ({
  probeSlotHealth: (...args: unknown[]) => probeSlotHealth(...args),
}));

let routerPushed = false;
/** The router's latest record per session key, as `latestInferenceRouterServed(key)` reads it. */
let servedBySession: Record<string, Record<string, unknown>> = {};
/** The pool move each session's requests left since it was last taken. */
let pendingMoves: Record<string, string> = {};
/** Sessions whose pool requests were answered by more than one provider since last taken. */
const mixedSessions = new Set<string>();
/** Each take's session key and turn start. */
const takenSince: Array<[string, number]> = [];
const sharedProviderNames = vi.fn();
let providerPrivate = false;
const setInferenceRouterChain = vi.fn();
const setSessionRouterChain = vi.fn();
let routerChain: unknown = null;
vi.mock('../../../inference/inferenceRouterService', () => ({
  inferenceRouterPushed: () => routerPushed,
  setInferenceRouterChain: (...args: unknown[]) => setInferenceRouterChain(...args),
  inferenceRouterChain: () => routerChain,
  setSessionRouterChain: (...args: unknown[]) => setSessionRouterChain(...args),
  sessionRouterChain: (): null => null,
  moveSessionRouterChain: vi.fn(),
  clearSessionRouterChain: vi.fn(),
  setRouterChatGuard: vi.fn(),
  latestInferenceRouterServed: (key: string) => servedBySession[key] ?? null,
  takeInferenceRouterPoolTurn: (key: string, since: number) => {
    takenSince.push([key, since]);
    const moved = pendingMoves[key] ?? null;
    const mixedProviders = mixedSessions.has(key);
    delete pendingMoves[key];
    mixedSessions.delete(key);
    return { moved, mixedProviders };
  },
}));

vi.mock('../../../../../../packages/circles/src/main/circlesService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../packages/circles/src/main/circlesService')>()),
  sharedProviderNames: (...args: unknown[]) => sharedProviderNames(...args),
  ensureCirclesStarted: async (): Promise<void> => undefined,
  sharedModelFacts: () => ({
    running: true,
    identity: 'a'.repeat(64),
    providerName: () => 'Bo',
    providerOnline: () => true,
    providerPrivate: () => providerPrivate,
    providerTrusted: () => true,
    circleJoined: () => true,
    peerOffer: () => ({ 'qwen3-8b': { contextLength: 16_384 } }),
  }),
}));

vi.mock('../../hermesProfileLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hermesProfileLimits')>()),
  lookupModelContextLength: async ({ modelId }: { modelId: string }) => {
    await beforeContextAnswer();
    return modelId === 'qwen3:14b' ? localContext : 200_000;
  },
}));

/** What the local server says `qwen3:14b` holds; undefined when the lookup fails. */
let localContext: number | undefined = 32_768;
let beforeContextAnswer = async (): Promise<void> => undefined;
let remoteStack = false;
vi.mock('../../../stackHost/stackHostLocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stackHost/stackHostLocation')>()),
  isRemoteStackLocation: () => remoteStack,
}));

vi.mock('../workloadLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workloadLimits')>()),
  localTurnServer: async (): Promise<null> => null,
}));
vi.mock('../../AssistantStackService', () => ({
  applyLlmConnectionToHermes: (...args: unknown[]) => applyLlmConnectionToHermes(...args),
  settleHermesApply: async (): Promise<void> => undefined,
  applyLlmSlotToHermes: vi.fn(),
}));

function saveHuggingFace() {
  return saveLlmConnection({
    endpointUrl: 'https://router.huggingface.co/v1',
    apiKey: 'hf-key',
    modelId: 'hf-model',
    provider: 'manual',
    capabilities: MANUAL_LLM_CAPABILITIES,
    slot: 'provider:huggingface',
  });
}

describe('ensureResolvedInferenceReady', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
    clearOpenAiConfig();
    resetHermesAgentsStoreForTests();
    clearLastAppliedLlm();
    resetRunningTurnsForTests();
    resetWorkloadSchedulerForTests();
    routerPushed = false;
    remoteStack = false;
    saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
  });

  it('probes local and refuses cloud fallback when unreachable', async () => {
    probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable' });
    const result = await checkInference('s1');
    expect(result.ok).toBe(false);
    if ('error' in result) {
      expect(result.errorCode).toBe('local-unreachable');
    }
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
  });

  describe('the local-unreachable copy names the chat’s first cloud entry', () => {
    async function unreachableError(fallbacks: InferenceChainEntry[]) {
      probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable' });
      // Neither cloud entry is connected, so the chain stays one direct entry.
      setSessionInference('s1', { provider: 'local', modelId: 'qwen3:14b', fallbacks });
      const result = await checkInference('s1');
      expect(result).toMatchObject({ ok: false, errorCode: 'local-unreachable' });
      return 'error' in result ? result.error : '';
    }

    it('names a catalog provider by its label', async () => {
      expect(await unreachableError([{ slot: 'provider:huggingface' }, { slot: 'openrouter' }])).toBe(
        'Local model unreachable. Retry, or send this message via Hugging Face.'
      );
    });

    it('keeps the OpenRouter copy when OpenRouter is first, or the chat lists no cloud entry', async () => {
      const openRouter = 'Local model unreachable. Retry, or send this message via OpenRouter.';
      expect(await unreachableError([{ slot: 'openrouter' }, { slot: 'provider:huggingface' }])).toBe(openRouter);
      expect(await unreachableError([])).toBe(openRouter);
    });
  });

  it('refuses with no model chosen, except on a stack on another computer, which uses its own', async () => {
    clearOpenAiConfig();
    expect(await checkInference('s1')).toEqual({
      ok: false,
      error: 'No model is chosen, so your message wasn’t sent. Choose one in Inference.',
    });
    remoteStack = true;
    expect(await checkInference('s1')).toEqual({ ok: true });
    expect(probeSlotHealth).not.toHaveBeenCalled();
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
  });

  describe('before switching provider', () => {
    it('refuses without applying when OpenRouter doesn’t answer, and says no more than that', async () => {
      needRestartToOpenRouter();
      probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable', error: 'fetch failed' });
      const onApply = vi.fn();
      expect(await checkInference('s1', onApply)).toEqual({
        ok: false,
        error: 'OpenRouter didn’t answer, so your message wasn’t sent.',
        errorCode: 'provider-unreachable',
      });
      expect(probeSlotHealth).toHaveBeenCalledWith('openrouter');
      expect(onApply).not.toHaveBeenCalled();
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    });

    it('lets a bad key through: the provider answered, and Hermes reports it', async () => {
      needRestartToOpenRouter();
      probeSlotHealth.mockResolvedValue({ success: true, health: 'unauthorized' });
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes).toHaveBeenCalled();
    });

    it('adds no probe to an ordinary send on OpenRouter', async () => {
      needRestartToOpenRouter();
      setLastAppliedLlm({
        slot: 'openrouter',
        endpointUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet-4',
        contextLength: 200_000,
        routed: true,
        alone: true,
        appliedAt: '2026-09-28T00:00:00.000Z',
      });
      routerPushed = true;
      const lookedUp = vi.fn(async () => undefined);
      beforeContextAnswer = lookedUp;
      try {
        expect((await checkInference('s1')).ok).toBe(true);
      } finally {
        beforeContextAnswer = async () => undefined;
      }
      expect(probeSlotHealth).not.toHaveBeenCalled();
      expect(lookedUp).not.toHaveBeenCalled();
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
      expect(setInferenceRouterChain).toHaveBeenCalledOnce();
    });

    it('moves a cloud model applied direct onto the router', async () => {
      needRestartToOpenRouter();
      setLastAppliedLlm({
        slot: 'openrouter',
        endpointUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet-4',
        contextLength: 200_000,
        appliedAt: '2026-09-28T00:00:00.000Z',
      });
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes.mock.calls[0][0]).toMatchObject({ slot: 'openrouter', plan: { kind: 'routed' } });
    });

    it('sizes Hermes again for a cloud model that leaves a chain with a smaller fallback', async () => {
      needRestartToOpenRouter();
      setLastAppliedLlm({
        slot: 'openrouter',
        endpointUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet-4',
        contextLength: 32_768,
        routed: true,
        appliedAt: '2026-09-28T00:00:00.000Z',
      });
      routerPushed = true;
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes.mock.calls[0][0].plan.chain.contextLength).toBe(200_000);
    });

    it('applies a chain that adds a local fallback, whose replies need a longer timeout', async () => {
      needRestartToOpenRouter();
      setSessionInference('s1', {
        provider: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        fallbacks: [{ slot: 'local' }],
      });
      const applied = {
        slot: 'openrouter' as const,
        endpointUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet-4',
        contextLength: 32_768,
        routed: true,
        staleTimeoutS: 180,
        appliedAt: '2026-09-28T00:00:00.000Z',
      };
      setLastAppliedLlm(applied);
      routerPushed = true;
      localContext = 32_768;
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes).toHaveBeenCalledOnce();
      setLastAppliedLlm({ ...applied, staleTimeoutS: 300 });
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes).toHaveBeenCalledOnce();
    });

    it('keeps a cloud model direct where the containers can’t call this computer', async () => {
      needRestartToOpenRouter();
      remoteStack = true;
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes.mock.calls[0][0].plan).toBeUndefined();
      setLastAppliedLlm({
        slot: 'openrouter',
        endpointUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet-4',
        appliedAt: '2026-09-28T00:00:00.000Z',
      });
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes).toHaveBeenCalledOnce();
      expect(setInferenceRouterChain).not.toHaveBeenCalled();
    });

    it('tells the listener before applying, and of a restart only when Hermes restarts', async () => {
      needRestartToOpenRouter();
      probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
      const onApply = vi.fn();
      applyLlmConnectionToHermes.mockImplementation(async (_llm, { onRestart }) => {
        expect(onApply.mock.calls.map((call) => call[2])).toEqual([false]);
        onRestart();
        return { success: true };
      });
      await checkInference('s1', onApply);
      expect(onApply.mock.calls.map((call) => call[2])).toEqual([false, true]);

      onApply.mockClear();
      applyLlmConnectionToHermes.mockResolvedValue({ success: true });
      await checkInference('s1', onApply);
      expect(onApply.mock.calls.map((call) => call[2])).toEqual([false]);
    });
  });

  function needRestartToOpenRouter() {
    saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    setSessionInference('s1', { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4' });
    setLastAppliedLlm({
      slot: 'local',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3:14b',
      appliedAt: '2026-09-28T00:00:00.000Z',
    });
    applyLlmConnectionToHermes.mockResolvedValue({ success: true });
  }

  it("waits rather than restart Hermes under another chat's running turn (G07-3)", async () => {
    needRestartToOpenRouter();
    const other = takePlace('local-chat');
    other.enter();
    other.claim({ kind: 'none' });
    const onRestarting = vi.fn();
    expect(await checkInference('s1', onRestarting)).toEqual({
      ok: false,
      wait: 'switch',
      model: 'anthropic/claude-sonnet-4',
    });
    expect(onRestarting).not.toHaveBeenCalled();
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    other.leave();
    expect((await checkInference('s1')).ok).toBe(true);
  });

  it('applies though a turn that only waits is listed', async () => {
    needRestartToOpenRouter();
    beginRunningTurn('req-held', ['local-chat'], null, 'held');
    expect((await checkInference('s1')).ok).toBe(true);
    expect(applyLlmConnectionToHermes).toHaveBeenCalledOnce();
  });

  it('applies the resolved slot when Hermes is on a different connection', async () => {
    saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    setSessionInference('s1', {
      provider: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4',
    });
    setLastAppliedLlm({
      slot: 'local',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3:14b',
      appliedAt: '2026-09-28T00:00:00.000Z',
    });
    applyLlmConnectionToHermes.mockResolvedValue({ success: true });
    const onRestarting = vi.fn();
    const result = await checkInference('s1', onRestarting);
    expect(onRestarting).toHaveBeenCalled();
    expect(applyLlmConnectionToHermes).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'anthropic/claude-sonnet-4',
        slot: 'openrouter',
      }),
      expect.anything()
    );
    expect(result.ok).toBe(true);
  });

  describe('with app default fallbacks (ADR 0033)', () => {
    async function localThenOpenRouter() {
      await saveLlmConnection({
        endpointUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-key',
        modelId: 'anthropic/claude-sonnet-4',
        provider: 'openrouter',
        capabilities: OAUTH_LLM_CAPABILITIES,
      });
      expect((await setAppFallbacks([{ slot: 'openrouter' }])).success).toBe(true);
      applyLlmConnectionToHermes.mockResolvedValue({ success: true });
    }

    it('does not stop for an unreachable local model, and applies the routed chain', async () => {
      await localThenOpenRouter();
      probeSlotHealth.mockImplementation(async (slot: string) => ({
        success: true,
        health: slot === 'local' ? 'unreachable' : 'reachable',
      }));
      const result = await checkInference('s1');
      expect(result.ok).toBe(true);
      const [connection] = applyLlmConnectionToHermes.mock.calls[0];
      expect(connection).toMatchObject({ slot: 'local', modelId: 'qwen3:14b', plan: { kind: 'routed' } });
      expect(connection.plan.chain.contextLength).toBe(32_768);
      expect(Object.keys(connection.plan.chain.upstreams)).toEqual(['local:qwen3:14b', 'openrouter:']);
    });

    it('only hands the router the chain when Hermes already serves it', async () => {
      await localThenOpenRouter();
      setLastAppliedLlm({
        slot: 'local',
        endpointUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'qwen3:14b',
        contextLength: 32_768,
        routed: true,
        appliedAt: '2026-10-29T00:00:00.000Z',
      });
      routerPushed = true;
      expect((await checkInference('s1')).ok).toBe(true);
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
      expect(setInferenceRouterChain).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'qwen3:14b' }));
    });

    it('refuses before an apply when nothing in the chain answers', async () => {
      await localThenOpenRouter();
      probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable' });
      expect(await checkInference('s1')).toEqual({
        ok: false,
        error: 'Your local model and OpenRouter didn’t answer, so your message wasn’t sent.',
        errorCode: 'provider-unreachable',
      });
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    });

    it('applies again when this run never pointed the proxy at the router', async () => {
      await localThenOpenRouter();
      setLastAppliedLlm({
        slot: 'local',
        endpointUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'qwen3:14b',
        contextLength: 32_768,
        routed: true,
        appliedAt: '2026-10-29T00:00:00.000Z',
      });
      await checkInference('s1');
      expect(applyLlmConnectionToHermes).toHaveBeenCalledTimes(1);
    });

    it("serves a chat override's own fallbacks, not the app default's", async () => {
      await localThenOpenRouter();
      await setAppFallbacks([]);
      setSessionInference('s1', {
        provider: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        fallbacks: [{ slot: 'local' }],
      });
      expect((await checkInference('s1')).ok).toBe(true);
      const [connection] = applyLlmConnectionToHermes.mock.calls[0];
      expect(connection).toMatchObject({ slot: 'openrouter', plan: { kind: 'routed' } });
      expect(Object.keys(connection.plan.chain.upstreams)).toEqual([
        'openrouter:anthropic/claude-sonnet-4',
        'local:',
      ]);
    });

    it('a chat override without fallbacks is one entry: it leaves the fallbacks and keeps the local hard stop', async () => {
      await localThenOpenRouter();
      setSessionInference('s1', { provider: 'local', modelId: 'qwen3:14b' });
      setLastAppliedLlm({
        slot: 'local',
        endpointUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'qwen3:14b',
        routed: true,
        appliedAt: '2026-10-29T00:00:00.000Z',
      });
      probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
      expect((await checkInference('s1')).ok).toBe(true);
      expect(probeSlotHealth).toHaveBeenCalled();
      const [connection] = applyLlmConnectionToHermes.mock.calls[0];
      expect(Object.keys(connection.plan.chain.upstreams)).toEqual(['local:qwen3:14b']);
    });
  });
});

describe('a lone local model behind the model gate (ADR 0035)', () => {
  const appliedLocal = {
    slot: 'local' as const,
    endpointUrl: 'http://127.0.0.1:11434/v1',
    modelId: 'qwen3:14b',
    contextLength: 32_768,
    routed: true,
    appliedAt: '2026-12-30T00:00:00.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
    applyLlmConnectionToHermes.mockResolvedValue({ success: true });
    clearOpenAiConfig();
    resetHermesAgentsStoreForTests();
    clearLastAppliedLlm();
    resetRunningTurnsForTests();
    routerPushed = false;
    remoteStack = false;
    localContext = 32_768;
    saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://127.0.0.1:11434/v1/', modelId: 'qwen3:14b' });
  });

  const send = async (sessionId = 's1') =>
    checkInference(sessionId);

  it('applies it through the router with a limit', async () => {
    expect((await send()).ok).toBe(true);
    const [connection] = applyLlmConnectionToHermes.mock.calls[0];
    expect(connection).toMatchObject({ slot: 'local', plan: { kind: 'routed' } });
    expect(connection.plan.chain.upstreams['local:qwen3:14b'].limit.server).toBe('http://127.0.0.1:11434');
  });

  it('only hands the router the chain once Hermes is on it, after probing the server', async () => {
    setLastAppliedLlm(appliedLocal);
    routerPushed = true;
    expect((await send()).ok).toBe(true);
    expect((await send()).ok).toBe(true);
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    expect(setInferenceRouterChain).toHaveBeenCalledTimes(2);
    expect(probeSlotHealth).toHaveBeenCalledTimes(2);
  });

  it('probes the server while it looks up the context, so a hung one costs one timeout', async () => {
    setLastAppliedLlm(appliedLocal);
    routerPushed = true;
    const probedBeforeAnswer: boolean[] = [];
    beforeContextAnswer = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      probedBeforeAnswer.push(probeSlotHealth.mock.calls.length === 1);
    };
    try {
      expect((await send()).ok).toBe(true);
    } finally {
      beforeContextAnswer = async () => undefined;
    }
    expect(probedBeforeAnswer).toEqual([true]);
    expect(probeSlotHealth).toHaveBeenCalledTimes(1);
  });

  it('stays direct where the containers can’t call this computer, and doesn’t apply again', async () => {
    remoteStack = true;
    setLastAppliedLlm({ ...appliedLocal, routed: false });
    expect((await send()).ok).toBe(true);
    expect((await send()).ok).toBe(true);
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    expect(setInferenceRouterChain).not.toHaveBeenCalled();
  });

  it('doesn’t apply again when the context lookup fails now and then', async () => {
    setLastAppliedLlm(appliedLocal);
    routerPushed = true;
    for (const context of [undefined, 32_768, undefined]) {
      localContext = context;
      expect((await send()).ok).toBe(true);
    }
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    // A length the server does state still counts.
    localContext = 8_192;
    await send();
    expect(applyLlmConnectionToHermes).toHaveBeenCalledTimes(1);
  });

  it('stops every send while the server doesn’t answer, in today’s words', async () => {
    setLastAppliedLlm(appliedLocal);
    routerPushed = true;
    probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable' });
    const refusal = {
      ok: false,
      error: 'Local model unreachable. Retry, or send this message via OpenRouter.',
      errorCode: 'local-unreachable',
    };
    expect(await send()).toEqual(refusal);
    expect(await send()).toEqual(refusal);
    expect(setInferenceRouterChain).not.toHaveBeenCalled();

    // Neither the shared model nor OpenRouter is connected, so local is all that is left.
    setSessionInference('s2', {
      provider: 'local',
      modelId: 'qwen3:14b',
      fallbacks: [{ slot: 'openrouter' }, { slot: 'peer', modelId: 'm' }],
    });
    expect(await send('s2')).toEqual({
      ok: false,
      error: 'Your shared model isn’t available and your local model didn’t answer, so your message wasn’t sent.',
      errorCode: 'local-unreachable',
      sharedUnavailable: true,
    });
  });

  it('refuses nothing under a private reply for an entry that can’t serve', async () => {
    upsertStoredHermesProject({
      id: 'p1',
      name: 'Private',
      inference: { mode: 'local', modelId: 'qwen3:14b', privacyLocalOnly: true },
    } as never);
    setConversationProjectId(['private-chat'], 'p1');
    beginRunningTurn('req-private', ['private-chat'], null);
    setSessionInference('s1', { provider: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'openrouter' }] });
    setLastAppliedLlm(appliedLocal);
    routerPushed = true;
    expect((await send()).ok).toBe(true);
  });

  it('records words sent to a local server elsewhere when the router has no record under the chat’s id', async () => {
    saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://192.168.1.20:11434/v1/', modelId: 'qwen3:14b' });
    setLastAppliedLlm(appliedLocal);
    servedBySession = {};
    const local = { key: 'local:qwen3:14b', entry: { slot: 'local' }, stale: null as null, private: true };
    const { noteWordsCrossing } = await import('../sessionInference');
    routerChain = { entries: [local, { ...local, key: 'openrouter:', entry: { slot: 'openrouter' } }] };
    expect(await noteWordsCrossing('s1', 1_000)).toBe(false);
    routerChain = { entries: [local] };
    expect(await noteWordsCrossing('s1', 1_000)).toBe(true);
    routerChain = null;
  });
});

describe('a chain that lists a confidential pool', () => {
  const pool: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };
  const poolStatus = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
    clearOpenAiConfig();
    resetHermesAgentsStoreForTests();
    clearLastAppliedLlm();
    resetRunningTurnsForTests();
    routerPushed = false;
    saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://127.0.0.1:11434/v1/', modelId: 'qwen3:14b' });
    applyLlmConnectionToHermes.mockResolvedValue({ success: true });
    poolStatus.mockResolvedValue({ serves: true, servesPrivate: false, contextLength: 8_192 });
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential({ poolSettings: () => ({ ...DEFAULT_POOL_SETTINGS, privateFloor: 'B' }), poolStatus });
  });

  afterEach(async () => {
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential(null);
  });

  it('skips a pool nobody serves and serves local alone', async () => {
    poolStatus.mockResolvedValue({ serves: false, servesPrivate: false, contextLength: null });
    setSessionInference('s1', { provider: 'local', modelId: 'qwen3:14b', fallbacks: [pool] });
    const result = await checkInference('s1');
    expect(result).toMatchObject({ ok: true, resolved: { slot: 'local', modelId: 'qwen3:14b' } });
    const [connection] = applyLlmConnectionToHermes.mock.calls[0];
    expect(connection).toMatchObject({ slot: 'local', modelId: 'qwen3:14b' });
    expect(Object.keys(connection.plan.chain.upstreams)).toEqual(['local:qwen3:14b']);
  });

  it('routes a chain whose only fallback is a pool that serves, judged at the private minimum', async () => {
    setSessionInference('s1', { provider: 'local', modelId: 'qwen3:14b', fallbacks: [pool] });
    expect((await checkInference('s1')).ok).toBe(true);
    expect(poolStatus).toHaveBeenCalledWith('qwen', { projectFloor: 'B' });
    const [connection] = applyLlmConnectionToHermes.mock.calls[0];
    expect(connection.plan).toMatchObject({ kind: 'routed' });
    expect(Object.keys(connection.plan.chain.upstreams)).toEqual(['local:qwen3:14b', 'confidential:qwen']);
  });

  it('never probes a pool, and doesn’t stop a send the pool can answer', async () => {
    setSessionInference('s1', { provider: 'local', modelId: 'qwen3:14b', fallbacks: [pool] });
    probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable' });
    expect((await checkInference('s1')).ok).toBe(true);
    expect(probeSlotHealth.mock.calls.map(([slot]) => slot)).not.toContain('confidential');
  });

  it('probes only the slots when the pool can’t serve and nothing answers', async () => {
    poolStatus.mockResolvedValue({ serves: false, servesPrivate: false, contextLength: null });
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    expect((await setAppFallbacks([pool, { slot: 'openrouter' }])).success).toBe(true);
    probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable' });
    expect(await checkInference('s1')).toEqual({
      ok: false,
      error: 'Your local model and OpenRouter didn’t answer, so your message wasn’t sent.',
      errorCode: 'provider-unreachable',
    });
    expect(probeSlotHealth.mock.calls.map(([slot]) => slot)).toEqual(['local', 'openrouter']);
  });

  it('plans and routes an app stack that starts with a pool, with no other fallback', async () => {
    expect((await setAppSharedModel(pool)).success).toBe(true);
    const result = await checkInference('s1');
    expect(result).toMatchObject({ ok: true, resolved: { slot: 'confidential', modelId: 'qwen', providerDisplayName: 'Confidential' } });
    expect(probeSlotHealth).not.toHaveBeenCalled();
    const [connection] = applyLlmConnectionToHermes.mock.calls[0];
    expect(connection).toMatchObject({
      slot: 'confidential',
      modelId: 'qwen',
      endpointUrl: 'https://confidential-pool.invalid',
      plan: { kind: 'routed', chain: { contextLength: 8_192 } },
    });
  });

  it('refuses an app stack that starts with a pool nobody serves', async () => {
    poolStatus.mockResolvedValue({ serves: false, servesPrivate: false, contextLength: null });
    expect((await setAppSharedModel(pool)).success).toBe(true);
    expect(await checkInference('s1')).toEqual({
      ok: false,
      error: 'No added provider serves qwen now. Your message wasn’t sent. You can pick another model in Inference.',
      errorCode: 'apply-failed',
    });
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
  });
});

describe('a private project (ADR 0033 §4)', () => {
  const peer: InferenceChainEntry = {
    slot: 'peer',
    modelId: 'qwen3-8b',
    peer: { circleId: 'circle', providerId: 'bo' },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    clearOpenAiConfig();
    resetHermesAgentsStoreForTests();
    resetHermesProjectsStoreForTests();
    clearLastAppliedLlm();
    resetRunningTurnsForTests();
    routerPushed = false;
    providerPrivate = false;
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    upsertStoredHermesProject({
      id: 'p1',
      name: 'Job Search',
      hostPath: '/tmp/job',
      containerPath: '/opt/projects/job',
      slug: 'job',
      kind: 'host-folder',
      inference: { mode: 'local', modelId: 'qwen3:14b', privacyLocalOnly: true },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    setConversationProjectId(['s1'], 'p1');
    applyLlmConnectionToHermes.mockResolvedValue({ success: true });
    probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
  });

  const pin = (inference: ProjectInferencePin) =>
    upsertStoredHermesProject({ ...getStoredHermesProject('p1')!, inference: { ...inference, privacyLocalOnly: true } });

  it('refuses a one-entry OpenRouter chain and applies nothing', async () => {
    pin({ mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4' });
    const result = await checkInference('s1');
    expect(result).toMatchObject({ ok: false, errorCode: 'private-refused' });
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
  });

  it('refuses a chat already pinned to OpenRouter, and keeps the pin for when Private is off', async () => {
    setSessionInference('s1', { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4' });
    const { getSessionInferenceSnapshot } = await import('../sessionInference');
    expect(await checkInference('s1')).toMatchObject({ ok: false, errorCode: 'private-refused' });
    const snapshot = await getSessionInferenceSnapshot('s1');
    expect(snapshot.override).toMatchObject({ provider: 'openrouter' });
    expect(snapshot.resolved).toMatchObject({ privacyLocked: true, privacyRefused: true });
  });

  it('refuses a cloud app default when the project inherits', async () => {
    pin({ mode: 'inherit' });
    await setAppDefault('openrouter');
    expect(await checkInference('s1')).toMatchObject({ ok: false, errorCode: 'private-refused' });
  });

  it('plans a one-off request about the chat under the same lock', async () => {
    setSessionInference('s1', { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4' });
    const { resolveSessionInference } = await import('../resolveSessionInference');
    const { planSessionChain } = await import('../sessionInference');
    const resolved = await resolveSessionInference('s1');
    expect(await planSessionChain('s1', resolved!)).toMatchObject({ kind: 'refused', privacy: true });
  });

  it('refuses a chain that starts in the cloud, though a private entry follows', async () => {
    pin({ mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4', fallbacks: [{ slot: 'local' }] });
    expect(await checkInference('s1')).toMatchObject({ ok: false, errorCode: 'private-refused' });
  });

  it('cuts a cloud fallback, so an unreachable local model stops without offering it', async () => {
    pin({ mode: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'openrouter' }] });
    probeSlotHealth.mockResolvedValue({ success: true, health: 'unreachable' });
    const result = await checkInference('s1');
    expect(result).toMatchObject({ ok: false, errorCode: 'local-unreachable' });
    expect(JSON.stringify(result)).not.toContain('OpenRouter');
  });

  it('cuts a routed chain to the local model alone once the lock applies', async () => {
    pin({ mode: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'openrouter' }] });
    setLastAppliedLlm({
      slot: 'local',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3:14b',
      contextLength: 32_768,
      routed: true,
      appliedAt: '2026-10-29T00:00:00.000Z',
    });
    routerPushed = true;
    expect((await checkInference('s1')).ok).toBe(true);
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    expect(Object.keys(setInferenceRouterChain.mock.calls[0][0].upstreams)).toEqual(['local:qwen3:14b']);
  });

  it('sends to a shared model whose provider is marked private', async () => {
    providerPrivate = true;
    pin({ mode: 'local', modelId: 'qwen3:14b', fallbacks: [peer, { slot: 'openrouter' }] });
    expect((await checkInference('s1')).ok).toBe(true);
    const { plan } = applyLlmConnectionToHermes.mock.calls[0][0];
    expect(Object.keys(plan.chain.upstreams)).toEqual(['local:qwen3:14b', 'peer:circle:bo:qwen3-8b']);
  });

  it('cuts a shared model whose provider is not marked private', async () => {
    pin({ mode: 'local', modelId: 'qwen3:14b', fallbacks: [peer] });
    expect((await checkInference('s1')).ok).toBe(true);
    expect(Object.keys(applyLlmConnectionToHermes.mock.calls[0][0].plan.chain.upstreams)).toEqual(['local:qwen3:14b']);
  });

  it('gives a wider chat its own chain under a running private turn, and leaves the default', async () => {
    await setAppFallbacks([{ slot: 'openrouter' }]);
    setLastAppliedLlm({
      slot: 'local',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3:14b',
      contextLength: 32_768,
      routed: true,
      appliedAt: '2026-10-29T00:00:00.000Z',
    });
    routerPushed = true;
    beginRunningTurn('private-turn', ['s1'], null);
    expect((await checkInference('other-chat')).ok).toBe(true);
    expect(setInferenceRouterChain).not.toHaveBeenCalled();
    const [key, chain] = setSessionRouterChain.mock.calls[0];
    expect(key).toBe('other-chat');
    expect(Object.keys(chain.upstreams)).toEqual(['local:qwen3:14b', 'openrouter:']);
  });

  it('won’t make an unlocked chat’s pool the default under a running private turn, though the pool serves private projects', async () => {
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential({
      poolSettings: () => DEFAULT_POOL_SETTINGS,
      poolStatus: async () => ({ serves: true, servesPrivate: true, contextLength: 8_192 }),
    });
    try {
      setSessionInference('other-chat', {
        provider: 'local',
        modelId: 'qwen3:14b',
        fallbacks: [{ slot: 'confidential', modelId: 'qwen' }],
      });
      setLastAppliedLlm({
        slot: 'local',
        endpointUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'qwen3:14b',
        contextLength: 8_192,
        routed: true,
        appliedAt: '2026-10-29T00:00:00.000Z',
      });
      routerPushed = true;
      beginRunningTurn('private-turn', ['s1'], null);
      expect((await checkInference('other-chat')).ok).toBe(true);
      expect(setInferenceRouterChain).not.toHaveBeenCalled();
      expect(setSessionRouterChain).toHaveBeenCalledOnce();
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    } finally {
      setInferenceChainConfidential(null);
    }
  });

  describe('Allow level B', () => {
    const pool: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };
    /** Only level B providers serve qwen: a private project reaches them only at floor B. */
    const poolStatus = vi.fn(async (_modelId: string, { projectFloor }: { projectFloor: string }) => ({
      serves: true,
      servesPrivate: projectFloor === 'B',
      contextLength: 8_192,
    }));

    beforeEach(async () => {
      const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
      setInferenceChainConfidential({ poolSettings: () => DEFAULT_POOL_SETTINGS, poolStatus });
    });

    afterEach(async () => {
      const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
      setInferenceChainConfidential(null);
    });

    const allowB = (projectId: string, allowConfidentialLevelB: boolean) => {
      const project = getStoredHermesProject(projectId)!;
      upsertStoredHermesProject({ ...project, inference: { ...project.inference!, allowConfidentialLevelB } });
    };

    it('floor is B when the pin allows level B', async () => {
      pin({ mode: 'local', modelId: 'qwen3:14b', fallbacks: [pool], allowConfidentialLevelB: true });
      const { getSessionInferenceSnapshot } = await import('../sessionInference');
      expect((await checkInference('s1')).ok).toBe(true);
      expect(poolStatus).toHaveBeenCalledWith('qwen', { projectFloor: 'B' });
      const { plan } = applyLlmConnectionToHermes.mock.calls[0][0];
      expect(plan.chain.upstreams['confidential:qwen'].pool).toEqual({
        modelId: 'qwen',
        privateProject: true,
        projectFloor: 'B',
      });
      expect((await getSessionInferenceSnapshot('s1')).resolved).toMatchObject({ privacyLocked: true, projectFloor: 'B' });
    });

    it('undoing Allow level B stops the next send', async () => {
      pin({ mode: 'inherit', allowConfidentialLevelB: true });
      expect((await setAppSharedModel(pool)).success).toBe(true);
      expect((await checkInference('s1')).ok).toBe(true);
      applyLlmConnectionToHermes.mockClear();

      allowB('p1', false);
      expect(await checkInference('s1')).toMatchObject({ ok: false, errorCode: 'private-refused' });
      expect(poolStatus).toHaveBeenLastCalledWith('qwen', { projectFloor: 'A' });
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    });

    it('refuses OpenRouter then a pool only level B serves, and the chat’s snapshot says why per provider', async () => {
      const stop = {
        modelId: 'qwen',
        floor: 'A' as const,
        lowestPrecision: 'fp8' as const,
        providers: [{ providerId: 'prem', name: 'Prem', level: 'B' as const, precision: null as null, reason: 'below-level' as const, levelCapReason: null as null }],
      };
      const privateStop = vi.fn(async () => stop);
      const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
      setInferenceChainConfidential({ poolSettings: () => DEFAULT_POOL_SETTINGS, poolStatus, privateStop });
      pin({ mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4', fallbacks: [pool] });
      const { getSessionInferenceSnapshot } = await import('../sessionInference');
      expect(await checkInference('s1')).toMatchObject({ ok: false, errorCode: 'private-refused' });
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
      expect((await getSessionInferenceSnapshot('s1')).resolved).toMatchObject({
        privacyRefused: true,
        projectFloor: 'A',
        poolStop: stop,
      });
      expect(privateStop).toHaveBeenCalledWith('qwen', { projectFloor: 'A' });
    });

    describe('under a running private turn', () => {
      beforeEach(() => {
        // Another private project allows level B and routes local, then a pool only B serves.
        upsertStoredHermesProject({
          ...getStoredHermesProject('p1')!,
          id: 'p2',
          slug: 'p2',
          inference: {
            mode: 'local',
            modelId: 'qwen3:14b',
            privacyLocalOnly: true,
            allowConfidentialLevelB: true,
            fallbacks: [pool],
          },
        });
        setConversationProjectId(['other-chat'], 'p2');
        setLastAppliedLlm({
          slot: 'local',
          endpointUrl: 'http://127.0.0.1:11434/v1',
          modelId: 'qwen3:14b',
          contextLength: 8_192,
          routed: true,
          appliedAt: '2026-10-29T00:00:00.000Z',
        });
        routerPushed = true;
      });

      it('won’t make a pool planned at level B the default while a level A turn runs', async () => {
        beginRunningTurn('private-turn', ['s1'], null);
        expect((await checkInference('other-chat')).ok).toBe(true);
        expect(setInferenceRouterChain).not.toHaveBeenCalled();
      });

      it('makes it the default when the running turn’s project allows level B too', async () => {
        allowB('p1', true);
        beginRunningTurn('private-turn', ['s1'], null);
        expect((await checkInference('other-chat')).ok).toBe(true);
        expect(setInferenceRouterChain).toHaveBeenCalled();
      });

      it('holds a running turn to the floor it was sent at, though its project allows level B since', async () => {
        await checkInference('s1');
        beginRunningTurn('private-turn', ['s1'], null);
        allowB('p1', true);
        expect((await checkInference('other-chat')).ok).toBe(true);
        expect(setInferenceRouterChain).not.toHaveBeenCalled();
      });

      it('keeps a running turn at its floor when another send for that chat goes ahead at level B', async () => {
        expect((await checkInference('s1')).ok).toBe(true);
        beginRunningTurn('private-turn', ['s1'], null);
        allowB('p1', true);
        // A queued send for the same chat, on the local model Hermes already serves.
        routerPushed = true;
        setLastAppliedLlm({
          slot: 'local',
          endpointUrl: 'http://127.0.0.1:11434/v1',
          modelId: 'qwen3:14b',
          contextLength: 32_768,
          routed: true,
          appliedAt: '2026-10-29T00:00:00.000Z',
        });
        expect((await checkInference('s1')).ok).toBe(true);
        expect(poolFloorSent('s1')).toBe('A');
      });
    });

    it('notes the floor only for a send that goes ahead', async () => {
      expect((await checkInference('s1')).ok).toBe(true);
      expect(poolFloorSent('s1')).toBe('A');
      // Allowed level B, but the chat now starts on a pool nobody serves: refused, nothing sent.
      pin({ mode: 'inherit', allowConfidentialLevelB: true });
      expect((await setAppSharedModel(pool)).success).toBe(true);
      poolStatus.mockResolvedValueOnce({ serves: false, servesPrivate: false, contextLength: null });
      expect((await checkInference('s1')).ok).toBe(false);
      expect(poolFloorSent('s1')).toBe('A');
    });
  });

  it('refuses to start a chat on a cloud model, and allows local', async () => {
    const { setSessionInferenceOverride } = await import('../sessionInference');
    const cloud = await setSessionInferenceOverride({
      sessionId: 's1',
      provider: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4',
    });
    expect(cloud).toMatchObject({ success: false, override: null });
    const local = await setSessionInferenceOverride({ sessionId: 's1', provider: 'local', modelId: 'qwen3:14b' });
    expect(local.success).toBe(true);
  });

  it('refuses to start a chat on a catalog provider, as on OpenRouter', async () => {
    await saveHuggingFace();
    const { setSessionInferenceOverride } = await import('../sessionInference');
    const result = await setSessionInferenceOverride({
      sessionId: 's1',
      provider: 'provider:huggingface',
      modelId: 'hf-model',
    });
    expect(result).toMatchObject({
      success: false,
      override: null,
      error: 'This project is private, so its chats can’t use a cloud model.',
    });
  });
});

describe('noteFallbackServed', () => {
  const peer = { circleId: 'c1', providerId: 'p1' };

  beforeEach(() => {
    resetHermesAgentsStoreForTests();
    sharedProviderNames.mockReturnValue({ person: 'Ada', circle: 'Friends' });
    servedBySession = { s1: { slot: 'peer', peer, modelId: 'qwen3:14b', fellBack: true, requestedAt: 2_000, at: 2_000 } };
  });

  it('marks a chat that a shared model answered, with who shared it, once per run of turns', async () => {
    const { noteFallbackServed } = await import('../sessionInference');
    const { listSessionInferenceMarks } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000);
    noteFallbackServed('s1', 1_000);
    expect(listSessionInferenceMarks('s1')).toEqual([
      expect.objectContaining({
        kind: 'fell-back',
        provider: 'peer',
        modelId: 'qwen3:14b',
        sharedBy: { person: 'Ada', circle: 'Friends' },
      }),
    ]);
  });

  it('marks the primary answering again, once, and a later fall back as a new run', async () => {
    const { noteFallbackServed } = await import('../sessionInference');
    const { listSessionInferenceMarks } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000);
    servedBySession = { s1: { slot: 'openrouter', modelId: 'x/primary', fellBack: false, requestedAt: 3_000, at: 3_000 } };
    noteFallbackServed('s1', 2_500);
    noteFallbackServed('s1', 2_500);
    servedBySession = { s1: { slot: 'peer', peer, modelId: 'qwen3:14b', fellBack: true, requestedAt: 5_000, at: 5_000 } };
    noteFallbackServed('s1', 4_000);
    expect(listSessionInferenceMarks('s1').map((mark) => [mark.kind, mark.provider])).toEqual([
      ['fell-back', 'peer'],
      ['recovered', 'openrouter'],
      ['fell-back', 'peer'],
    ]);
  });

  it('names who shares a shared primary when it answers again', async () => {
    const { noteFallbackServed } = await import('../sessionInference');
    const { appendSessionInferenceMark, listSessionInferenceMarks } = await import('../hermesAgentStore');
    appendSessionInferenceMark('s1', { kind: 'fell-back', provider: 'openrouter', modelId: 'x/backup' });
    servedBySession = { s1: { slot: 'peer', peer, modelId: 'qwen3:14b', fellBack: false, requestedAt: 2_000, at: 2_000 } };
    noteFallbackServed('s1', 1_000);
    expect(listSessionInferenceMarks('s1').at(-1)).toEqual(
      expect.objectContaining({ kind: 'recovered', provider: 'peer', sharedBy: { person: 'Ada', circle: 'Friends' } })
    );
  });

  it('dates a mark from the turn, so it sits above the reply it begins with', async () => {
    servedBySession = { s1: { slot: 'peer', peer, modelId: 'qwen3:14b', fellBack: true, requestedAt: 2_000, at: 2_000 } };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listSessionInferenceMarks } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000);
    expect(listSessionInferenceMarks('s1').at(-1)?.at).toBe(new Date(1_000).toISOString());
  });

  it('marks a chat that a catalog provider answered with that provider', async () => {
    servedBySession = { s1: { slot: 'provider:huggingface', modelId: 'hf-model', fellBack: true, requestedAt: 2_000, at: 2_000 } };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listSessionInferenceMarks } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000);
    expect(listSessionInferenceMarks('s1').at(-1)).toEqual(
      expect.objectContaining({ kind: 'fell-back', provider: 'provider:huggingface', modelId: 'hf-model' })
    );
  });

  it('marks nothing when the primary answers a chat that never fell back', async () => {
    servedBySession = { s1: { slot: 'openrouter', modelId: 'x/primary', fellBack: false, requestedAt: 2_000, at: 2_000 } };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listSessionInferenceMarks } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000);
    expect(listSessionInferenceMarks('s1')).toEqual([]);
  });

  describe('a turn the router did not serve', () => {
    const direct = { slot: 'openrouter' as const, endpointUrl: 'https://x.test/v1', modelId: 'x/primary', appliedAt: 't' };

    async function afterFallback() {
      const { appendSessionInferenceMark, listSessionInferenceMarks } = await import('../hermesAgentStore');
      appendSessionInferenceMark('s1', { kind: 'fell-back', provider: 'peer', modelId: 'qwen3:14b' });
      return listSessionInferenceMarks;
    }

    it('counts as the primary when it replied past a chain cut to one entry', async () => {
      const list = await afterFallback();
      setLastAppliedLlm(direct);
      const { noteFallbackServed } = await import('../sessionInference');
      noteFallbackServed('s1', 9_000, true);
      expect(list('s1').at(-1)).toEqual(
        expect.objectContaining({ kind: 'recovered', provider: 'openrouter', modelId: 'x/primary' })
      );
    });

    it('says nothing when it failed, or when the chain is still routed', async () => {
      const list = await afterFallback();
      const { noteFallbackServed } = await import('../sessionInference');
      setLastAppliedLlm(direct);
      noteFallbackServed('s1', 9_000, false);
      setLastAppliedLlm({ ...direct, routed: true });
      noteFallbackServed('s1', 9_000, true);
      expect(list('s1').map((mark) => mark.kind)).toEqual(['fell-back']);
    });

    it('counts as the primary when the router’s chain holds one cloud model', async () => {
      const list = await afterFallback();
      setLastAppliedLlm({ ...direct, routed: true });
      const key = 'openrouter:x/primary';
      routerChain = {
        entries: [{ entry: { slot: 'openrouter', modelId: 'x/primary' }, key, stale: null, private: false }],
        upstreams: { [key]: { baseUrl: 'https://x.test/v1', modelId: 'x/primary' } },
      };
      try {
        const { noteFallbackServed } = await import('../sessionInference');
        noteFallbackServed('s1', 9_000, true);
      } finally {
        routerChain = null;
      }
      expect(list('s1').at(-1)).toMatchObject({ kind: 'recovered', provider: 'openrouter', modelId: 'x/primary' });
    });
  });

  it('still marks a shared model once its provider has left the Circle', async () => {
    sharedProviderNames.mockReturnValue(null);
    const { noteFallbackServed } = await import('../sessionInference');
    const { listSessionInferenceMarks } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000);
    const [mark] = listSessionInferenceMarks('s1');
    expect(mark.provider).toBe('peer');
    expect(mark.sharedBy).toBeUndefined();
  });
});

describe('noteFallbackServed after a turn a pool answered', () => {
  const pool = (providerId: string, moved: string | null, at: number) => ({
    sessionKey: 's1',
    entryKey: 'confidential:qwen-3-8',
    slot: 'confidential',
    modelId: 'qwen-3-8',
    fellBack: false,
    pool: { providerId, moved },
    requestedAt: at,
    at,
  });

  beforeEach(async () => {
    resetHermesAgentsStoreForTests();
    servedBySession = {};
    pendingMoves = {};
    mixedSessions.clear();
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential({
      poolSettings: () => DEFAULT_POOL_SETTINGS,
      poolStatus: async () => ({ serves: true, servesPrivate: true, contextLength: 32_768 }),
      providerLabel: (id: string) => (id === 'near' ? { name: 'NEAR AI', level: 'B' as const, levelCapReason: null } : null),
    });
  });

  afterEach(async () => {
    servedBySession = {};
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential(null);
  });

  it('records the provider’s catalog name and level, dated at the turn’s start, and nothing else', async () => {
    servedBySession = { s1: pool('near', 'new-session', 2_000) };
    const { getSessionInferenceSnapshot, noteFallbackServed } = await import('../sessionInference');
    noteFallbackServed('s1', 1_000, true, 900);
    const snapshot = await getSessionInferenceSnapshot('s1');
    expect(snapshot.poolTurns).toEqual([
      {
        at: new Date(1_000).toISOString(),
        windowStartedAt: new Date(900).toISOString(),
        modelId: 'qwen-3-8',
        providerId: 'near',
        providerName: 'NEAR AI',
        level: 'B',
        moved: 'new-session',
        mixedProviders: false,
      },
    ]);
    // A pool that served as the chain's first entry is not a fallback.
    expect(snapshot.marks).toEqual([]);
  });

  it('records why the provider ran below its catalog level', async () => {
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential({
      poolSettings: () => DEFAULT_POOL_SETTINGS,
      poolStatus: async () => ({ serves: true, servesPrivate: true, contextLength: 32_768 }),
      providerLabel: () => ({ name: 'Privatemode', level: 'B' as const, levelCapReason: 'unreviewed-release' as const }),
    });
    servedBySession = { s1: pool('near', null, 2_000) };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listPoolServedTurns } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000, true);
    expect(listPoolServedTurns('s1')[0]).toMatchObject({ level: 'B', levelCapReason: 'unreviewed-release' });
  });

  it('finds the router’s record under the stored id when the turn ran under a runtime id', async () => {
    // Hermes sends the agent's stored session id in the header; a turn runs under the gateway's
    // runtime id, which the alias table ties to it.
    const { setStoredSessionAlias, listPoolServedTurns } = await import('../hermesAgentStore');
    setStoredSessionAlias('1c42cb42', 's1');
    servedBySession = { s1: pool('near', null, 2_000) };
    pendingMoves = { s1: 'rate-limited' };
    const { noteFallbackServed } = await import('../sessionInference');
    noteFallbackServed('1c42cb42', 1_000, true);
    expect(listPoolServedTurns('1c42cb42').map((turn) => [turn.providerId, turn.moved])).toEqual([
      ['near', 'rate-limited'],
    ]);
    expect(takenSince.at(-1)).toEqual(['s1', 1_000]);
  });

  it('keeps a move made by an earlier request of the turn, when the last one stayed', async () => {
    // Request 1 moved to Prem; requests 2..n stayed there and report no move.
    pendingMoves = { s1: 'rate-limited' };
    servedBySession = { s1: pool('near', null, 2_000) };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listPoolServedTurns } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000, true);
    expect(listPoolServedTurns('s1').map((turn) => turn.moved)).toEqual(['rate-limited']);
    // Taken with the turn, so the next turn doesn't repeat it.
    servedBySession = { s1: pool('near', null, 4_000) };
    noteFallbackServed('s1', 3_000, true);
    expect(listPoolServedTurns('s1').map((turn) => turn.moved)).toEqual(['rate-limited', null]);
  });

  it('opens a window when a send reaches main and ends it when the turn ends; the pool record names it', async () => {
    servedBySession = { s1: pool('near', null, 2_000) };
    const { getSessionInferenceSnapshot, noteFallbackServed, noteTurnEnded, noteTurnStarted } = await import(
      '../sessionInference'
    );
    noteTurnStarted('s1', 900);
    noteFallbackServed('s1', 1_000, true, 900);
    noteTurnStarted('s1', 2_900);
    noteTurnEnded(['s1'], 900, 3_500);
    const snapshot = await getSessionInferenceSnapshot('s1');
    // Turn 2 began while turn 1 ran (a queued send) and is still running.
    expect(snapshot.turnWindows).toEqual([
      { startedAt: new Date(900).toISOString(), endedAt: new Date(3_500).toISOString() },
      { startedAt: new Date(2_900).toISOString(), endedAt: null },
    ]);
    expect(snapshot.poolTurns.map((turn) => turn.windowStartedAt)).toEqual([new Date(900).toISOString()]);
  });

  it('ends a window under the id the chat moved to during the turn', async () => {
    const { getSessionInferenceSnapshot, noteTurnEnded, noteTurnStarted } = await import('../sessionInference');
    const { moveSessionRecords } = await import('../hermesAgentStore');
    noteTurnStarted('runtime', 900);
    moveSessionRecords('runtime', 'revived');
    noteTurnEnded(['revived', 'runtime'], 900, 1_500);
    expect((await getSessionInferenceSnapshot('revived')).turnWindows).toEqual([
      { startedAt: new Date(900).toISOString(), endedAt: new Date(1_500).toISOString() },
    ]);
  });

  it('ends a window an earlier app run left open where the next window ends, or never', async () => {
    const { getSessionInferenceSnapshot } = await import('../sessionInference');
    const { appendSessionTurnWindow } = await import('../hermesAgentStore');
    const iso = (ms: number): string => new Date(ms).toISOString();
    appendSessionTurnWindow('s1', { startedAt: iso(900), endedAt: null, run: 'an-earlier-run' });
    expect((await getSessionInferenceSnapshot('s1')).turnWindows).toEqual([{ startedAt: iso(900), endedAt: null }]);
    appendSessionTurnWindow('s1', { startedAt: iso(2_000), endedAt: iso(3_000), run: 'an-earlier-run' });
    expect((await getSessionInferenceSnapshot('s1')).turnWindows).toEqual([
      { startedAt: iso(900), endedAt: iso(3_000) },
      { startedAt: iso(2_000), endedAt: iso(3_000) },
    ]);
  });

  it('ends an earlier run’s open window where the next turn that ran ends, past a send that never ran', async () => {
    const { getSessionInferenceSnapshot, noteTurnEnded, noteTurnStarted } = await import('../sessionInference');
    const { appendSessionTurnWindow } = await import('../hermesAgentStore');
    const iso = (ms: number): string => new Date(ms).toISOString();
    // The app quit mid-turn N; this run's N+1 never ran (its window closed at its start); N+2 ran.
    appendSessionTurnWindow('s1', { startedAt: iso(1_000), endedAt: null, run: 'an-earlier-run' });
    noteTurnStarted('s1', 20_000);
    noteTurnEnded(['s1'], 20_000, 20_000);
    noteTurnStarted('s1', 30_000);
    expect((await getSessionInferenceSnapshot('s1')).turnWindows[0]).toEqual({ startedAt: iso(1_000), endedAt: null });
    noteTurnEnded(['s1'], 30_000, 40_000);
    expect((await getSessionInferenceSnapshot('s1')).turnWindows).toEqual([
      { startedAt: iso(1_000), endedAt: iso(40_000) },
      { startedAt: iso(20_000), endedAt: iso(20_000) },
      { startedAt: iso(30_000), endedAt: iso(40_000) },
    ]);
  });

  it('writes no turn window while pools are off', async () => {
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    const { noteTurnEnded, noteTurnStarted } = await import('../sessionInference');
    const { appendSessionTurnWindow, listSessionTurnWindows } = await import('../hermesAgentStore');
    setInferenceChainConfidential(null);
    noteTurnStarted('s1', 900);
    noteTurnEnded(['s1'], 900, 1_500);
    expect(listSessionTurnWindows('s1')).toEqual([]);
    // A window kept from when pools were on isn't ended either.
    appendSessionTurnWindow('s1', { startedAt: new Date(2_000).toISOString(), endedAt: null, run: 'r' });
    noteTurnEnded(['s1'], 2_000, 2_500);
    expect(listSessionTurnWindows('s1')).toEqual([{ startedAt: new Date(2_000).toISOString(), endedAt: null, run: 'r' }]);
  });

  it('says when more than one provider answered the turn, and only for that turn', async () => {
    mixedSessions.add('s1');
    servedBySession = { s1: pool('near', null, 2_000) };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listPoolServedTurns } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000, true, 900);
    servedBySession = { s1: pool('near', null, 4_000) };
    noteFallbackServed('s1', 3_000, true, 2_900);
    expect(listPoolServedTurns('s1').map((turn) => turn.mixedProviders)).toEqual([true, false]);
  });

  it('takes the pool requests sent since the turn began, and ignores a record for one sent before', async () => {
    // The last turn's title request, sent before this turn began, answered after it began.
    servedBySession = { s1: { ...pool('near', null, 2_000), requestedAt: 900 } };
    takenSince.length = 0;
    const { noteFallbackServed } = await import('../sessionInference');
    const { listPoolServedTurns } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000, true, 950);
    expect(takenSince).toEqual([['s1', 1_000]]);
    expect(listPoolServedTurns('s1')).toEqual([]);
  });

  it('records nothing for a turn the pool didn’t answer since it began', async () => {
    servedBySession = { s1: pool('near', null, 500) };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listPoolServedTurns } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000, false);
    expect(listPoolServedTurns('s1')).toEqual([]);
  });

  it('records nothing for a provider Boundary’s list no longer names', async () => {
    servedBySession = { s1: pool('gone', 'rate-limited', 2_000) };
    const { noteFallbackServed } = await import('../sessionInference');
    const { listPoolServedTurns } = await import('../hermesAgentStore');
    noteFallbackServed('s1', 1_000, true);
    expect(listPoolServedTurns('s1')).toEqual([]);
  });
});

describe('setSessionInferenceOverride fallbacks', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    clearOpenAiConfig();
    resetHermesAgentsStoreForTests();
    saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
  });

  async function connectOpenRouter() {
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
  }

  it('keeps the fallbacks when a pick omits them, and drops one that became the pick', async () => {
    await connectOpenRouter();
    const { setSessionInferenceOverride } = await import('../sessionInference');
    const set = await setSessionInferenceOverride({
      sessionId: 's1',
      provider: 'local',
      modelId: 'qwen3:14b',
      fallbacks: [{ slot: 'openrouter' }],
    });
    expect(set.override?.fallbacks).toEqual([{ slot: 'openrouter' }]);

    const same = await setSessionInferenceOverride({ sessionId: 's1', provider: 'local', modelId: '' });
    expect(same.override?.fallbacks).toEqual([{ slot: 'openrouter' }]);

    const swapped = await setSessionInferenceOverride({ sessionId: 's1', provider: 'openrouter', modelId: '' });
    expect(swapped.override).toEqual({ provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4' });
  });

  it('starts a chat on a configured catalog provider outside a private project', async () => {
    await saveHuggingFace();
    const { setSessionInferenceOverride } = await import('../sessionInference');
    const result = await setSessionInferenceOverride({
      sessionId: 's1',
      provider: 'provider:huggingface',
      modelId: '',
      fallbacks: [{ slot: 'local' }],
    });
    expect(result.success).toBe(true);
    expect(result.override).toEqual({
      provider: 'provider:huggingface',
      modelId: 'hf-model',
      fallbacks: [{ slot: 'local' }],
    });
    expect(result.marks.at(-1)).toEqual(
      expect.objectContaining({ kind: 'switched', provider: 'provider:huggingface', modelId: 'hf-model' })
    );
  });

  it.each([
    ['infrastructure', 'infrastructure'],
    ['a provider that left the catalog', 'provider:gone'],
    ['a non-string provider', 42],
  ])('refuses %s before writing anything', async (_name, provider) => {
    // A custom endpoint fills the infrastructure slot, which chats never see (ADR 0015 §3).
    await saveLlmConnection({
      endpointUrl: 'https://other.example/v1',
      apiKey: 'sk-other',
      modelId: 'm',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
    });
    const { setSessionInferenceOverride } = await import('../sessionInference');
    const result = await setSessionInferenceOverride({
      sessionId: 's1',
      provider: provider as never,
      modelId: 'm',
    });
    expect(result).toMatchObject({ success: false, error: 'That provider is not connected.' });
    expect(result.override).toBeNull();
    expect(result.marks).toEqual([]);
  });

  it('refuses a fallback that is not connected and keeps the override as it was', async () => {
    const { setSessionInferenceOverride } = await import('../sessionInference');
    const result = await setSessionInferenceOverride({
      sessionId: 's1',
      provider: 'local',
      modelId: 'qwen3:14b',
      fallbacks: [{ slot: 'openrouter' }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/connect that provider/i);
    expect(result.override).toBeNull();
  });
});

describe('noteWordsCrossing (boundary zones decision 10)', () => {
  const T = 1_000;

  beforeEach(async () => {
    resetHermesAgentsStoreForTests();
    clearOpenAiConfig();
    clearLastAppliedLlm();
    servedBySession = {};
    sharedProviderNames.mockReturnValue({ person: 'Ada', circle: 'Friends' });
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential({
      poolSettings: () => DEFAULT_POOL_SETTINGS,
      poolStatus: async () => ({ serves: true, servesPrivate: true, contextLength: 32_768 }),
      providerLabel: (id: string) =>
        id === 'near' ? { name: 'NEAR AI', level: 'B' as const } : id === 'tee' ? { name: 'Tee', level: 'A' as const } : null,
    });
  });

  afterEach(async () => {
    servedBySession = {};
    const { setInferenceChainConfidential } = await import('../../../inference/inferenceChainService');
    setInferenceChainConfidential(null);
  });

  async function noted(served: Record<string, unknown> | null) {
    servedBySession = served ? { s1: { requestedAt: T + 1, at: T + 2, fellBack: false, ...served } } : {};
    const { noteWordsCrossing } = await import('../sessionInference');
    const { getSessionCrossings } = await import('../hermesAgentStore');
    const added = await noteWordsCrossing('s1', T);
    return { added, entries: getSessionCrossings('s1').entries };
  }

  it('adds a cloud provider as outside, dated at the turn’s start', async () => {
    expect(await noted({ slot: 'openrouter', modelId: 'anthropic/claude-sonnet-4' })).toEqual({
      added: true,
      entries: [{ destination: 'OpenRouter', kind: 'words', zone: 'outside', count: 1, lastAt: new Date(T).toISOString() }],
    });
  });

  it('marks a fallback, and names a shared model by who shares it', async () => {
    const { entries } = await noted({ slot: 'peer', peer: { circleId: 'c1', providerId: 'p1' }, modelId: 'qwen3:14b', fellBack: true });
    expect(entries).toEqual([expect.objectContaining({ destination: 'Ada', kind: 'words-fallback', zone: 'outside' })]);
  });

  it('adds a pool provider by its level, and nothing for level A or an unnamed provider', async () => {
    expect((await noted({ slot: 'confidential', modelId: 'm', pool: { providerId: 'near', moved: null } })).entries).toEqual([
      expect.objectContaining({ destination: 'NEAR AI', zone: 'edge' }),
    ]);
    resetHermesAgentsStoreForTests();
    expect((await noted({ slot: 'confidential', modelId: 'm', pool: { providerId: 'tee', moved: null } })).added).toBe(false);
    expect((await noted({ slot: 'confidential', modelId: 'm', pool: { providerId: 'gone', moved: null } })).added).toBe(false);
  });

  it('adds a local model only when it runs off this Mac', async () => {
    saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://127.0.0.1:11434/v1/', modelId: 'qwen3:14b' });
    expect((await noted({ slot: 'local', modelId: 'qwen3:14b' })).added).toBe(false);
    saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://192.168.1.20:11434/v1/', modelId: 'qwen3:14b' });
    expect((await noted({ slot: 'local', modelId: 'qwen3:14b' })).entries).toEqual([
      expect.objectContaining({ destination: 'Another machine', zone: 'outside' }),
    ]);
  });

  it('reads the router’s record under the stored id when the turn ran under a runtime id', async () => {
    const { setStoredSessionAlias } = await import('../hermesAgentStore');
    setStoredSessionAlias('1c42cb42', 's1');
    servedBySession = {
      s1: { requestedAt: T + 1, at: T + 2, fellBack: false, slot: 'confidential', modelId: 'm', pool: { providerId: 'near', moved: null } },
    };
    const { noteWordsCrossing } = await import('../sessionInference');
    const { getSessionCrossings } = await import('../hermesAgentStore');
    expect(await noteWordsCrossing('1c42cb42', T)).toBe(true);
    // The chat screen reads by either id.
    for (const id of ['1c42cb42', 's1']) {
      expect(getSessionCrossings(id).entries).toEqual([expect.objectContaining({ destination: 'NEAR AI', zone: 'edge' })]);
    }
  });

  it('uses the applied model on a direct chain, and nothing when none is applied', async () => {
    expect((await noted(null)).added).toBe(false);
    setLastAppliedLlm({
      slot: 'openrouter',
      endpointUrl: 'https://openrouter.ai/api/v1',
      modelId: 'anthropic/claude-sonnet-4',
      appliedAt: '2026-12-09T00:00:00.000Z',
    });
    expect((await noted(null)).entries).toEqual([expect.objectContaining({ destination: 'OpenRouter' })]);
  });
});
