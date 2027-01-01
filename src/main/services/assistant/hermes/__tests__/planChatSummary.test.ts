/** The summary of a chat for a plan run: whose model writes it, and what it is given. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedSessionInference } from '../../../../../shared/types/inference';
import { CHAT_SUMMARY_INPUT_MAX, summariseChat } from '../planChatSummary';

const h = vi.hoisted(() => ({
  history: vi.fn(),
  resolve: vi.fn(),
  override: vi.fn((): unknown => null),
  plan: vi.fn(),
  connection: vi.fn(),
  routeOnce: vi.fn((): (() => void) => () => undefined),
}));
vi.mock('../hermesChatSessions', () => ({ getHermesChatHistory: h.history }));
vi.mock('../resolveSessionInference', () => ({ resolveSessionInference: h.resolve, resolveAppDefault: vi.fn() }));
vi.mock('../sessionInference', () => ({ planSessionChain: h.plan }));
vi.mock('../hermesAgentStore', () => ({ getSessionInference: h.override }));
vi.mock('../../../onboarding/OpenAiOnboardingStore', () => ({ getSlotLlmConnection: h.connection }));
vi.mock('../../../inference/inferenceRouterService', () => ({
  ensureInferenceRouter: async () => ({ port: 4321, token: 'router-token' }),
  routeOnce: h.routeOnce,
  latestInferenceRouterServed: (): null => null,
}));
vi.mock('../../../inference/inferenceChainService', () => ({ planAppInferenceChain: vi.fn() }));
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const fetchMock = vi.fn();
const resolved = (over: Partial<ResolvedSessionInference> = {}): ResolvedSessionInference => ({
  slot: 'local',
  modelId: 'own-model',
  providerDisplayName: 'Local',
  provenance: 'chat-override',
  configured: true,
  needsRestart: false,
  ...over,
});
const reply = (content: string): Response =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\n`);
const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
  model: string;
  messages: Array<{ role: string; content: string }>;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.history.mockResolvedValue({ success: true, messages: [{ role: 'user', content: 'tidy the shed' }] });
  h.resolve.mockResolvedValue(resolved());
  h.override.mockReturnValue({ provider: 'local', modelId: 'own-model' });
  h.plan.mockResolvedValue({ kind: 'direct' });
  h.connection.mockResolvedValue({ endpointUrl: 'http://127.0.0.1:1234/v1', modelId: 'account-model' });
  fetchMock.mockImplementation(async () => reply('  A shed to tidy.  '));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('summariseChat', () => {
  it('asks the chat’s own model', async () => {
    await expect(summariseChat('chat-1')).resolves.toEqual({ text: 'A shed to tidy.' });
    expect(h.resolve).toHaveBeenCalledWith('chat-1');
    expect(h.plan).toHaveBeenCalledWith('chat-1', expect.objectContaining({ modelId: 'own-model' }));
    expect(h.connection).toHaveBeenCalledWith('local');
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:1234/v1/chat/completions');
    expect(sentBody().model).toBe('own-model');
    expect(sentBody().messages.at(-1)?.content).toContain('tidy the shed');
  });

  it('sends nothing when the chat’s own model is gone, rather than use another', async () => {
    h.resolve.mockResolvedValue(resolved({ provenance: 'app-default', slot: 'openrouter' }));
    await expect(summariseChat('chat-1')).resolves.toEqual({ error: expect.any(String) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the privacy lock’s refusal', async () => {
    h.override.mockReturnValue(null);
    h.resolve.mockResolvedValue(resolved({ provenance: 'app-default', slot: 'openrouter' }));
    h.plan.mockResolvedValue({ kind: 'refused', privacy: true, error: 'This project is private.' });
    await expect(summariseChat('chat-1')).resolves.toEqual({ error: 'This project is private.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('follows the chat’s chain through the router', async () => {
    h.plan.mockResolvedValue({
      kind: 'routed',
      chain: { entries: [], upstreams: {}, modelId: 'chain-model' },
      slowestUrl: '',
    });
    await summariseChat('chat-1');
    expect(h.routeOnce).toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:4321/v1/chat/completions');
  });

  it('sends a long chat’s newest messages only', async () => {
    const message = (mark: string) => ({ role: 'user', content: `${mark} ${'x'.repeat(10_000)}` });
    h.history.mockResolvedValue({
      success: true,
      messages: [message('OLDEST'), message('MIDDLE'), message('NEWER'), message('NEWEST')],
    });
    await summariseChat('chat-1');
    const text = sentBody().messages.at(-1)!.content;
    expect(text.length).toBeLessThanOrEqual(CHAT_SUMMARY_INPUT_MAX);
    expect(CHAT_SUMMARY_INPUT_MAX).toBe(24_000);
    expect(text).toContain('NEWEST');
    expect(text).toContain('NEWER');
    expect(text).not.toContain('OLDEST');
  });

  it('cuts one message longer than the limit', async () => {
    h.history.mockResolvedValue({ success: true, messages: [{ role: 'user', content: 'y'.repeat(50_000) }] });
    await summariseChat('chat-1');
    expect(sentBody().messages.at(-1)!.content.length).toBe(CHAT_SUMMARY_INPUT_MAX);
  });

  it('ends the request when the caller aborts', async () => {
    fetchMock.mockImplementation(
      (_url, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))
    );
    const caller = new AbortController();
    const summary = summariseChat('chat-1', caller.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    caller.abort();
    await expect(summary).resolves.toEqual({ error: 'The request was cancelled.' });
  });

  it('returns a sentence when the model can’t be reached', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(summariseChat('chat-1')).resolves.toEqual({ error: 'The model couldn’t be reached.' });
  });

  it('returns a sentence when the chat can’t be read, or has nothing in it', async () => {
    h.history.mockResolvedValue({ success: false, messages: [], error: 'nope' });
    await expect(summariseChat('chat-1')).resolves.toEqual({ error: expect.any(String) });
    h.history.mockResolvedValue({ success: true, messages: [] });
    await expect(summariseChat('chat-1')).resolves.toEqual({ error: expect.any(String) });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
