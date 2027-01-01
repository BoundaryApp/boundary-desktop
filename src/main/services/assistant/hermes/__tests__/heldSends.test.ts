/**
 * Held sends on disk (workload plan Phase 1): a send that waits in line is stored until Hermes
 * accepts it, so a quit or a crash neither loses it nor sends it twice. A "restart" here drops
 * every module's memory and keeps the store. The fakes are the ones the
 * hermesChatSessions*.test.ts files share.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../hermesAgentStore';
import * as channels from '../hermesChannels';
import * as chatProjects from '../hermesChatProjects';
import * as sessionInference from '../sessionInference';
import * as webuiSync from '../hermesWebuiSync';
import {
  deleteHermesFailedChat,
  getHermesChatHistory,
  handleHermesChatCancel,
  listHermesChatThreads,
  resetHermesChatSessionsForTests,
  startHermesChatStream,
  withdrawHeldTurnsForQuit,
} from '../hermesChatSessions';
import {
  adoptHeldForRetry,
  cancelHeldSend,
  keepHeldUnsent,
  resetHeldSendsForTests,
  resumeHeldSends,
  storeHeldSend,
} from '../heldSends';
import { deleteHermesSession } from '../hermesSessionDelete';
import { resetReplyEndingsForTests } from '../hermesReplyEndings';
import { hasTurn, listRunningTurns, listWindowTurns, resetRunningTurnsForTests } from '../hermesRunningTurns';
import {
  holdLineForApply,
  resetWorkloadSchedulerForTests,
  type TurnNeed,
  type TurnPlace,
} from '../workloadScheduler';
import * as projectStore from '../hermesProjectStore';
import { FAKE_SETTLE_TIMER, resetChatSessionFakes, resetModuleMocks } from './hermesChatSessionsFixture';

const f = await vi.hoisted(async () => (await import('./hermesChatSessionsFixture')).createChatSessionFakes());
/** Set to another stack's root to read that stack's store. */
const stack = vi.hoisted(() => ({ root: null as string | null }));
const gate = vi.hoisted(() => ({
  listener: null as null | ((event: { sessionKey: string | null; waiting: boolean }) => void),
}));

vi.mock('../../../inference/inferenceRouterService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../inference/inferenceRouterService')>()),
  setInferenceRouterGateListener: (listener: NonNullable<typeof gate.listener>) => (gate.listener = listener),
}));

vi.mock('../../assistantStackIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../assistantStackIdentity')>();
  return {
    ...actual,
    activeAssistantStackIdentity: () =>
      stack.root ? { kind: 'local', root: stack.root } : actual.activeAssistantStackIdentity(),
  };
});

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
vi.mock('../sessionInference', async () => (await import('./hermesChatSessionsFixture')).sessionInferenceMock(f));
vi.mock('../hermesWebuiSessions', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).webuiSessionsMock(await importOriginal(), f)
);
vi.mock('../hermesSessionsChanged', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).sessionsChangedMock(await importOriginal(), f)
);

const LOCAL = 'http://127.0.0.1:1234';
const { resumeSession, submitPrompt, emitGateway, ensureResolvedInferenceReady, persistDebugLog } = f;

const local: TurnNeed = { kind: 'server', server: LOCAL, limit: 1 };
type Check = (sessionId: string, onApply: unknown, turn: TurnPlace) => Promise<unknown>;
const finds =
  (need: TurnNeed): Check =>
  async (_sessionId, _onApply, turn) => {
    turn.enter();
    return turn.claim(need) ? { ok: true, resolved: {} } : { ok: false, wait: need.kind, model: '' };
  };
const never = () => new Promise<never>(() => undefined);

const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
const sent = (channel: string) =>
  sender.send.mock.calls.filter(([name]) => name === channel).map(([, event]) => event);
/** `[session, text]` of every prompt Hermes was given. */
const submitted = () => submitPrompt.mock.calls.map((call) => [call[0], call[1]]);
const heldIds = () => store.listHeldSends().map((h) => h.requestId);
const failedOf = (sessionId: string) => store.getFailedChat(sessionId)?.turns.map((t) => [t.text, t.noReply.reason]) ?? [];
const finish = (sessionId: string) =>
  emitGateway('message.complete', { session_id: sessionId, payload: { status: 'complete', text: 'done' } });

/** What a chat's next checks answer, in order; then the default, the one-slot local server. */
let checks: Record<string, Check[]>;

