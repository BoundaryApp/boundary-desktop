/**
 * The router chain of a chat whose session is replaced during its own send: the apply restarts
 * Hermes, which never stored the new chat, so the turn runs in a session with another stored id.
 * Session inference and the router's service are the real ones here; the rest is
 * hermesChatSessionsFixture.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../hermesAgentStore';
import * as channels from '../hermesChannels';
import * as chatProjects from '../hermesChatProjects';
import * as webuiSync from '../hermesWebuiSync';
import { resetHermesChatSessionsForTests, startHermesChatStream } from '../hermesChatSessions';
import { resetReplyEndingsForTests } from '../hermesReplyEndings';
import { resetRunningTurnsForTests } from '../hermesRunningTurns';
import { resetWorkloadSchedulerForTests } from '../workloadScheduler';
import type { ChainRouterOptions, RouterChain } from '../../../inference/router/chainRouter';
import * as service from '../../../inference/inferenceRouterService';
import {
  clearOpenAiConfig,
  saveLocalLlmEndpoint,
  saveOAuthCredentials,
  updateLlmModel,
} from '../../../onboarding/OpenAiOnboardingStore';
import { OAUTH_LLM_CAPABILITIES } from '../../../../../shared/llmConnectionDefaults';
import { notifyHermesReplaced } from '../../hermesLifecycle';
import { FAKE_SETTLE_TIMER, resetChatSessionFakes, resetModuleMocks } from './hermesChatSessionsFixture';

const f = await vi.hoisted(async () => (await import('./hermesChatSessionsFixture')).createChatSessionFakes());
/** Slots applied to Hermes, in order; `keepsApplied` has it remember the last, as the stack does. */
const applied = vi.hoisted((): string[] => []);
const keepsApplied = vi.hoisted(() => ({ on: false }));
const router = vi.hoisted(() => ({ options: null as ChainRouterOptions | null }));

vi.mock('../../AssistantStackStore', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).assistantStackStoreMock(await importOriginal(), f)
);
vi.mock('../hermesGatewaySession', async () => (await import('./hermesChatSessionsFixture')).gatewaySessionMock(f));
vi.mock('../../../../persistDebugLog', async () => (await import('./hermesChatSessionsFixture')).persistDebugLogMock(f));
vi.mock('../hermesWebuiSync', async () => (await import('./hermesChatSessionsFixture')).webuiSyncMock());
vi.mock('../hermesAgentStore', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).agentStoreMock(await importOriginal(), f)
);
vi.mock('../hermesChatProjects', async () => (await import('./hermesChatSessionsFixture')).chatProjectsMock());
vi.mock('../hermesAgents', async () => (await import('./hermesChatSessionsFixture')).agentsMock(f));
vi.mock('../hermesSessionIds', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).sessionIdsMock(await importOriginal(), f)
);
vi.mock('../hermesChannels', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).channelsMock(await importOriginal())
);
vi.mock('../hermesWebuiSessions', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).webuiSessionsMock(await importOriginal(), f)
);
vi.mock('../hermesSessionsChanged', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).sessionsChangedMock(await importOriginal(), f)
);
vi.mock('../workloadLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workloadLimits')>()),
  localTurnServer: async (): Promise<null> => null,
}));
vi.mock('../../../onboarding/probeSlotHealth', () => ({
  probeSlotHealth: async () => ({ success: true, health: 'reachable' }),
}));
vi.mock('../../hermesProfileLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hermesProfileLimits')>()),
  lookupModelContextLength: async () => 32_768,
}));
vi.mock('../../../inference/router/chainRouter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../inference/router/chainRouter')>()),
  startChainRouter: async (options: ChainRouterOptions) => {
    router.options = options;
    return { port: 4321, close: async (): Promise<void> => undefined };
  },
}));
vi.mock('../../AssistantStackService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../AssistantStackService')>()),
  settleHermesApply: async (): Promise<void> => undefined,
  applyLlmConnectionToHermes: async (
    connection: { slot: string; endpointUrl: string; modelId: string; plan?: { chain: RouterChain } },
    { onRestart }: { onRestart: () => void }
  ) => {
    applied.push(connection.slot);
    if (connection.plan) service.setInferenceRouterChain(connection.plan.chain);
    if (keepsApplied.on) {
      f.state.lastApplied = {
        slot: connection.slot,
        endpointUrl: connection.endpointUrl,
        modelId: connection.modelId,
        ...(connection.plan ? { routed: true, contextLength: connection.plan.chain.contextLength } : {}),
      } as never;
      notifyHermesReplaced('settings-restart');
    }
    onRestart();
    return { success: true };
  },
}));

const LOCAL = 'local:qwen3:14b';
const otherChat: RouterChain = {
  entries: [{ entry: { slot: 'openrouter' }, key: 'openrouter:', stale: null, private: false }],
  upstreams: { 'openrouter:': { baseUrl: 'https://cloud.test/v1', modelId: 'm' } },
  modelId: 'm',
};
const reaches = (key: string): string[] => Object.keys(router.options!.getChain(key)?.upstreams ?? {});

/** The gateway links each session it opens to its stored id, in its own map and the archive. */
const storedIds = new Map<string, string>();
const open = (runtimeId: string, storedId: string): string => {
  storedIds.set(runtimeId, storedId);
  store.setStoredSessionAlias(runtimeId, storedId);
  return runtimeId;
};

