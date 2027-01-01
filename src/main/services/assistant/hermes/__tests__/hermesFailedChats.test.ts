import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';

const ensureResolvedInferenceReady = vi.fn();
const storedIds = vi.hoisted(() => new Map<string, string>());
const gw = await vi.hoisted(async () =>
  (await import('./fakeGatewaySession')).fakeGatewaySession(
    {
      ensureConnected: vi.fn(),
      createSessionWithSeed: vi.fn(),
      resumeSession: vi.fn(),
      getSessionHistory: vi.fn(),
      listSessions: vi.fn(),
      submitPrompt: vi.fn(),
      storedSessionId: vi.fn((id: string) => storedIds.get(id) ?? id),
      getMaxTurns: vi.fn().mockResolvedValue(null),
      getTurnLiveness: vi.fn().mockResolvedValue({ heartbeatS: null }),
      cancelPrompt: vi.fn().mockResolvedValue(undefined),
      setApprovalNotifier: vi.fn(),
      setCredentialRequestNotifier: vi.fn(),
    },
    { liveHandlers: true }
  )
);
const { createSessionWithSeed, resumeSession, getSessionHistory, listSessions, ensureConnected, submitPrompt } =
  gw.fns;

vi.mock('../hermesGatewaySession', () => ({
  BOUNDARY_SESSION_SOURCE: 'boundary',
  getHermesGatewaySession: () => gw.session,
}));
vi.mock('../hermesWebuiSync', () => ({ ensureHermesWebuiSyncToInsights: vi.fn() }));
vi.mock('../hermesWebuiSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermesWebuiSessions')>()),
  listWebuiSessions: vi.fn().mockResolvedValue([]),
  getWebuiSessionHistory: vi.fn().mockResolvedValue([]),
}));
vi.mock('../hermesChatProjects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermesChatProjects')>()),
  applyConversationFolder: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../sessionInference', () => ({
  ensureResolvedInferenceReady: (...args: unknown[]) => ensureResolvedInferenceReady(...args),
  noteFallbackServed: vi.fn(),
  noteWordsCrossing: vi.fn(async () => false),
  noteTurnStarted: vi.fn(),
  noteTurnEnded: vi.fn(),
  moveSentChain: vi.fn(),
  setSessionInferenceOverride: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('../../writingVoices/writingVoiceStore', () => ({
  isWritingVoiceCalibrationSession: (id: string) => id === 'calibration-run',
}));
const turnContext = vi.hoisted(() =>
  vi.fn(async (id: string) => ({ text: `VOICE ${id}`, voiceName: id.toUpperCase(), log: null }))
);
vi.mock('../../writingVoices/agentWritingVoices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../writingVoices/agentWritingVoices')>()),
  writingVoiceTurnContext: (id: string) => turnContext(id),
}));
vi.mock('../hermesSessionsChanged', () => ({
  broadcastSessionsChanged: vi.fn(),
  broadcastInferenceNoted: vi.fn(),
  onHermesSessionsChanged: vi.fn(),
  onInferenceNoted: vi.fn(),
}));

import {
  createHermesChat,
  deleteHermesFailedChat,
  getHermesChatHistory,
  listHermesChatThreads,
  resetHermesChatSessionsForTests,
  startHermesChatStream,
} from '../hermesChatSessions';
import {
  addFailedTurn,
  getFailedChat,
  moveSessionRecords,
  replaceFailedTurn,
  resetHermesAgentsStoreForTests,
  setStoredSessionAlias,
} from '../hermesAgentStore';

const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
const sender = {
  isDestroyed: () => false,
  send: (channel: string, payload: Record<string, unknown>) => events.push({ channel, payload }),
} as unknown as WebContents;

const send = (text: string, extra: Record<string, unknown> = {}) =>
  startHermesChatStream(sender, { messages: [{ role: 'user', content: text }], ...extra });