beforeEach(() => {
  resetHermesChatSessionsForTests();
  resetRunningTurnsForTests();
  resetReplyEndingsForTests();
  resetWorkloadSchedulerForTests();
  resetHeldSendsForTests();
  resetModuleMocks(store, channels, chatProjects, sessionInference, webuiSync);
  resetChatSessionFakes(f);
  vi.clearAllMocks();
  resumeSession.mockImplementation(async (id: string) => ({ sessionId: id, messages: [] }));
  submitPrompt.mockResolvedValue({ status: 'streaming' });
  f.getWebuiSessionHistory.mockResolvedValue([]);
  vi.mocked(store.getChannelBySessionId).mockReturnValue(null);
  checks = {};
  stack.root = null;
  ensureResolvedInferenceReady.mockImplementation(((sessionId, onApply, turn) =>
    (checks[sessionId]?.shift() ?? finds(local))(sessionId, onApply, turn)) as Check as never);
  vi.useFakeTimers({ toFake: [...FAKE_SETTLE_TIMER] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const send = (requestId: string, sessionId: string | undefined, more: Record<string, unknown> = {}) =>
  startHermesChatStream(sender as never, {
    requestId,
    sessionId,
    messages: [{ role: 'user', content: `text of ${requestId}` }],
    ...more,
  });
const submittedCount = (n: number) => vi.waitFor(() => expect(submitPrompt).toHaveBeenCalledTimes(n));
/** Chat `a` runs on the local server. */
const busy = async () => {
  await send('req-a', 'sess-a');
  await submittedCount(1);
};
const heldPhase = (requestId: string) =>
  vi.waitFor(() =>
    expect(sent('hermes-chat:phase')).toContainEqual(expect.objectContaining({ requestId, phase: 'held' }))
  );
/** Drops everything in memory, as a quit or a crash does. The store stays. */
const restart = () => {
  resetHermesChatSessionsForTests();
  resetRunningTurnsForTests();
  resetReplyEndingsForTests();
  resetWorkloadSchedulerForTests();
  resetHeldSendsForTests();
  f.gw.clearHandlers();
  submitPrompt.mockClear();
  sender.send.mockClear();
};

describe('a held send on disk', () => {
  it('is stored before the window hears it is held, with only its last user message', async () => {
    await busy();
    const atPhase: string[][] = [];
    sender.send.mockImplementation((_name: string, event: { phase?: string }) => {
      if (event?.phase === 'held') atPhase.push(heldIds());
    });
    await send('req-b', 'sess-b', {
      messages: [
        { role: 'user', content: 'earlier' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'text of req-b' },
      ],
    });
    await heldPhase('req-b');
    sender.send.mockReset();
    expect(atPhase[0]).toEqual(['req-b']);
    expect(store.listHeldSends()[0]).toMatchObject({
      requestId: 'req-b',
      storedSessionId: 'sess-b',
      payload: { messages: [{ role: 'user', content: 'text of req-b' }] },
    });
  });

  it('is marked while it is submitted and removed once Hermes accepts it', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    const during: unknown[] = [];
    submitPrompt.mockImplementation(async () => {
      during.push(store.listHeldSends().map((h) => h.submitting));
      return { status: 'streaming' };
    });
    finish('sess-a');
    await submittedCount(2);
    expect(during).toEqual([[true]]);
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
    finish('sess-b');
    await vi.waitFor(() => expect(listRunningTurns()).toEqual([]));
    expect(store.getFailedChat('sess-b')).toBeNull();
  });

  it('never puts its text in a log', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    await withdrawHeldTurnsForQuit();
    restart();
    await resumeHeldSends();
    await submittedCount(1);
    expect(JSON.stringify(persistDebugLog.mock.calls)).not.toContain('text of');
  });

  it('is kept as an unsent message when Hermes rejects the prompt', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    submitPrompt.mockRejectedValue(new Error('refused'));
    finish('sess-a');
    await vi.waitFor(() => expect(failedOf('sess-b')).toEqual([['text of req-b', 'unreachable']]));
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
  });

  it('Stop keeps it as an unsent message and removes it', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    handleHermesChatCancel({ requestId: 'req-b', reason: 'stopped' });
    await vi.waitFor(() => expect(failedOf('sess-b')).toEqual([['text of req-b', 'withdrawn']]));
    expect(heldIds()).toEqual([]);
  });

  it('Stop after its wait, before the prompt goes, keeps it too', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    let release!: (value: null) => void;
    f.getMaxTurns.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    finish('sess-a');
    await vi.waitFor(() => expect(release).toBeDefined());
    handleHermesChatCancel({ requestId: 'req-b', reason: 'stopped' });
    release(null);
    await vi.waitFor(() => expect(failedOf('sess-b')).toEqual([['text of req-b', 'withdrawn']]));
    expect(heldIds()).toEqual([]);
    expect(submitPrompt).toHaveBeenCalledTimes(1);
  });

  it('keeps the edited text of an Edit that is refused after the wait', async () => {
    const history = (content: string) => [{ role: 'user', content, rowId: 1 }];
    f.getSessionHistory.mockResolvedValueOnce(history('old')).mockResolvedValue(history('changed elsewhere'));
    await busy();
    await send('req-b', 'sess-b', { rewind: { userOrdinal: 0, rowId: 1, expectedText: 'old' } });
    await heldPhase('req-b');
    finish('sess-a');
    await vi.waitFor(() => expect(failedOf('sess-b')).toEqual([['text of req-b', 'unreachable']]));
    expect(heldIds()).toEqual([]);
  });

  describe('quitting', () => {
    const expectStillHeld = () => {
      expect(heldIds()).toEqual(['req-b']);
      expect(store.listHeldSends()[0].submitting).toBeUndefined();
      expect(store.getFailedChat('sess-b')).toBeNull();
      expect(submitPrompt).toHaveBeenCalledTimes(1);
    };
    /** Lets what the quit released run, then ends chat a as the stack stopping would. */
    const teardown = async () => {
      await vi.advanceTimersByTimeAsync(0);
      finish('sess-a');
      await vi.advanceTimersByTimeAsync(0);
    };

    it('while it waits', async () => {
      await busy();
      await send('req-b', 'sess-b');
      await heldPhase('req-b');
      expect(await withdrawHeldTurnsForQuit()).toBe(1);
      await teardown();
      expectStillHeld();
    });

    it.each([
      ['checks its model again', local],
      ['applies its model', { kind: 'switch', model: 'big' } as TurnNeed],
    ])('while it %s, though the check then fails', async (_name, need) => {
      await busy();
      let fail!: () => void;
      checks['sess-b'] = [
        finds(need),
        async (_id, _onApply, turn) => {
          turn.enter();
          turn.claim(need);
          await new Promise<void>((resolve) => (fail = resolve));
          return { ok: false, error: 'The stack is stopping.', errorCode: 'apply-failed' };
        },
      ];
      await send('req-b', 'sess-b');
      await heldPhase('req-b');
      finish('sess-a');
      await vi.waitFor(() => expect(fail).toBeDefined());
      expect(await withdrawHeldTurnsForQuit()).toBe(1);
      fail();
      await vi.advanceTimersByTimeAsync(0);
      expectStillHeld();
    });

    it('once it has its slot but before the prompt goes', async () => {
      await busy();
      await send('req-b', 'sess-b');
      await heldPhase('req-b');
      let release!: (value: null) => void;
      f.getMaxTurns.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      finish('sess-a');
      await vi.waitFor(() => expect(release).toBeDefined());
      expect(await withdrawHeldTurnsForQuit()).toBe(1);
      release(null);
      await vi.advanceTimersByTimeAsync(0);
      expectStillHeld();
    });

    it('leaves a prompt that is on its way alone', async () => {
      await busy();
      await send('req-b', 'sess-b');
      await heldPhase('req-b');
      let accept!: () => void;
      submitPrompt.mockImplementation(
        () => new Promise((resolve) => (accept = () => resolve({ status: 'streaming' })))
      );
      finish('sess-a');
      await submittedCount(2);
      expect(await withdrawHeldTurnsForQuit()).toBe(0);
      expect(f.cancelPrompt).not.toHaveBeenCalled();
      accept();
      await vi.waitFor(() => expect(heldIds()).toEqual([]));
    });
  });
});

