import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MANUAL_LLM_CAPABILITIES } from '../../../../../shared/llmConnectionDefaults';
import type { LastAppliedLlm } from '../../../../../shared/types/assistantStack';
import { clearLastAppliedLlm, setLastAppliedLlm } from '../../AssistantStackStore';
import { clearOpenAiConfig, saveLlmConnection, saveLocalLlmEndpoint } from '../../../onboarding/OpenAiOnboardingStore';
import type { ChainPlan } from '../../../inference/inferenceChainService';
import { ROUTER_SESSION_HEADER } from '../../../inference/router/routerWire';
import { setConversationProjectId } from '../hermesChatProjects';
import { resetHermesProjectsStoreForTests, upsertStoredHermesProject } from '../hermesProjectStore';
import { resetHermesAgentsStoreForTests, setSessionBranch, setSessionInference } from '../hermesAgentStore';
import { resetRunningTurnsForTests } from '../hermesRunningTurns';
import { resetWorkloadSchedulerForTests } from '../workloadScheduler';
import { checkInference as send } from './checkInference';

// Hermes titles a chat and reviews its memory after the turn, when another chat's model may have
// been applied. The sends, the router and its sockets are real. The stack's apply is a stand-in
// that keeps what llm-proxy would point at, and each late call goes there.

vi.mock('../../../onboarding/probeSlotHealth', () => ({
  probeSlotHealth: async () => ({ success: true, health: 'reachable' }),
}));
vi.mock('../../hermesProfileLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hermesProfileLimits')>()),
  lookupModelContextLength: async () => 32_768,
}));
vi.mock('../workloadLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workloadLimits')>()),
  localTurnServer: async (): Promise<null> => null,
  resolveRepliesAtOnce: async () => ({ server: '', limit: 1 }),
}));
type Applied = { endpointUrl: string; apiKey: string; modelId: string; slot: LastAppliedLlm['slot']; plan?: ChainPlan };
const apply = vi.fn();
vi.mock('../../AssistantStackService', () => ({
  applyLlmConnectionToHermes: (connection: Applied) => apply(connection),
  settleHermesApply: async (): Promise<void> => undefined,
}));

const service = await import('../../../inference/inferenceRouterService');

interface Model {
  url: string;
  /** The model name each request asked for. */
  asked: string[];
  /** The Authorization header of each. */
  keys: Array<string | undefined>;
}
const servers: http.Server[] = [];
async function modelServer(): Promise<Model> {
  const asked: string[] = [];
  const keys: Model['keys'] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (text += chunk));
    req.on('end', () => {
      keys.push(req.headers.authorization);
      asked.push((JSON.parse(text) as { model: string }).model);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked, keys };
}

let local: Model;
let cloud: Model;
let upstream: { url: string; key: string };

async function pointProxy(connection: Applied): Promise<{ success: true }> {
  const routed = connection.plan?.kind === 'routed' ? connection.plan : null;
  service.setInferenceRouterChain(routed?.chain ?? null);
  if (routed) {
    const router = await service.ensureInferenceRouter();
    service.noteInferenceRouterPushed(router.port);
    upstream = { url: `http://127.0.0.1:${router.port}/v1`, key: router.token };
  } else {
    upstream = { url: connection.endpointUrl, key: connection.apiKey };
  }
  setLastAppliedLlm({
    slot: connection.slot,
    endpointUrl: connection.endpointUrl,
    modelId: connection.modelId,
    contextLength: 32_768,
    ...(routed ? { routed: true } : {}),
    appliedAt: '2026-12-30T00:00:00.000Z',
  });
  return { success: true };
}

/** A title or memory call of `chat`, sent to whatever llm-proxy points at now. */
function lateCall(chat: string, model: string): Promise<Response> {
  return fetch(`${upstream.url}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${upstream.key}`,
      'Content-Type': 'application/json',
      [ROUTER_SESSION_HEADER]: chat,
    },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'title this' }] }),
  });
}