const finishTurn = (sessionId: string, payload: unknown = { status: 'complete' }) => {
  gw.emit('message.delta', { session_id: sessionId, payload: { text: 'Answer' } });
  gw.emit('message.complete', { session_id: sessionId, payload });
};
/** Lets the turn started in the background reach `submitPrompt`. */
const turnSubmitted = () => vi.waitFor(() => expect(submitPrompt).toHaveBeenCalled());
const listed = async () => (await listHermesChatThreads()).threads;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-31T10:00:00.000Z'));
  vi.clearAllMocks();
  resetHermesAgentsStoreForTests();
  resetHermesChatSessionsForTests();
  events.length = 0;
  storedIds.clear();
  gw.clearHandlers();
  ensureConnected.mockResolvedValue({});
  ensureResolvedInferenceReady.mockResolvedValue({ ok: true });
  createSessionWithSeed.mockResolvedValue('run-1');
  resumeSession.mockRejectedValue(new Error('session not found'));
  getSessionHistory.mockResolvedValue([]);
  listSessions.mockResolvedValue([]);
  submitPrompt.mockResolvedValue({ status: 'streaming' });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the failed-chat record', () => {
  const chat = { title: 'Hi', agentSlug: 'assistant' };
  const failure = { noReply: { reason: 'unreachable' as const, error: 'down' } };

  it('is found by runtime or stored id', () => {
    setStoredSessionAlias('run-a', 'stored-a');
    addFailedTurn('run-a', chat, { text: 'Hi', ...failure, at: '2026-10-31T10:00:00.000Z' });
    expect(getFailedChat('stored-a')?.turns[0]?.text).toBe('Hi');
    expect(getFailedChat('run-a')?.title).toBe('Hi');
  });

  it('survives a relaunch: a fresh main process lists and reopens the chat', async () => {
    ensureConnected.mockRejectedValue(new Error('down'));
    const { sessionId, error } = await send('Before quitting');

    vi.resetModules();
    const relaunched = await import('../hermesChatSessions');
    expect((await relaunched.listHermesChatThreads()).threads).toEqual([
      expect.objectContaining({ id: sessionId, title: 'Before quitting', failed: true }),
    ]);
    const history = await relaunched.getHermesChatHistory(sessionId!);
    expect(history.messages[0]).toMatchObject({
      content: 'Before quitting',
      noReply: { reason: 'unreachable', error },
    });
  });

  it('replaces only the latest failed send', () => {
    addFailedTurn('c', chat, { text: 'Hi', ...failure, errorCode: 'apply-failed', at: 'a' });
    expect(replaceFailedTurn('c', 'Other', failure)).toBe(false);
    expect(
      replaceFailedTurn('c', 'Hi', { noReply: { reason: 'unreachable', error: 'still down' } })
    ).toBe(true);
    expect(getFailedChat('c')?.turns).toEqual([
      expect.objectContaining({ noReply: { reason: 'unreachable', error: 'still down' }, at: 'a' }),
    ]);
    expect(getFailedChat('c')?.turns[0]).not.toHaveProperty('errorCode');
  });

  it('follows a session id swap, and the chat is no longer local', () => {
    addFailedTurn('old', { ...chat, local: true }, { text: 'One', ...failure, at: 'a' });
    addFailedTurn('new', chat, { text: 'Two', ...failure, at: 'b' });
    moveSessionRecords('old', 'new');
    expect(getFailedChat('old')).toBeNull();
    expect(getFailedChat('new')?.turns.map((t) => t.text)).toEqual(['One', 'Two']);
    expect(getFailedChat('new')?.local).toBeUndefined();
  });

  it('stays put when both ids name one stored session', () => {
    setStoredSessionAlias('run-2', 'stored-2');
    addFailedTurn('stored-2', chat, { text: 'One', ...failure, at: 'a' });
    moveSessionRecords('stored-2', 'run-2');
    expect(getFailedChat('stored-2')?.turns).toHaveLength(1);
  });
});