describe('after a restart', () => {
  /** Holds one send per chat behind chat a, then restarts. */
  const holdThenRestart = async (...chats: string[]) => {
    await busy();
    for (const chat of chats) {
      await send(`req-${chat}`, `sess-${chat}`);
      await heldPhase(`req-${chat}`);
    }
    restart();
  };

  it('starts three held sends in the order they were sent', async () => {
    await holdThenRestart('b', 'c', 'd');
    expect(await resumeHeldSends()).toBe(3);
    await submittedCount(1);
    finish('sess-b');
    await submittedCount(2);
    finish('sess-c');
    await submittedCount(3);
    expect(submitted()).toEqual([
      ['sess-b', 'text of req-b'],
      ['sess-c', 'text of req-c'],
      ['sess-d', 'text of req-d'],
    ]);
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
  });

  it('puts them ahead of anything sent since the launch', async () => {
    await holdThenRestart('b');
    await resumeHeldSends();
    await submittedCount(1);
    await send('req-new', 'sess-new');
    await heldPhase('req-new');
    expect(submitted()).toEqual([['sess-b', 'text of req-b']]);
  });

  it('resumes once per launch, and never a send held in this run', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    expect(await resumeHeldSends()).toBe(0);
    restart();
    expect(await resumeHeldSends()).toBe(1);
    expect(await resumeHeldSends()).toBe(0);
    await submittedCount(1);
  });

  it('does not send one that may have reached Hermes: it becomes an unsent message', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    submitPrompt.mockImplementation(never);
    finish('sess-a');
    await submittedCount(2);
    restart();
    submitPrompt.mockResolvedValue({ status: 'streaming' });
    await resumeHeldSends();
    expect(failedOf('sess-b')).toEqual([['text of req-b', 'unknown']]);
    expect(heldIds()).toEqual([]);
    expect(submitPrompt).not.toHaveBeenCalled();
  });

  it('keeps one whose model is off as an unsent message, and still tries the next', async () => {
    await holdThenRestart('b', 'c');
    checks['sess-b'] = [async () => ({ ok: false, error: 'The local model is off.', errorCode: 'local-unreachable' })];
    await resumeHeldSends();
    await submittedCount(1);
    expect(submitted()).toEqual([['sess-c', 'text of req-c']]);
    expect(store.getFailedChat('sess-b')?.turns).toEqual([
      expect.objectContaining({ text: 'text of req-b', errorCode: 'local-unreachable' }),
    ]);
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
  });

  it('refuses one whose chat was private at the send and no longer is', async () => {
    let privacyLocalOnly = true;
    vi.mocked(chatProjects.conversationProjectId).mockImplementation((id) => (id === 'sess-b' ? 'proj-1' : null));
    vi.spyOn(projectStore, 'getStoredHermesProject').mockImplementation((id) =>
      id === 'proj-1' ? ({ id, name: 'P', inference: { privacyLocalOnly } } as never) : null
    );
    await holdThenRestart('b');
    privacyLocalOnly = false;
    await resumeHeldSends();
    expect(submitPrompt).not.toHaveBeenCalled();
    expect(store.getFailedChat('sess-b')?.turns[0].noReply.error).toMatch(/was private when/);
    expect(heldIds()).toEqual([]);
  });

  it('lists a chat Hermes never stored and shows its message', async () => {
    await busy();
    f.createSessionWithSeed.mockResolvedValueOnce('sess-new');
    await send('req-new', undefined);
    await heldPhase('req-new');
    restart();
    f.listSessions.mockResolvedValue([]);
    f.listWebuiSessions.mockResolvedValue([]);
    const list = await listHermesChatThreads();
    expect(list.success && list.threads).toContainEqual(
      expect.objectContaining({ id: 'sess-new', title: 'text of req-new' })
    );
    const history = await getHermesChatHistory('sess-new');
    expect(history.messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'text of req-new', localOnly: true }),
    ]);
  });

  it('gives a chat Hermes never stored a new session under the same row', async () => {
    await busy();
    f.createSessionWithSeed.mockResolvedValueOnce('sess-new');
    await send('req-new', undefined);
    await heldPhase('req-new');
    restart();
    resumeSession.mockRejectedValue(new Error('session not found'));
    f.createSessionWithSeed.mockResolvedValue('sess-again');
    await resumeHeldSends();
    await submittedCount(1);
    expect(submitted()).toEqual([['sess-again', 'text of req-new']]);
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
  });

  // The open screen still holds the id it sent under: its history and its next send go by it.
  it('leads the old id to the new session of a chat Hermes never stored', async () => {
    const moved = new Map<string, string>();
    f.storedSessionId.mockImplementation((id: string) => moved.get(id) ?? id);
    f.replaceSession.mockImplementation((from: string, to: string) => void moved.set(from, to));
    await busy();
    f.createSessionWithSeed.mockResolvedValueOnce('sess-new');
    await send('req-new', undefined);
    await heldPhase('req-new');
    restart();
    resumeSession.mockImplementation(async (id: string) => {
      if (id === 'sess-new') throw new Error('session not found');
      return { sessionId: id, messages: [{ role: 'user', content: 'text of req-new' }] };
    });
    f.createSessionWithSeed.mockResolvedValue('sess-again');
    await resumeHeldSends();
    await submittedCount(1);
    finish('sess-again');
    await vi.waitFor(() => expect(listRunningTurns()).toEqual([]));

    const history = await getHermesChatHistory('sess-new');
    expect(history.sessionId).toBe('sess-again');
    expect(history.messages.map((m) => m.content)).toContain('text of req-new');
    await send('req-next', 'sess-new');
    await submittedCount(2);
    expect(submitted()[1]).toEqual(['sess-again', 'text of req-next']);
  });

  it('keeps two sends of one never-stored chat in the one new session', async () => {
    await busy();
    f.createSessionWithSeed.mockResolvedValueOnce('sess-new');
    await send('req-1', undefined);
    await heldPhase('req-1');
    await send('req-2', 'sess-new');
    await heldPhase('req-2');
    restart();
    resumeSession.mockImplementation(async (id: string) => {
      if (id === 'sess-new') throw new Error('session not found');
      return { sessionId: id, messages: [] };
    });
    f.createSessionWithSeed.mockResolvedValue('sess-again');
    await resumeHeldSends();
    await submittedCount(1);
    finish('sess-again');
    await submittedCount(2);
    expect(submitted()).toEqual([
      ['sess-again', 'text of req-1'],
      ['sess-again', 'text of req-2'],
    ]);
  });

  it('shows a held message when its chat is reopened', async () => {
    await holdThenRestart('b');
    f.getSessionHistory.mockResolvedValue([]);
    expect((await getHermesChatHistory('sess-b')).messages).toEqual([
      expect.objectContaining({ content: 'text of req-b', localOnly: true }),
    ]);
  });

  it('a Retry before it resumed sends it once', async () => {
    await holdThenRestart('b');
    await send('req-retry', 'sess-b', { retry: true, messages: [{ role: 'user', content: 'text of req-b' }] });
    await submittedCount(1);
    await resumeHeldSends();
    finish('sess-b');
    await vi.waitFor(() => expect(listRunningTurns()).toEqual([]));
    expect(submitted()).toEqual([['sess-b', 'text of req-b']]);
    expect(heldIds()).toEqual([]);
  });
});