function saveCloud(apiKey: string) {
  return saveLlmConnection({
    endpointUrl: cloud.url,
    apiKey,
    modelId: 'hf-model',
    provider: 'manual',
    capabilities: MANUAL_LLM_CAPABILITIES,
    slot: 'provider:huggingface',
  });
}

beforeEach(async () => {
  clearOpenAiConfig();
  resetHermesAgentsStoreForTests();
  resetHermesProjectsStoreForTests();
  resetRunningTurnsForTests();
  resetWorkloadSchedulerForTests();
  clearLastAppliedLlm();
  local = await modelServer();
  cloud = await modelServer();
  await saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: local.url, modelId: 'qwen3:14b' });
  await saveCloud('hf-key');
  apply.mockReset();
  apply.mockImplementation(pointProxy);
  upsertStoredHermesProject({
    id: 'p1',
    name: 'p1',
    slug: 'p1',
    inference: { mode: 'local', modelId: 'qwen3:14b', privacyLocalOnly: true },
  } as never);
  setConversationProjectId(['private-chat'], 'p1');
  setSessionInference('cloud-chat', { provider: 'provider:huggingface', modelId: 'hf-model', fallbacks: [] });
});

afterEach(async () => {
  await service.stopInferenceRouter();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    })
  );
});

it('a private chat’s late call stays on its local model once another chat’s cloud model is applied', async () => {
  expect((await send('private-chat')).ok).toBe(true);
  expect((await send('cloud-chat')).ok).toBe(true);
  expect((await lateCall('private-chat', 'qwen3:14b')).status).toBe(200);
  expect(cloud.asked).toEqual([]);
  expect(local.asked).toEqual(['qwen3:14b']);
});

it('a private chat’s late call is refused when the router has no chain for the chat', async () => {
  expect((await send('cloud-chat')).ok).toBe(true);
  expect((await lateCall('private-chat', 'qwen3:14b')).status).toBe(503);
  expect(cloud.asked).toEqual([]);
  expect(local.asked).toEqual([]);
});

it('a cloud branch of a private chat is refused, and its parent’s late call stays local', async () => {
  setSessionBranch('branch', {
    parentId: 'private-chat',
    parentTitle: 'Parent',
    seededCount: 1,
    branchedAt: '2026-12-30T00:00:00.000Z',
  });
  setSessionInference('branch', { provider: 'provider:huggingface', modelId: 'hf-model', fallbacks: [] });
  expect((await send('private-chat')).ok).toBe(true);
  expect(await send('branch')).toMatchObject({ ok: false, error: expect.stringContaining('private project’s chat') });
  await lateCall('private-chat', 'qwen3:14b');
  expect(cloud.asked).toEqual([]);
});

it('a cloud chat’s late call goes to its own model after another chat’s is applied', async () => {
  expect((await send('cloud-chat')).ok).toBe(true);
  expect((await send('private-chat')).ok).toBe(true);
  expect((await lateCall('cloud-chat', 'hf-model')).status).toBe(200);
  expect(cloud.asked).toEqual(['hf-model']);
  expect(local.asked).toEqual([]);
});

it('a key replaced since the send is the one a chat’s next request uses', async () => {
  expect((await send('cloud-chat')).ok).toBe(true);
  await saveCloud('new-key');
  expect((await lateCall('cloud-chat', 'hf-model')).status).toBe(200);
  expect(cloud.keys).toEqual(['Bearer new-key']);
});

it('a provider disconnected since the send gets no more requests', async () => {
  expect((await send('cloud-chat')).ok).toBe(true);
  clearOpenAiConfig();
  expect((await lateCall('cloud-chat', 'hf-model')).status).toBe(502);
  expect(cloud.asked).toEqual([]);
});

it('a second cloud send applies nothing', async () => {
  expect((await send('cloud-chat')).ok).toBe(true);
  expect((await send('cloud-chat')).ok).toBe(true);
  expect(apply).toHaveBeenCalledOnce();
});