describe('a send that fails before Hermes has the chat', () => {
  it('becomes a listed chat when no session could be made', async () => {
    ensureConnected.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const result = await send('Plan my week');
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('gateway-unreachable');
    expect(result.sessionId).toBeTruthy();

    const chat = getFailedChat(result.sessionId!);
    expect(chat).toMatchObject({ title: 'Plan my week', agentSlug: 'assistant', local: true });
    expect(chat?.turns[0]).toMatchObject({
      text: 'Plan my week',
      errorCode: 'gateway-unreachable',
      at: '2026-10-31T10:00:00.000Z',
      noReply: { reason: 'unreachable', error: result.error },
    });
    expect(await listed()).toEqual([
      expect.objectContaining({
        id: result.sessionId,
        title: 'Plan my week',
        kind: 'hermes',
        failed: true,
      }),
    ]);
  });

  it('reopens with the message and error, without asking Hermes', async () => {
    ensureConnected.mockRejectedValue(new Error('down'));
    const { sessionId, error } = await send('Plan my week');
    resumeSession.mockClear();
    const history = await getHermesChatHistory(sessionId!);
    expect(resumeSession).not.toHaveBeenCalled();
    expect(history.messages).toEqual([
      {
        role: 'user',
        content: 'Plan my week',
        timestamp: Date.parse('2026-10-31T10:00:00.000Z') / 1000,
        noReply: { reason: 'unreachable', error },
        localOnly: true,
      },
    ]);
  });

  it('keeps a send the gate blocked, under the session it made', async () => {
    createSessionWithSeed.mockResolvedValue('run-b');
    storedIds.set('run-b', 'stored-b');
    setStoredSessionAlias('run-b', 'stored-b');
    ensureResolvedInferenceReady.mockResolvedValue({
      ok: false,
      error: 'No model answered.',
      errorCode: 'provider-unreachable',
    });
    const result = await send('Blocked');
    expect(result.sessionId).toBe('run-b');
    expect(getFailedChat('stored-b')?.turns[0]?.errorCode).toBe('provider-unreachable');
    expect(await listed()).toEqual([
      expect.objectContaining({ id: 'stored-b', title: 'Blocked', failed: true }),
    ]);
  });

  it('keeps a failure after the turn started', async () => {
    submitPrompt.mockRejectedValue(new Error('Session storage is unavailable'));
    const { sessionId } = await send('Stored nowhere');
    await vi.waitFor(() =>
      expect(events.some((e) => e.channel === 'hermes-chat:error')).toBe(true)
    );
    expect(getFailedChat(sessionId!)?.turns[0]).toMatchObject({
      text: 'Stored nowhere',
      noReply: { reason: 'unreachable' },
    });
  });

  it('keeps a turn Hermes ended with an error when it stored no row', async () => {
    const { sessionId } = await send('No row');
    await turnSubmitted();
    gw.emit('message.complete', { session_id: sessionId, payload: { status: 'error', error: 'Model refused' } });
    await vi.waitFor(() => expect(getFailedChat(sessionId!)).not.toBeNull());
    expect(getFailedChat(sessionId!)?.turns[0]?.noReply).toEqual({
      reason: 'failed',
      error: 'Model refused',
    });
  });

  it('adds nothing when Hermes stored the failed turn, which its row note covers', async () => {
    getSessionHistory.mockResolvedValue([
      { role: 'user', content: 'Held', rowId: 7, timestamp: Date.now() / 1000 },
    ]);
    const { sessionId } = await send('Held');
    await turnSubmitted();
    gw.emit('message.complete', { session_id: sessionId, payload: { status: 'error', error: 'Model refused' } });
    await vi.waitFor(async () =>
      expect((await getHermesChatHistory(sessionId!)).messages[0]?.noReply?.reason).toBe('failed')
    );
    expect(getFailedChat(sessionId!)).toBeNull();
  });

  it('keeps two failed chats apart, and a later success overwrites neither', async () => {
    ensureConnected.mockRejectedValue(new Error('down'));
    const first = await send('First');
    const second = await send('Second');
    expect(second.sessionId).not.toBe(first.sessionId);

    ensureConnected.mockResolvedValue({});
    const third = await send('Third');
    expect(third.success).toBe(true);
    await turnSubmitted();
    finishTurn(third.sessionId!);
    listSessions.mockResolvedValue([{ id: 'run-1', title: 'Third', source: 'boundary' }]);

    const titles = (await listed()).map((t) => t.title).sort();
    expect(titles).toEqual(['First', 'Second', 'Third']);
  });

  it('leaves a Continue and an empty send out of it', async () => {
    ensureConnected.mockRejectedValue(new Error('down'));
    await send('Go on', { continue: true, sessionId: 's1' });
    await send('', {});
    expect(await listed()).toEqual([]);
  });
});