describe('deleting and cancelling', () => {
  const holdB = async (more: Record<string, unknown> = {}) => {
    await busy();
    await send('req-b', 'sess-b', more);
    await heldPhase('req-b');
  };
  const gone = async () => {
    await vi.waitFor(() => expect(listRunningTurns().map((t) => t.requestId)).toEqual(['req-a']));
    finish('sess-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(heldIds()).toEqual([]);
    expect(store.getFailedChat('sess-b')).toBeNull();
    expect(submitPrompt).toHaveBeenCalledTimes(1);
  };

  it('deleting a chat removes its held send', async () => {
    await holdB();
    deleteHermesFailedChat('sess-b');
    await gone();
  });

  it('deleting its Hermes session removes it too', async () => {
    await holdB();
    Object.assign(f.gw.session, { deleteSession: vi.fn(async () => undefined) });
    expect(await deleteHermesSession('sess-b')).toEqual({ deleted: true });
    await gone();
  });

  it('Cancel gives back the text and voice, and leaves no message behind', async () => {
    await holdB({ writingVoiceId: 'voice-1' });
    expect(cancelHeldSend('req-b')).toEqual({ text: 'text of req-b', writingVoiceId: 'voice-1' });
    expect(cancelHeldSend('req-b')).toBeNull();
    await gone();
  });

  it('Cancel on a Continue gives back no earlier message, and leaves it on screen', async () => {
    await holdB({ continue: true });
    expect(cancelHeldSend('req-b')).toEqual({ text: '', resent: true });
  });

  const listedIds = async () => {
    f.listSessions.mockResolvedValue([]);
    f.listWebuiSessions.mockResolvedValue([]);
    const list = await listHermesChatThreads();
    return list.success ? list.threads.map((t) => t.id) : [];
  };

  it('Cancel on a new chat takes its row with it', async () => {
    await busy();
    f.createSessionWithSeed.mockResolvedValueOnce('sess-new');
    await send('req-new', undefined);
    await heldPhase('req-new');
    expect(await listedIds()).toContain('sess-new');
    expect(cancelHeldSend('req-new')).toEqual({ text: 'text of req-new', newChat: true });
    expect(await listedIds()).not.toContain('sess-new');
  });

  it('Cancel on a new chat after a restart says so too', async () => {
    await busy();
    f.createSessionWithSeed.mockResolvedValueOnce('sess-new');
    await send('req-new', undefined);
    await heldPhase('req-new');
    restart();
    expect(cancelHeldSend('req-new')).toEqual({ text: 'text of req-new', newChat: true });
    expect(await listedIds()).not.toContain('sess-new');
  });

  it('lists the held turn’s place in line', async () => {
    await holdB();
    expect(listWindowTurns().find((t) => t.requestId === 'req-b')).toMatchObject({
      admission: 'held',
      held: { waitingFor: 'server', ahead: 1 },
    });
  });

  it('lists a stored send as a held turn before it is resumed, and drops it on Cancel', async () => {
    await holdB();
    await withdrawHeldTurnsForQuit();
    restart();
    expect(listWindowTurns()).toEqual([
      expect.objectContaining({ requestId: 'req-b', sessionIds: ['sess-b'], admission: 'held' }),
    ]);
    cancelHeldSend('req-b');
    expect(listWindowTurns()).toEqual([]);
  });

  it('Stop on a stored send keeps it as an unsent message', async () => {
    await holdB();
    await withdrawHeldTurnsForQuit();
    restart();
    handleHermesChatCancel({ requestId: 'req-b', reason: 'stopped' });
    await vi.waitFor(() => expect(failedOf('sess-b')).toEqual([['text of req-b', 'withdrawn']]));
    expect(listWindowTurns()).toEqual([]);
  });

  it('tells the running turn when the router’s gate makes it wait', async () => {
    await busy();
    gate.listener!({ sessionKey: 'sess-a', waiting: true });
    expect(listRunningTurns()).toEqual([expect.objectContaining({ requestId: 'req-a', atGate: true })]);
    gate.listener!({ sessionKey: 'sess-a', waiting: false });
    expect(listRunningTurns()[0].atGate).toBeUndefined();
  });
});

const team = { id: 'room-1', slug: 'team', title: '#team', sessionId: 'sess-room', memberSlugs: ['assistant'] };

describe('a held room message', () => {
  const room = team;
  const holdInRoom = async () => {
    store.upsertStoredChannel({ ...room, projectId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' } as never);
    vi.mocked(store.getChannelBySessionId).mockReset();
    await busy();
    await send('req-room', 'sess-room', { messages: [{ role: 'user', content: '@Hermes hello' }] });
    await heldPhase('req-room');
  };
  const posts = () => store.listChannelPosts('sess-room').map((p) => [p.content, p.delivery]);

  it('is kept over a quit and wakes its member once after it', async () => {
    await holdInRoom();
    await withdrawHeldTurnsForQuit();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts()).toEqual([]);
    restart();
    await resumeHeldSends();
    await submittedCount(1);
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
    expect(posts()).toEqual([['@Hermes hello', 'woke']]);
  });

  it('is posted when the model refuses it after the restart', async () => {
    await holdInRoom();
    restart();
    checks['sess-room'] = [async () => ({ ok: false, error: 'No model.', errorCode: 'local-unreachable' })];
    await resumeHeldSends();
    expect(posts()).toEqual([['@Hermes hello', 'posted']]);
    expect(heldIds()).toEqual([]);
  });

  /** As a crash leaves it: the post is in the channel and the record doesn't say so. */
  const postedThenCrashed = async () => {
    await holdInRoom();
    restart();
    store.appendChannelPost('sess-room', { id: 'req-room', content: '@Hermes hello', delivery: 'woke' });
  };

  it('is not posted a second time when its member wakes after a crash', async () => {
    await postedThenCrashed();
    await resumeHeldSends();
    await submittedCount(1);
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
    expect(posts()).toEqual([['@Hermes hello', 'woke']]);
  });

  it('is listed as held and already posted, so no Cancel is offered for it', async () => {
    await postedThenCrashed();
    store.keepHeldSend({ ...store.getHeldSend('req-room')!, postId: 'req-room' });
    expect(listWindowTurns()).toEqual([expect.objectContaining({ requestId: 'req-room', admission: 'held', posted: true })]);
    await busy();
    void resumeHeldSends();
    await vi.waitFor(() => expect(listRunningTurns().map((t) => t.requestId)).toContain('req-room'));
    expect(listRunningTurns().find((t) => t.requestId === 'req-room')).toMatchObject({ admission: 'held', posted: true });
    expect(cancelHeldSend('req-room')).toBeNull();
  });

  it('is not posted a second time when the member it named is gone', async () => {
    await postedThenCrashed();
    store.upsertStoredChannel({ ...room, memberSlugs: [], projectId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' } as never);
    await resumeHeldSends();
    expect(posts()).toEqual([['@Hermes hello', 'woke']]);
    expect(heldIds()).toEqual([]);
  });
});

/** A stored send with no turn, as an earlier run leaves it. */
const stored = (requestId: string, sessionId: string, sentAt: number, text = `text of ${requestId}`) =>
  storeHeldSend({
    requestId,
    sessionId,
    agentSlug: 'assistant',
    sentAt,
    payload: { requestId, sessionId, messages: [{ role: 'user', content: text }] },
  });
/** Every removal fails from here to the next launch, as if the app had died before it. */
let dropsAgain = (): void => undefined;
const failsToDrop = () => {
  const real = vi.mocked(store.dropHeldSend).getMockImplementation()!;
  vi.mocked(store.dropHeldSend).mockImplementation(() => {
    throw new Error('disk full');
  });
  dropsAgain = () => void vi.mocked(store.dropHeldSend).mockImplementation(real);
};
/** The next launch: nothing that was kept unsent is sent. */
const relaunchSendsNothing = async () => {
  dropsAgain();
  restart();
  await resumeHeldSends();
  await vi.advanceTimersByTimeAsync(0);
  expect(submitted()).toEqual([]);
  expect(listRunningTurns()).toEqual([]);
  expect(heldIds()).toEqual([]);
};

describe('a crash between keeping a message unsent and removing its record', () => {
  it('does not send a stopped one at the next launch', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    failsToDrop();
    handleHermesChatCancel({ requestId: 'req-b', reason: 'stopped' });
    await vi.waitFor(() => expect(failedOf('sess-b')).not.toEqual([]));
    await vi.waitFor(() => expect(listRunningTurns().map((t) => t.requestId)).toEqual(['req-a']));
    expect(heldIds()).toEqual(['req-b']);
    // It may already be written elsewhere, so it can't go back to the composer as well.
    expect(cancelHeldSend('req-b')).toBeNull();
    await relaunchSendsNothing();
  });

  it('does not send one written to a deleted agent’s new chat', async () => {
    stored('req-b', 'sess-b', 1);
    vi.mocked(store.agentDeleted).mockImplementation((slug) => slug === 'assistant');
    failsToDrop();
    await expect(keepHeldUnsent('req-b', { reason: 'withdrawn' })).rejects.toThrow('disk full');
    vi.mocked(store.agentDeleted).mockImplementation(() => false);
    await relaunchSendsNothing();
  });

  it('does not send one written to a channel, nor post it twice', async () => {
    store.upsertStoredChannel({ ...team, projectId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' } as never);
    vi.mocked(store.getChannelBySessionId).mockReset();
    stored('req-b', 'sess-room', 1);
    failsToDrop();
    await expect(keepHeldUnsent('req-b', { reason: 'withdrawn' })).rejects.toThrow('disk full');
    await relaunchSendsNothing();
    expect(store.listChannelPosts('sess-room')).toHaveLength(1);
  });
});

describe('one bad record', () => {
  const breaksFor = (sessionId: string) => {
    const real = vi.mocked(store.foldRuntimeRecords).getMockImplementation()!;
    vi.mocked(store.foldRuntimeRecords).mockImplementation((id) => {
      if (id === sessionId) throw new Error('disk full');
      real(id);
    });
  };

  it('does not stop the other waiting sends', async () => {
    stored('req-a', 'sess-a', 1);
    stored('req-b', 'sess-b', 2);
    breaksFor('sess-a');
    await resumeHeldSends();
    await submittedCount(1);
    expect(submitted()).toEqual([['sess-b', 'text of req-b']]);
  });

  it('does not stop the others that may have reached Hermes', async () => {
    stored('req-a', 'sess-a', 1);
    stored('req-b', 'sess-b', 2);
    store.markSubmitting('req-a');
    store.markSubmitting('req-b');
    breaksFor('sess-a');
    await resumeHeldSends();
    await vi.waitFor(() => expect(failedOf('sess-b')).toEqual([['text of req-b', 'unknown']]));
  });

  it('is left out of the list when it has no message', async () => {
    store.keepHeldSend({ requestId: 'bad', storedSessionId: 'sess-bad', sentAt: 1 } as never);
    stored('req-b', 'sess-b', 2);
    expect(heldIds()).toEqual(['req-b']);
    f.listSessions.mockResolvedValue([]);
    f.listWebuiSessions.mockResolvedValue([]);
    const list = await listHermesChatThreads();
    expect(list.success && list.threads.map((s) => s.id)).toContain('sess-b');
  });
});

describe('order and stacks', () => {
  it('takes every chat’s place in line at once, before keeping the ones that may have been sent', () => {
    stored('req-old', 'sess-old', 1);
    store.markSubmitting('req-old');
    stored('req-b', 'sess-b', 2);
    stored('req-c', 'sess-c', 3);
    void resumeHeldSends();
    expect([hasTurn('req-b'), hasTurn('req-c')]).toEqual([true, true]);
  });

  it('resumes each stack’s sends once', async () => {
    stored('req-a', 'sess-a', 1);
    expect(await resumeHeldSends()).toBe(1);
    stack.root = '/tmp/other-stack';
    stored('req-b', 'sess-b', 2);
    expect(await resumeHeldSends()).toBe(1);
    expect(await resumeHeldSends()).toBe(0);
  });
});

describe('a Retry and an older identical message', () => {
  const retry = (more: Record<string, unknown>) => ({
    sessionId: 'sess-b',
    messages: [{ role: 'user' as const, content: 'yes' }],
    ...more,
  });

  it('leaves the held one when it rewinds a row Hermes holds', () => {
    stored('req-b', 'sess-b', 1, 'yes');
    expect(adoptHeldForRetry(retry({ rewind: { userOrdinal: 0, rowId: 5, expectedText: 'yes' } }), 'r2')).toBeNull();
    expect(heldIds()).toEqual(['req-b']);
  });

  it('leaves the held one when a later unsent message is what it retries', () => {
    stored('req-b', 'sess-b', 1, 'yes');
    store.addFailedTurn(
      'sess-b',
      { title: 'yes', agentSlug: 'assistant' },
      { text: 'yes', noReply: { reason: 'unreachable' }, at: new Date(2000).toISOString() }
    );
    expect(adoptHeldForRetry(retry({ retry: true }), 'r2')).toBeNull();
  });

  it('leaves it when the chat has a later held message', () => {
    stored('req-b', 'sess-b', 1, 'yes');
    stored('req-c', 'sess-b', 2, 'no');
    expect(adoptHeldForRetry(retry({ retry: true }), 'r2')).toBeNull();
  });

  it('takes a held Edit when the Retry rewinds the same row', () => {
    storeHeldSend({
      requestId: 'req-b',
      sessionId: 'sess-b',
      agentSlug: 'assistant',
      sentAt: 1,
      payload: retry({ rewind: { userOrdinal: 0, rowId: 5, expectedText: 'yes' } }),
    });
    expect(adoptHeldForRetry(retry({ rewind: { userOrdinal: 0, rowId: 5, expectedText: 'yes' } }), 'r2')).not.toBeNull();
  });
});

describe('an apply that moved the model', () => {
  it('keeps a held message as unsent', async () => {
    await busy();
    await send('req-b', 'sess-b');
    await heldPhase('req-b');
    f.getMaxTurns.mockImplementationOnce(async () => {
      holdLineForApply({ always: true })!.release();
      return null;
    });
    finish('sess-a');
    await vi.waitFor(() => expect(failedOf('sess-b')).toEqual([['text of req-b', 'unreachable']]));
    await vi.waitFor(() => expect(heldIds()).toEqual([]));
  });
});
