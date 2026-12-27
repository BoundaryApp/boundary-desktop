import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogEntry } from '../../../../shared/providerCatalog';
import { signupRecipe } from '../../../../shared/providerSignupRecipe';

const mocks = vi.hoisted(() => ({
  isOn: vi.fn(),
  createHermesChat: vi.fn(),
  start: vi.fn(),
  records: vi.fn(),
  sent: vi.fn(),
  resend: vi.fn(),
  handlers: {} as Record<string, (...a: unknown[]) => unknown>,
  browser: vi.fn(),
}));

vi.mock('../../../featureFlags', () => ({ isFeatureFlagOn: mocks.isOn }));
vi.mock('../../assistant/hermes/hermesChatSessions', () => ({
  createHermesChat: mocks.createHermesChat,
}));
vi.mock('../signupRunHost', () => ({
  getSignupRunHost: () => ({ start: mocks.start, records: mocks.records, sent: mocks.sent, resend: mocks.resend }),
}));
vi.mock('../../../ipc', () => ({
  handleResult: (channel: string, fn: (...a: unknown[]) => unknown) => {
    mocks.handlers[channel] = fn;
  },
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
    mocks.start.mockResolvedValue({ runId: 'run-1' });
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

  it('creates a chat, starts the run with a report id and returns the recipe', async () => {
    mocks.createHermesChat.mockResolvedValue({
      success: true,
      thread: { id: 'durable-1' },
    });
    const result = await startSignupRun('huggingface', PROFILE);
    expect(mocks.createHermesChat).toHaveBeenCalledWith({ projectId: null });
    expect(mocks.start).toHaveBeenCalledWith({
      catalogId: 'huggingface',
      reportId: expect.stringMatching(/^[0-9a-f]{32}$/),
      sessionId: 'durable-1',
      profile: PROFILE,
    });
    const reportId = mocks.start.mock.calls[0][0].reportId as string;
    expect(result).toEqual({
      success: true,
      threadId: 'durable-1',
      prompt: signupRecipe(catalogEntry('huggingface')!, reportId, PROFILE),
    });
    expect((result as { prompt: string }).prompt).toContain(reportId);
  });

  it('returns the host error and keeps the chat when the run cannot start', async () => {
    mocks.createHermesChat.mockResolvedValue({ success: true, thread: { id: 'durable-1' } });
    mocks.start.mockResolvedValue({ error: 'The open sign-up is connecting its key. Try again in a moment.' });
    expect(await startSignupRun('huggingface', PROFILE)).toEqual({
      success: false,
      error: 'The open sign-up is connecting its key. Try again in a moment.',
    });
  });

  it('refuses a missing or bad profile value and creates no chat', async () => {
    expect(await startSignupRun('huggingface', { ...PROFILE, username: 'Pat Example' })).toEqual({
      success: false,
      error: "A username can't contain spaces.",
    });
    expect(await startSignupRun('huggingface')).toEqual({ success: false, error: 'Enter an email address.' });
    expect(mocks.createHermesChat).not.toHaveBeenCalled();
  });

  it('passes a chat failure through and starts nothing', async () => {
    mocks.createHermesChat.mockResolvedValue({
      success: false,
      error: 'no stack',
    });
    expect(await startSignupRun('huggingface', PROFILE)).toEqual({
      success: false,
      error: 'no stack',
    });
    expect(mocks.start).not.toHaveBeenCalled();
  });
});

describe('provider-signup handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerSignupHandlers();
  });

  it.each([true, false])('returns the host records with the flag %s', async (flag) => {
    mocks.isOn.mockReturnValue(flag);
    const runs = [{ sessionId: 's', catalogId: 'huggingface', startedAt: '2026-11-25T10:00:00.000Z' }];
    mocks.records.mockResolvedValue(runs);
    expect(await mocks.handlers['provider-signup:runs']({})).toEqual(runs);
  });

  it('marks the chat sent', () => {
    mocks.handlers['provider-signup:sent']({}, { threadId: 'durable-1' });
    expect(mocks.sent).toHaveBeenCalledWith('durable-1');
    mocks.handlers['provider-signup:sent']({}, { threadId: 5 });
    expect(mocks.sent).toHaveBeenCalledTimes(1);
  });

  it('resends the recipe of an unsent sign-up', () => {
    mocks.resend.mockReturnValue({ threadId: 'durable-1', prompt: 'recipe' });
    expect(mocks.handlers['provider-signup:resend']({}, { catalogId: 'huggingface' })).toEqual({
      success: true,
      threadId: 'durable-1',
      prompt: 'recipe',
    });
    expect(mocks.resend).toHaveBeenCalledWith('huggingface');
  });

  it.each([['huggingface', null], ['nope', null]])('refuses a resend for %s when nothing is unsent', (catalogId) => {
    mocks.resend.mockReturnValue(null);
    expect(mocks.handlers['provider-signup:resend']({}, { catalogId })).toEqual({
      success: false,
      error: 'This sign-up was already sent. Open its chat.',
    });
  });
});