describe('sending again from a failed chat', () => {
  async function failedChat(text = 'Plan my week') {
    ensureConnected.mockRejectedValue(new Error('down'));
    const { sessionId } = await send(text);
    ensureConnected.mockResolvedValue({});
    return sessionId!;
  }

  it('continues that chat, moves the record to the new session and keeps the error', async () => {
    const id = await failedChat();
    vi.setSystemTime(new Date('2026-10-31T10:05:00.000Z'));
    const result = await send('Plan my week', { sessionId: id, retry: true });
    expect(result).toMatchObject({ success: true, sessionId: 'run-1' });
    expect(createSessionWithSeed).toHaveBeenCalledTimes(1);
    await turnSubmitted();
    finishTurn('run-1');

    expect(getFailedChat(id)).toBeNull();
    expect(getFailedChat('run-1')?.local).toBeUndefined();

    const rowTime = Date.parse('2026-10-31T10:05:00.000Z') / 1000;
    resumeSession.mockResolvedValue({
      sessionId: 'run-1',
      messages: [
        { role: 'user', content: 'Plan my week', rowId: 1, timestamp: rowTime },
        { role: 'assistant', content: 'Answer', rowId: 2, timestamp: rowTime + 1 },
      ],
    });
    listSessions.mockResolvedValue([{ id: 'run-1', title: 'Week plan', source: 'boundary' }]);

    const history = await getHermesChatHistory('run-1');
    expect(history.messages.map((m) => [m.role, Boolean(m.localOnly), m.noReply?.reason])).toEqual([
      ['user', true, 'unreachable'],
      ['user', false, undefined],
      ['assistant', false, undefined],
    ]);
    const threads = await listed();
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ id: 'run-1', title: 'Week plan' });
    expect(threads[0]?.failed).toBeUndefined();
  });

  it("keeps a chip's voice on the failed send and sends it with the Retry", async () => {
    ensureConnected.mockRejectedValue(new Error('down'));
    const { sessionId: id } = await send('Plan my week', { writingVoiceId: 'news' });
    ensureConnected.mockResolvedValue({});
    expect(getFailedChat(id!)?.turns[0]?.writingVoiceId).toBe('news');

    const result = await send('Plan my week', { sessionId: id, retry: true });
    expect(result).toMatchObject({ success: true, writingVoiceName: 'NEWS' });
    await turnSubmitted();
    expect(turnContext).toHaveBeenCalledWith('news');
    expect(submitPrompt.mock.calls[0]?.[2]).toMatchObject({ context: 'VOICE news' });
  });

  it("keeps the voice when the Retry fails too, and sends no voice for another message's Retry", async () => {
    ensureConnected.mockRejectedValue(new Error('down'));
    const { sessionId: id } = await send('Plan my week', { writingVoiceId: 'news' });
    await send('Plan my week', { sessionId: id, retry: true });
    expect(getFailedChat(id!)?.turns.map((t) => t.writingVoiceId)).toEqual(['news']);

    ensureConnected.mockResolvedValue({});
    turnContext.mockClear();
    await send('Something else', { sessionId: id, retry: true });
    await turnSubmitted();
    expect(turnContext).not.toHaveBeenCalled();
  });

  it('shows one error when a Retry fails too', async () => {
    const id = await failedChat();
    ensureConnected.mockRejectedValue(new Error('still down'));
    const result = await send('Plan my week', { sessionId: id, retry: true });
    expect(result.sessionId).toBe(id);
    const { messages } = await getHermesChatHistory(id);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.noReply?.error).toContain('still down');
  });

  it('adds a new message that fails after the first', async () => {
    const id = await failedChat('First');
    ensureConnected.mockRejectedValue(new Error('down'));
    vi.setSystemTime(new Date('2026-10-31T10:01:00.000Z'));
    await send('Second', { sessionId: id });
    expect((await getHermesChatHistory(id)).messages.map((m) => m.content)).toEqual([
      'First',
      'Second',
    ]);
  });

  it('puts a blocked send between the rows of a stored chat, leaving the rows alone', async () => {
    const at = Date.parse('2026-10-31T10:00:00.000Z') / 1000;
    ensureResolvedInferenceReady.mockResolvedValue({
      ok: false,
      error: 'No model answered.',
      errorCode: 'provider-unreachable',
    });
    resumeSession.mockResolvedValue({ sessionId: 'kept', messages: [] });
    await send('Blocked', { sessionId: 'kept' });

    const rows = [
      { role: 'user', content: 'Before', rowId: 1, timestamp: at - 60 },
      { role: 'assistant', content: 'Reply', rowId: 2, timestamp: at - 59 },
      { role: 'user', content: 'After', rowId: 3, timestamp: at + 60 },
    ];
    resumeSession.mockResolvedValue({ sessionId: 'kept', messages: rows });
    const { messages } = await getHermesChatHistory('kept');
    expect(messages.map((m) => m.content)).toEqual(['Before', 'Reply', 'Blocked', 'After']);
    listSessions.mockResolvedValue([{ id: 'kept', title: 'Stored', source: 'boundary' }]);
    expect((await listed()).map((t) => [t.title, t.failed])).toEqual([['Stored', undefined]]);
  });

  it('notes the error on a stored row when its Retry fails', async () => {
    ensureConnected.mockRejectedValue(new Error('down'));
    await send('Held', {
      sessionId: 'kept',
      rewind: { userOrdinal: 0, expectedText: 'Held', rowId: 4 },
    });
    expect(getFailedChat('kept')).toBeNull();
    ensureConnected.mockResolvedValue({});
    resumeSession.mockResolvedValue({
      sessionId: 'kept',
      messages: [{ role: 'user', content: 'Held', rowId: 4 }],
    });
    const { messages } = await getHermesChatHistory('kept');
    expect(messages[0]?.noReply?.reason).toBe('unreachable');
  });

  it('deletes like it never existed', async () => {
    const id = await failedChat();
    deleteHermesFailedChat(id);
    expect(getFailedChat(id)).toBeNull();
    expect(await listed()).toEqual([]);
  });
});