beforeEach(async () => {
  resetHermesChatSessionsForTests();
  resetRunningTurnsForTests();
  resetReplyEndingsForTests();
  resetWorkloadSchedulerForTests();
  resetModuleMocks(store, channels, chatProjects, webuiSync);
  resetChatSessionFakes(f);
  storedIds.clear();
  applied.length = 0;
  keepsApplied.on = false;
  f.storedSessionId.mockImplementation((id: string) => storedIds.get(id) ?? id);
  f.getWebuiSessionHistory.mockResolvedValue([]);
  clearOpenAiConfig();
  await saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://127.0.0.1:11434/v1/', modelId: 'qwen3:14b' });
  await service.ensureInferenceRouter();
  vi.useFakeTimers({ toFake: [...FAKE_SETTLE_TIMER] });
});

afterEach(async () => {
  vi.useRealTimers();
  await service.stopInferenceRouter();
});

const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
/** Sends, and gives what the new session's requests reach at the moment Hermes gets the prompt. */
async function sendAndReach(sessionId: string | undefined, key: string): Promise<string[]> {
  let reached: string[] | null = null;
  f.submitPrompt.mockImplementation(async () => {
    // Another chat's send changes the default before this chat's first request.
    service.setInferenceRouterChain(otherChat);
    reached = reaches(key);
    return { status: 'streaming' };
  });
  const result = await startHermesChatStream(sender as never, {
    requestId: 'req-1',
    ...(sessionId ? { sessionId } : {}),
    messages: [{ role: 'user', content: 'hello' }],
  });
  expect(result.error).toBeUndefined();
  await vi.waitFor(() => expect(reached).not.toBeNull());
  return reached!;
}

describe('a send whose session is replaced', () => {
  it('has its chain under the new session’s id by its first request, and none under the old one', async () => {
    f.createSessionWithSeed
      .mockImplementationOnce(async () => open('run-1', 'stored-1'))
      .mockImplementationOnce(async () => open('run-2', 'stored-2'));
    f.resumeSession.mockRejectedValue(new Error('session not found'));
    expect(await sendAndReach(undefined, 'stored-2')).toEqual([LOCAL]);
    expect(service.sessionRouterChain('stored-1')).toBeNull();
  });

  it('keeps its chain when the same session is resumed under another runtime id', async () => {
    f.resumeSession
      .mockImplementationOnce(async () => ({ sessionId: open('run-1', 'stored-1'), messages: [] }))
      .mockImplementationOnce(async () => ({ sessionId: open('run-2', 'stored-1'), messages: [] }));
    expect(await sendAndReach('stored-1', 'stored-1')).toEqual([LOCAL]);
  });

  it('leaves no chain behind when Hermes no longer has the chat at the next send', async () => {
    f.createSessionWithSeed.mockImplementation(async () => open('run-2', 'stored-2'));
    f.getWebuiSessionHistory.mockResolvedValue([{ role: 'user', content: 'earlier' }]);
    f.resumeSession
      .mockRejectedValueOnce(new Error('session not found'))
      .mockImplementation(async () => ({ sessionId: 'run-2', messages: [] }));
    service.setSessionRouterChain('stored-1', otherChat);
    expect(await sendAndReach('stored-1', 'stored-2')).toEqual([LOCAL]);
    expect(service.sessionRouterChain('stored-1')).toBeNull();
  });
});

it('a held send whose model another chat’s switch changed checks it again and moves it back before it submits', async () => {
  keepsApplied.on = true;
  f.resumeSession.mockImplementation(async (id: string) => ({ sessionId: id, messages: [] }));
  await saveOAuthCredentials({
    providerId: 'openrouter',
    providerDisplayName: 'OpenRouter',
    endpointUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-test',
    authScheme: 'bearer',
    capabilities: OAUTH_LLM_CAPABILITIES,
  });
  await updateLlmModel('some/model', 'openrouter');
  store.setSessionInference('chat-cloud', { provider: 'openrouter', modelId: 'some/model', fallbacks: [] });
  /** Each submit, with the slot Hermes was on. */
  const submits: Array<[string, string | undefined]> = [];
  f.submitPrompt.mockImplementation(async (id: unknown) => {
    submits.push([id as string, f.state.lastApplied?.slot]);
    return { status: 'streaming' };
  });
  const send = (sessionId: string) =>
    startHermesChatStream(sender as never, {
      requestId: `req-${sessionId}`,
      sessionId,
      messages: [{ role: 'user', content: 'hello' }],
    });
  const finish = (sessionId: string) =>
    f.emitGateway('message.complete', { session_id: sessionId, payload: { status: 'complete', text: 'done' } });

  expect((await send('chat-a')).success).toBe(true);
  await vi.waitFor(() => expect(submits).toEqual([['chat-a', 'local']]));
  expect((await send('chat-cloud')).success).toBe(true);
  // On the model Hermes has now, but sent after a switch.
  expect((await send('chat-b')).success).toBe(true);
  expect(applied).toEqual(['local']);

  finish('chat-a');
  await vi.waitFor(() => expect(submits.at(-1)).toEqual(['chat-cloud', 'openrouter']));
  await new Promise((resolve) => setImmediate(resolve));
  expect(submits).toHaveLength(2);

  finish('chat-cloud');
  await vi.waitFor(() => expect(submits.at(-1)).toEqual(['chat-b', 'local']));
  expect(applied).toEqual(['local', 'openrouter', 'local']);
  expect(reaches('chat-b')).toEqual([LOCAL]);
  finish('chat-b');
});
