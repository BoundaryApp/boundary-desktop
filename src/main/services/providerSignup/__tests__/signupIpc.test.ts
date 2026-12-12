import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogEntry } from '../../../../shared/providerCatalog';
import { signupRecipe } from '../../../../shared/providerSignupRecipe';

const mocks = vi.hoisted(() => ({
  isOn: vi.fn(),
  createHermesChat: vi.fn(),
  record: vi.fn(),
  latest: vi.fn(),
  handlers: {} as Record<string, (...a: unknown[]) => unknown>,
  browser: vi.fn(),
}));

vi.mock('../../../featureFlags', () => ({ isFeatureFlagOn: mocks.isOn }));
vi.mock('../../assistant/hermes/hermesChatSessions', () => ({
  createHermesChat: mocks.createHermesChat,
}));
vi.mock('../signupRuns', () => ({
  getSignupRuns: () => ({ record: mocks.record, forSession: vi.fn(), latest: mocks.latest }),
}));
vi.mock('../../../ipc', () => ({
  handleResult: vi.fn(),
  handle: (channel: string, fn: (...a: unknown[]) => unknown) => {
    mocks.handlers[channel] = fn;
  },
}));
vi.mock('../../hostBridge/hostBridgeStore', () => ({ getHostBridgeBrowserSettings: mocks.browser }));

import { registerSignupHandlers, startSignupRun } from '../signupIpc';

const PROFILE = { email: 'pat@example.com', username: 'pat-example', fullName: 'Pat Example' };

describe('startSignupRun', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isOn.mockReturnValue(true);
    mocks.browser.mockReturnValue({ enabled: true, blocked: null, allowed: [] });
  });

  it('refuses while the agent browser is off and creates no chat', async () => {
    mocks.browser.mockReturnValue({ enabled: false, blocked: null, allowed: [] });
    expect(await startSignupRun('huggingface', PROFILE)).toEqual({
      success: false,
      error: 'The sign-up runs in the agent browser. Turn it on in Settings → Agent browser, then try again.',
    });
    expect(mocks.createHermesChat).not.toHaveBeenCalled();
  });

  it('refuses with the flag off and creates no chat', async () => {
    mocks.isOn.mockReturnValue(false);
    expect(await startSignupRun('huggingface', PROFILE)).toEqual({
      success: false,
      error: 'Agent sign-up is off.',
    });
    expect(mocks.createHermesChat).not.toHaveBeenCalled();
  });

  it.each(['nope', '__proto__', 42])('refuses %j as an unknown source', async (id) => {
    expect(await startSignupRun(id)).toEqual({
      success: false,
      error: 'Unknown model source.',
    });
    expect(mocks.createHermesChat).not.toHaveBeenCalled();
  });

  it('creates a chat, records the run under the thread id and returns the recipe', async () => {
    mocks.createHermesChat.mockResolvedValue({
      success: true,
      thread: { id: 'durable-1' },
    });
    const result = await startSignupRun('huggingface', PROFILE);
    expect(mocks.createHermesChat).toHaveBeenCalledWith({ projectId: null });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'durable-1',
        catalogId: 'huggingface',
      }),
    );
    const runId = mocks.record.mock.calls[0][0].runId as string;
    expect(runId).toMatch(/^[0-9a-f]{32}$/);
    expect(result).toEqual({
      success: true,
      threadId: 'durable-1',
      prompt: signupRecipe(catalogEntry('huggingface')!, runId, PROFILE),
    });
    expect((result as { prompt: string }).prompt).toContain(runId);
  });

  it('refuses a missing or bad profile value and creates no chat', async () => {
    expect(await startSignupRun('huggingface', { ...PROFILE, username: 'Pat Example' })).toEqual({
      success: false,
      error: "A username can't contain spaces.",
    });
    expect(await startSignupRun('huggingface')).toEqual({ success: false, error: 'Enter an email address.' });
    expect(mocks.createHermesChat).not.toHaveBeenCalled();
  });

  it('passes a chat failure through and records nothing', async () => {
    mocks.createHermesChat.mockResolvedValue({
      success: false,
      error: 'no stack',
    });
    expect(await startSignupRun('huggingface', PROFILE)).toEqual({
      success: false,
      error: 'no stack',
    });
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

describe('provider-signup:runs', () => {
  it.each([true, false])('returns the latest runs with the flag %s', async (flag) => {
    mocks.isOn.mockReturnValue(flag);
    const runs = [{ sessionId: 's', catalogId: 'huggingface', startedAt: '2026-11-25T10:00:00.000Z' }];
    mocks.latest.mockReturnValue(runs);
    registerSignupHandlers();
    expect(await mocks.handlers['provider-signup:runs']({})).toEqual(runs);
  });
});