/**
 * Per Hermes's `_resume_locate`: session.resume finds a stored key, whether its session is live
 * or was minted and never written. It answers 4007 for a runtime id, which it never stores.
 */
describe('a refused send in a chat made by New chat', () => {
  const runtimeId = 'a1b2c3d4';
  const storedId = '20261101_100000_abc123';
  const refused = { ok: false, error: 'No model answered.', errorCode: 'provider-unreachable' };

  async function refusedChat() {
    createSessionWithSeed.mockResolvedValueOnce(runtimeId);
    storedIds.set(runtimeId, storedId);
    setStoredSessionAlias(runtimeId, storedId);
    resumeSession.mockImplementation(async (id: string) => {
      if (id === storedId) return { sessionId: runtimeId, messages: [] };
      throw new Error('session not found');
    });
    const { thread } = await createHermesChat();
    ensureResolvedInferenceReady.mockResolvedValueOnce(refused);
    const result = await send('Plan my week', { sessionId: thread!.id });
    expect(result).toMatchObject({ sessionId: runtimeId, storedSessionId: storedId });
    createSessionWithSeed.mockClear();
  }
  const rows = async () => (await listed()).map((t) => [t.id, t.title]);

  it('lists the one chat, titled from the message', async () => {
    await refusedChat();
    expect(await rows()).toEqual([[storedId, 'Plan my week']]);
  });

  it('retries in the live session, leaving one row through a relaunch', async () => {
    await refusedChat();
    // The open screen's runtime believes Hermes holds the turn, so its Retry is a rewind.
    const rewind = { userOrdinal: 0, expectedText: 'Plan my week' };
    const result = await send('Plan my week', { sessionId: runtimeId, rewind });
    expect(result).toMatchObject({ success: true, sessionId: runtimeId, storedSessionId: storedId });
    expect(createSessionWithSeed).not.toHaveBeenCalled();
    expect(await rows()).toEqual([[storedId, 'Plan my week']]);
    await turnSubmitted();
    expect(submitPrompt.mock.calls[0]?.[0]).toBe(runtimeId);
    finishTurn(runtimeId);

    listSessions.mockResolvedValue([{ id: storedId, title: 'New chat', source: 'boundary' }]);
    expect(await rows()).toEqual([[storedId, 'Plan my week']]);
    expect(getFailedChat(storedId)?.turns).toHaveLength(1);

    vi.resetModules();
    const relaunched = await import('../hermesChatSessions');
    const threads = (await relaunched.listHermesChatThreads()).threads;
    expect(threads.map((t) => [t.id, t.title])).toEqual([[storedId, 'Plan my week']]);
  });

  it("sends a refused chip message's voice when its Retry comes as a rewind", async () => {
    createSessionWithSeed.mockResolvedValueOnce(runtimeId);
    storedIds.set(runtimeId, storedId);
    setStoredSessionAlias(runtimeId, storedId);
    resumeSession.mockImplementation(async (id: string) => {
      if (id === storedId) return { sessionId: runtimeId, messages: [] };
      throw new Error('session not found');
    });
    const { thread } = await createHermesChat();
    ensureResolvedInferenceReady.mockResolvedValueOnce(refused);
    await send('Plan my week', { sessionId: thread!.id, writingVoiceId: 'news' });

    const rewind = { userOrdinal: 0, expectedText: 'Plan my week' };
    await send('Plan my week', { sessionId: runtimeId, rewind });
    await turnSubmitted();
    expect(submitPrompt.mock.calls[0]?.[2]).toMatchObject({ context: 'VOICE news' });
  });

  it('follows the session to a new runtime id when Hermes restarted before the Retry', async () => {
    await refusedChat();
    storedIds.set('e5f6a7b8', storedId);
    setStoredSessionAlias('e5f6a7b8', storedId);
    resumeSession.mockImplementation(async (id: string) => {
      if (id === storedId) return { sessionId: 'e5f6a7b8', messages: [] };
      throw new Error('session not found');
    });
    const result = await send('Plan my week', { sessionId: runtimeId, retry: true });
    expect(result).toMatchObject({ success: true, sessionId: 'e5f6a7b8', storedSessionId: storedId });
    expect(createSessionWithSeed).not.toHaveBeenCalled();
    expect(await rows()).toEqual([[storedId, 'Plan my week']]);
  });

  it('strands no New chat row when Hermes has lost the session too', async () => {
    await refusedChat();
    resumeSession.mockRejectedValue(new Error('session not found'));
    createSessionWithSeed.mockResolvedValueOnce('run-next');
    storedIds.set('run-next', 'stored-next');
    setStoredSessionAlias('run-next', 'stored-next');
    const result = await send('Plan my week', { sessionId: runtimeId, retry: true });
    expect(result).toMatchObject({ sessionId: 'run-next', storedSessionId: 'stored-next' });
    expect(await rows()).toEqual([['stored-next', 'Plan my week']]);
  });

  it('leaves writing voice calibration sessions out of the list', async () => {
    listSessions.mockResolvedValue([
      { id: 'calibration-run', title: 'Writing voice calibration', source: 'boundary' },
      { id: 'kept', title: 'Stored', source: 'boundary' },
    ]);
    expect((await listed()).map((t) => t.title)).toEqual(['Stored']);
  });
});
