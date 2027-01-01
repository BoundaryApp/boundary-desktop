/**
 * Turns waiting in line (workload plan Phase 1), for a busy local model server or for a model that
 * running replies keep from being applied: the second chat waits before `prompt.submit` and checks
 * its model again, Stop withdraws it and keeps its message, and a refusal after the wait keeps it.
 * The fakes and mock factories every hermesChatSessions*.test.ts file shares are in
 * hermesChatSessionsFixture.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../hermesAgentStore';
import * as channels from '../hermesChannels';
import * as chatProjects from '../hermesChatProjects';
import * as sessionInference from '../sessionInference';
import * as webuiSync from '../hermesWebuiSync';
import {
  handleHermesChatCancel,
  resetHermesChatSessionsForTests,
  runHermesHeldTurnNow,
  runPlanStepTurn,
  startHermesChatStream,
  withdrawHeldTurnsForQuit,
} from '../hermesChatSessions';
import { resetHeldSendsForTests } from '../heldSends';
import { resetReplyEndingsForTests } from '../hermesReplyEndings';
import { listRunningTurns, resetRunningTurnsForTests } from '../hermesRunningTurns';
import {
  admittedTurns,
  heldTurnRequestIdsForTests,
  holdLineForApply,
  resetWorkloadSchedulerForTests,
  type TurnNeed,
  type TurnPlace,
} from '../workloadScheduler';
import { notifyHermesReplaced } from '../../hermesLifecycle';
import * as projectStore from '../hermesProjectStore';
import { FAKE_SETTLE_TIMER, resetChatSessionFakes, resetModuleMocks } from './hermesChatSessionsFixture';

const f = await vi.hoisted(async () => (await import('./hermesChatSessionsFixture')).createChatSessionFakes());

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
vi.mock('../../writingVoices/agentWritingVoices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../writingVoices/agentWritingVoices')>()),
  writingVoiceTurnContext: async (id: string) => ({ voiceName: id, text: `voice ${id}`, log: null as null }),
}));
const LOCAL = 'http://127.0.0.1:1234';
const { resumeSession, submitPrompt, emitGateway, ensureResolvedInferenceReady, persistDebugLog } = f;

const local: TurnNeed = { kind: 'server', server: LOCAL, limit: 1 };
const cloud: TurnNeed = { kind: 'none' };
type Check = (sessionId: string, onApply: unknown, turn: TurnPlace) => Promise<unknown>;

/** A check that finds the chat needs `need`, as the real one claims it. */
const finds =
  (need: TurnNeed): Check =>
  async (_sessionId, _onApply, turn) => {
    turn.enter();
    return turn.claim(need) ? { ok: true, resolved: {} } : { ok: false, wait: need.kind, model: '' };
  };
/** A check that finds Hermes on another model, and moves it once nothing else runs. */
const switches =
  (model: string, applied: () => void, failed = false): Check =>
  async (_sessionId, _onApply, turn) => {
    turn.enter();
    if (!turn.claim({ kind: 'switch', model })) return { ok: false, wait: 'switch', model };
    applied();
    if (failed) return { ok: false, error: 'It didn’t switch.', errorCode: 'apply-failed' };
    turn.claim(cloud);
    return { ok: true, resolved: {} };
  };
const refuses = (error: string, errorCode: string) => async () => ({ ok: false, error, errorCode });

beforeEach(() => {
  resetHermesChatSessionsForTests();
  resetRunningTurnsForTests();
  resetHeldSendsForTests();
  resetReplyEndingsForTests();
  resetWorkloadSchedulerForTests();
  resetModuleMocks(store, channels, chatProjects, sessionInference, webuiSync);
  resetChatSessionFakes(f);
});

describe('turns waiting in line', () => {
  const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
  const sent = (channel: string) =>
    sender.send.mock.calls.filter(([name]) => name === channel).map(([, event]) => event);
  const submittedSessions = () => submitPrompt.mock.calls.map((call) => call[0]);
  const logLines = (message: string) =>
    persistDebugLog.mock.calls.filter((call) => call[1] === message).map((call) => call[2] as Record<string, unknown>);

  /** What a chat's next checks answer, in order; then the default for its name. */
  let checks: Record<string, Check[]>;

  beforeEach(() => {
    vi.clearAllMocks();
    resumeSession.mockImplementation(async (id: string) => ({ sessionId: id, messages: [] }));
    submitPrompt.mockResolvedValue({ status: 'streaming' });
    vi.mocked(store.getChannelBySessionId).mockReturnValue(null);
    checks = {};
    ensureResolvedInferenceReady.mockImplementation(((sessionId, onApply, turn) => {
      const check = checks[sessionId]?.shift() ?? finds(sessionId.startsWith('sess-cloud') ? cloud : local);
      return check(sessionId, onApply, turn);
    }) as Check as never);
    vi.useFakeTimers({ toFake: [...FAKE_SETTLE_TIMER] });
  });
  afterEach(() => vi.useRealTimers());

  const send = (requestId: string, sessionId: string) =>
    startHermesChatStream(sender as never, {
      requestId,
      sessionId,
      messages: [{ role: 'user', content: `hello from ${sessionId}` }],
    });

  it('holds chat B until chat A ends, then submits it with no further action', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));

    const b = await send('req-b', 'sess-b');
    expect(b.success).toBe(true);
    await vi.waitFor(() =>
      expect(sent('hermes-chat:phase')).toContainEqual(
        expect.objectContaining({
          requestId: 'req-b',
          phase: 'held',
          held: { position: 1, ahead: 1, limit: 1, runningSessionIds: ['sess-a'], waitingFor: 'server' },
        })
      )
    );
    expect(submittedSessions()).toEqual(['sess-a']);
    expect(listRunningTurns().find((t) => t.requestId === 'req-b')?.admission).toBe('held');

    emitGateway('message.complete', { session_id: 'sess-a', payload: { status: 'complete', text: 'done' } });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-b']));
    expect(listRunningTurns().find((t) => t.requestId === 'req-b')?.admission).toBe('running');
    expect(logLines('turn held')).toEqual([
      expect.objectContaining({ requestId: 'req-b', server: LOCAL, position: 1, limit: 1 }),
    ]);
    expect(logLines('turn admitted').map((l) => [l.requestId, l.how])).toEqual([
      ['req-a', 'free'],
      ['req-b', 'released'],
    ]);
  });

  it('Stop on held B withdraws it, keeps its message, closes its window and leaves A running', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await send('req-b', 'sess-b');
    await vi.waitFor(() => expect(sent('hermes-chat:phase')).toContainEqual(expect.objectContaining({ phase: 'held' })));

    handleHermesChatCancel({ requestId: 'req-b', reason: 'stopped' });

    await vi.waitFor(() =>
      expect(sent('hermes-chat:end')).toContainEqual(expect.objectContaining({ requestId: 'req-b', finishReason: 'cancel' }))
    );
    expect(submittedSessions()).toEqual(['sess-a']);
    expect(f.cancelPrompt).not.toHaveBeenCalled();
    expect(store.addFailedTurn).toHaveBeenCalledWith(
      'sess-b',
      expect.anything(),
      expect.objectContaining({ text: 'hello from sess-b', noReply: { reason: 'withdrawn' } })
    );
    // The window opened before the hold ends at its start, as a refused send's does.
    const ended = vi.mocked(sessionInference.noteTurnEnded).mock.calls.find(([ids]) => ids.includes('sess-b'));
    expect(ended?.[1]).toBe(ended?.[2]);
    expect(listRunningTurns().map((t) => t.requestId)).toEqual(['req-a']);
  });

  it('Stop on running A keeps it listed while it winds down, then frees its slot once', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await send('req-b', 'sess-b');
    await send('req-c', 'sess-c');
    await vi.waitFor(() => expect(logLines('turn held')).toHaveLength(2));

    handleHermesChatCancel({ requestId: 'req-a', reason: 'stopped' });
    // Stopped but not yet ended: windows still see it, and Stop by its chat finds nothing more.
    expect(listRunningTurns().map((t) => t.requestId)).toEqual(['req-a', 'req-b', 'req-c']);
    handleHermesChatCancel({ requestId: 'unknown', sessionId: 'sess-a', reason: 'interrupted' });

    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-b']));
    await vi.advanceTimersByTimeAsync(0);
    expect(submittedSessions()).toEqual(['sess-a', 'sess-b']);
    expect(logLines('turn admitted').map((l) => l.requestId)).toEqual(['req-a', 'req-b']);
    expect(logLines('turn end').find((l) => l.requestId === 'req-a')).toMatchObject({ outcome: 'stopped' });
    expect(listRunningTurns().map((t) => [t.requestId, t.admission])).toEqual([
      ['req-b', 'running'],
      ['req-c', 'held'],
    ]);

    // Let B and C finish, so nothing of theirs is left waiting for the next test.
    emitGateway('message.complete', { session_id: 'sess-b', payload: { status: 'complete', text: 'b' } });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-b', 'sess-c']));
    emitGateway('message.complete', { session_id: 'sess-c', payload: { status: 'complete', text: 'c' } });
    await vi.waitFor(() => expect(listRunningTurns()).toEqual([]));
  });

  it('Run now starts held B while A runs', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await send('req-b', 'sess-b');
    await vi.waitFor(() => expect(sent('hermes-chat:phase')).toContainEqual(expect.objectContaining({ phase: 'held' })));

    expect(runHermesHeldTurnNow({ requestId: 'req-b' })).toEqual({ success: true });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-b']));
  });

  it('runs three chats in the order they were sent', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await send('req-b', 'sess-b');
    await send('req-c', 'sess-c');
    await vi.waitFor(() => expect(logLines('turn held')).toHaveLength(2));

    emitGateway('message.complete', { session_id: 'sess-a', payload: { status: 'complete', text: 'a' } });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-b']));
    emitGateway('message.complete', { session_id: 'sess-b', payload: { status: 'complete', text: 'b' } });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-b', 'sess-c']));
  });

  it('sends a chat on OpenRouter at once while a local reply runs', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await send('req-cloud', 'sess-cloud');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-cloud']));
    expect(sent('hermes-chat:phase')).not.toContainEqual(expect.objectContaining({ phase: 'held' }));
  });

  it('quitting takes held turns out of line and leaves their messages stored', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await send('req-b', 'sess-b');
    await vi.waitFor(() => expect(sent('hermes-chat:phase')).toContainEqual(expect.objectContaining({ phase: 'held' })));

    expect(await withdrawHeldTurnsForQuit()).toBe(1);
    await vi.waitFor(() => expect(listRunningTurns().map((t) => t.requestId)).toEqual(['req-a']));
    expect(store.addFailedTurn).not.toHaveBeenCalled();
    expect(store.listHeldSends().map((h) => h.requestId)).toEqual(['req-b']);
    expect(submittedSessions()).toEqual(['sess-a']);
  });

  const finish = (sessionId: string) =>
    emitGateway('message.complete', { session_id: sessionId, payload: { status: 'complete', text: 'done' } });
  const held = (requestId: string) =>
    vi.waitFor(() =>
      expect(sent('hermes-chat:phase')).toContainEqual(expect.objectContaining({ requestId, phase: 'held' }))
    );
  const refused = (requestId: string) =>
    vi.waitFor(() => {
      const event = sent('hermes-chat:error').find((e) => e.requestId === requestId);
      expect(event).toBeDefined();
      return event;
    });
  /** Chat A runs on a cloud model, and B waits to move Hermes to another. */
  const holdForSwitch = async (applied: () => void = () => undefined, ...then: Check[]) => {
    await send('req-a', 'sess-cloud-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a']));
    checks['sess-b'] = [switches('big', applied), ...(then.length ? then : [switches('big', applied)])];
    const result = await send('req-b', 'sess-b');
    await held('req-b');
    return result;
  };
  const nothingLeft = () => {
    expect(admittedTurns()).toEqual([]);
    expect(heldTurnRequestIdsForTests()).toEqual([]);
    expect(listRunningTurns()).toEqual([]);
  };

  it('a send that needs a switch is held, then applies and submits when the other reply ends', async () => {
    const applied = vi.fn();
    expect(await holdForSwitch(applied)).toMatchObject({ success: true, sessionId: 'sess-b' });
    expect(sent('hermes-chat:phase')).toContainEqual(
      expect.objectContaining({
        requestId: 'req-b',
        held: { position: 1, ahead: 1, limit: 1, runningSessionIds: ['sess-cloud-a'], waitingFor: 'switch', model: 'big' },
      })
    );
    expect(applied).not.toHaveBeenCalled();
    expect(store.addFailedTurn).not.toHaveBeenCalled();
    expect(runHermesHeldTurnNow({ requestId: 'req-b' })).toEqual({ success: false });

    finish('sess-cloud-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a', 'sess-b']));
    expect(applied).toHaveBeenCalledOnce();
    expect(listRunningTurns()).toEqual([expect.objectContaining({ requestId: 'req-b', admission: 'running' })]);
    finish('sess-b');
    await vi.waitFor(nothingLeft);
  });

  it('checks the model again after the wait, before it submits', async () => {
    const applied = vi.fn();
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await send('req-cloud', 'sess-cloud');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-cloud']));
    // By the time the server is free, the chat has another model, which needs a switch.
    checks['sess-b'] = [finds(local), switches('big', applied), switches('big', applied)];
    await send('req-b', 'sess-b');
    await held('req-b');
    finish('sess-a');
    await vi.waitFor(() =>
      expect(sent('hermes-chat:phase')).toContainEqual(
        expect.objectContaining({ requestId: 'req-b', held: expect.objectContaining({ waitingFor: 'switch' }) })
      )
    );
    expect(submittedSessions()).toEqual(['sess-a', 'sess-cloud']);
    expect(applied).not.toHaveBeenCalled();
    finish('sess-cloud');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-cloud', 'sess-b']));
    expect(applied).toHaveBeenCalledOnce();
    expect(ensureResolvedInferenceReady.mock.calls.filter(([id]) => id === 'sess-b')).toHaveLength(3);
  });

  it('a refusal after the wait keeps the text, reports its code and frees the line', async () => {
    await holdForSwitch(undefined, refuses('This project is private.', 'private-refused') as Check);
    await send('req-c', 'sess-cloud-c');
    await held('req-c');
    finish('sess-cloud-a');
    expect(await refused('req-b')).toEqual({
      requestId: 'req-b',
      error: 'This project is private.',
      errorCode: 'private-refused',
    });
    expect(store.addFailedTurn).toHaveBeenCalledWith(
      'sess-b',
      expect.anything(),
      expect.objectContaining({
        text: 'hello from sess-b',
        noReply: { reason: 'unreachable', error: 'This project is private.' },
        errorCode: 'private-refused',
      })
    );
    const ended = vi.mocked(sessionInference.noteTurnEnded).mock.calls.find(([ids]) => ids.includes('sess-b'));
    expect(ended?.[1]).toBe(ended?.[2]);
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a', 'sess-cloud-c']));
    finish('sess-cloud-c');
    await vi.waitFor(nothingLeft);
  });

  it('a switch that fails after the wait is reported and frees the line', async () => {
    await holdForSwitch(undefined, switches('big', () => undefined, true));
    await send('req-c', 'sess-cloud-c');
    finish('sess-cloud-a');
    expect(await refused('req-b')).toMatchObject({ errorCode: 'apply-failed' });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a', 'sess-cloud-c']));
  });

  it('a refusal before any wait is returned at once and leaves nothing in line', async () => {
    checks['sess-b'] = [refuses('No.', 'private-refused') as Check];
    expect(await send('req-b', 'sess-b')).toMatchObject({ success: false, errorCode: 'private-refused' });
    nothingLeft();
  });

  it('leaves the line when the check throws, before or after the wait', async () => {
    const throws: Check = async () => {
      throw new Error('boom');
    };
    checks['sess-b'] = [throws];
    expect(await send('req-b', 'sess-b')).toMatchObject({ success: false });
    nothingLeft();
    await holdForSwitch(undefined, throws);
    finish('sess-cloud-a');
    expect(await refused('req-b')).toMatchObject({ errorCode: 'gateway-unreachable' });
    await vi.waitFor(nothingLeft);
  });

  it('Stop while it waits for a switch lets the turns behind it go', async () => {
    await holdForSwitch();
    await send('req-c', 'sess-cloud-c');
    await held('req-c');
    handleHermesChatCancel({ requestId: 'req-b', reason: 'stopped' });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a', 'sess-cloud-c']));
    expect(store.addFailedTurn).toHaveBeenCalledWith(
      'sess-b',
      expect.anything(),
      expect.objectContaining({ noReply: { reason: 'withdrawn' } })
    );
  });

  it('Stop during the check after the wait submits nothing and keeps the text', async () => {
    await holdForSwitch(undefined, async (id, onApply, turn) => {
      const answer = await switches('big', () => undefined)(id, onApply, turn);
      handleHermesChatCancel({ requestId: 'req-b', reason: 'stopped' });
      return answer;
    });
    finish('sess-cloud-a');
    await vi.waitFor(nothingLeft);
    expect(submittedSessions()).toEqual(['sess-cloud-a']);
    expect(store.addFailedTurn).toHaveBeenCalledWith(
      'sess-b',
      expect.anything(),
      expect.objectContaining({ noReply: { reason: 'withdrawn' } })
    );
  });

  it('refuses when the agent was deleted while it waited', async () => {
    await holdForSwitch();
    vi.mocked(store.agentDeleted).mockImplementation(() => true);
    finish('sess-cloud-a');
    expect(await refused('req-b')).toMatchObject({ error: 'This agent was deleted.' });
    expect(submittedSessions()).toEqual(['sess-cloud-a']);
    await vi.waitFor(nothingLeft);
  });

  it('refuses, with the text kept, when its project was removed while it waited', async () => {
    vi.mocked(chatProjects.conversationProjectId).mockImplementation((id) => (id === 'sess-b' ? 'proj-1' : null));
    const project = vi
      .spyOn(projectStore, 'getStoredHermesProject')
      .mockImplementation((id) => (id === 'proj-1' ? ({ id, name: 'P' } as never) : null));
    const applied = vi.fn();
    await holdForSwitch(applied);
    project.mockReturnValue(null);
    vi.mocked(chatProjects.conversationProjectId).mockReturnValue(null);
    finish('sess-cloud-a');
    expect(await refused('req-b')).toMatchObject({ error: expect.stringMatching(/project was removed/) });
    expect(applied).not.toHaveBeenCalled();
    expect(store.addFailedTurn).toHaveBeenCalledWith(
      'sess-b',
      expect.anything(),
      expect.objectContaining({ text: 'hello from sess-b' })
    );
    project.mockRestore();
  });

  it('refuses when the chat was private at the send and no longer is', async () => {
    vi.mocked(chatProjects.conversationProjectId).mockImplementation((id) => (id === 'sess-b' ? 'proj-1' : null));
    let privacyLocalOnly = true;
    const project = vi
      .spyOn(projectStore, 'getStoredHermesProject')
      .mockImplementation((id) => (id === 'proj-1' ? ({ id, name: 'P', inference: { privacyLocalOnly } } as never) : null));
    await holdForSwitch();
    privacyLocalOnly = false;
    finish('sess-cloud-a');
    expect(await refused('req-b')).toMatchObject({ error: expect.stringMatching(/was private when/) });
    expect(submittedSessions()).toEqual(['sess-cloud-a']);
    project.mockRestore();
  });

  describe('when another chat’s switch restarts Hermes meanwhile', () => {
    it('resumes its session under its new id before it submits', async () => {
      await holdForSwitch();
      notifyHermesReplaced('settings-restart');
      resumeSession.mockImplementation(async (id: string) => ({ sessionId: `${id}-live`, messages: [] }));
      finish('sess-cloud-a');
      await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a', 'sess-b-live']));
      expect(listRunningTurns()[0].sessionIds).toEqual(expect.arrayContaining(['sess-b', 'sess-b-live']));
    });

    it('starts a chat Hermes never stored again, and its old id leads to the new session', async () => {
      await send('req-a', 'sess-cloud-a');
      await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a']));
      f.createSessionWithSeed.mockResolvedValueOnce('sess-new').mockResolvedValueOnce('sess-again');
      checks['sess-new'] = [switches('big', () => undefined), switches('big', () => undefined)];
      const result = await startHermesChatStream(sender as never, {
        requestId: 'req-new',
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(result).toMatchObject({ success: true, sessionId: 'sess-new' });
      await held('req-new');
      notifyHermesReplaced('settings-restart');
      resumeSession.mockRejectedValue(new Error('session not found'));
      finish('sess-cloud-a');
      await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-cloud-a', 'sess-again']));
      expect(f.replaceSession).toHaveBeenCalledWith('sess-new', 'sess-again');
    });

    it('is refused with its text kept when its session can’t be opened again', async () => {
      await holdForSwitch();
      notifyHermesReplaced('settings-restart');
      resumeSession.mockRejectedValue(new Error('database locked'));
      finish('sess-cloud-a');
      expect(await refused('req-b')).toMatchObject({ errorCode: 'gateway-unreachable' });
      expect(store.addFailedTurn).toHaveBeenCalledWith('sess-b', expect.anything(), expect.anything());
      await vi.waitFor(nothingLeft);
    });
  });

  it('two sends of one chat start in the order they were sent, though the first resolves later', async () => {
    let resume!: () => void;
    resumeSession.mockImplementationOnce(async (id: string) => {
      await new Promise<void>((resolve) => (resume = resolve));
      return { sessionId: id, messages: [] };
    });
    const first = send('req-1', 'sess-cloud');
    const second = send('req-2', 'sess-cloud');
    await held('req-2');
    expect(submittedSessions()).toEqual([]);
    resume();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(submitPrompt).toHaveBeenCalledTimes(2));
    expect(logLines('turn admitted').map((l) => l.requestId)).toEqual(['req-1', 'req-2']);
  });

  it('takes the voice chip from the plan it submits, not the one from before the wait', async () => {
    const history = (rowId: number) => [
      { role: 'user', content: 'first', rowId: 1 },
      { role: 'assistant', content: 'ok', rowId: 2 },
      { role: 'user', content: 'second', rowId },
    ];
    f.getSessionHistory.mockResolvedValueOnce(history(12)).mockResolvedValueOnce(history(14));
    vi.mocked(store.getPromptWritingVoice).mockImplementation((_id, row) => (row === 14 ? 'late' : 'early'));
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    await startHermesChatStream(sender as never, {
      requestId: 'req-b',
      sessionId: 'sess-b',
      messages: [{ role: 'user', content: 'second' }],
      rewind: { userOrdinal: 1, expectedText: 'second' },
    });
    await held('req-b');
    finish('sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-b']));
    expect(submitPrompt.mock.calls[1][2]).toMatchObject({
      truncate: { rowId: 14 },
      context: expect.stringContaining('voice late'),
    });
  });

  it('submits nothing when an apply it didn’t wait for ran after its check, and keeps the text', async () => {
    f.getMaxTurns.mockImplementationOnce(async () => {
      holdLineForApply({ always: true })!.release();
      return null;
    });
    await send('req-b', 'sess-cloud');
    expect(await refused('req-b')).toMatchObject({ error: expect.stringMatching(/model changed/) });
    expect(submitPrompt).not.toHaveBeenCalled();
    expect(store.addFailedTurn).toHaveBeenCalledWith(
      'sess-cloud',
      expect.anything(),
      expect.objectContaining({ text: 'hello from sess-cloud' })
    );
    await vi.waitFor(nothingLeft);
  });

  const planStep = () => {
    const onHeld = vi.fn();
    const end = runPlanStepTurn({
      sessionId: 'sess-step',
      text: 'do step one',
      signal: new AbortController().signal,
      onSubmitted: async () => undefined,
      onHeld,
    });
    return { end, onHeld };
  };

  it('tells a plan step it is held, then that it was admitted', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    const step = planStep();
    await vi.waitFor(() => expect(step.onHeld.mock.calls).toEqual([[true]]));

    emitGateway('message.complete', { session_id: 'sess-a', payload: { status: 'complete', text: 'a' } });
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a', 'sess-step']));
    expect(step.onHeld.mock.calls).toEqual([[true], [false]]);
    emitGateway('message.complete', { session_id: 'sess-step', payload: { status: 'complete', text: 'one' } });
    await expect(step.end).resolves.toEqual({ end: 'finished', text: 'one' });
  });

  it('stores nothing for a plan step that waits, and reports one stopped there as stopped', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    const step = planStep();
    await vi.waitFor(() => expect(step.onHeld).toHaveBeenCalledWith(true));

    // Its run sends it again after a quit, so a stored copy would send it twice.
    expect(store.listHeldSends()).toEqual([]);
    expect(listRunningTurns().find((t) => t.admission === 'held')).toMatchObject({ posted: true });
    handleHermesChatCancel({ requestId: 'unknown', sessionId: 'sess-step' });
    await expect(step.end).resolves.toEqual({ end: 'stopped' });
    expect(step.onHeld.mock.calls).toEqual([[true], [false]]);
    expect(store.addFailedTurn).not.toHaveBeenCalled();
  });

  it('fails a plan step refused after its wait, with nothing kept', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    checks['sess-step'] = [finds(local), refuses('No model.', 'apply-failed') as Check];
    const step = planStep();
    await vi.waitFor(() => expect(step.onHeld).toHaveBeenCalledWith(true));
    finish('sess-a');
    await expect(step.end).resolves.toEqual({ end: 'failed', error: 'No model.' });
    expect(store.addFailedTurn).not.toHaveBeenCalled();
    await vi.waitFor(nothingLeft);
  });

  it('stops saying a plan step is held when its check after the wait throws', async () => {
    await send('req-a', 'sess-a');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-a']));
    checks['sess-step'] = [
      finds(local),
      async () => {
        throw new Error('gateway down');
      },
    ];
    const step = planStep();
    await vi.waitFor(() => expect(step.onHeld).toHaveBeenCalledWith(true));
    finish('sess-a');
    await expect(step.end).resolves.toMatchObject({ end: 'failed' });
    expect(step.onHeld.mock.calls).toEqual([[true], [false]]);
  });

  it('says a message sent during a plan step waits for the step, and refuses Run now', async () => {
    checks['sess-step'] = [finds(cloud), finds(cloud), finds(cloud)];
    const step = planStep();
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-step']));
    await send('req-b', 'sess-step');
    await held('req-b');
    expect(sent('hermes-chat:phase').find((e) => e.phase === 'held' && e.sessionId === 'sess-step' && e.requestId === 'req-b')?.held).toEqual({
      position: 1,
      ahead: 1,
      limit: 1,
      runningSessionIds: ['sess-step'],
      waitingFor: 'step',
    });
    expect(runHermesHeldTurnNow({ requestId: 'req-b' })).toEqual({ success: false });
    // Another chat isn't kept waiting.
    await send('req-c', 'sess-cloud');
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-step', 'sess-cloud']));
    finish('sess-step');
    await step.end;
    await vi.waitFor(() => expect(submittedSessions()).toEqual(['sess-step', 'sess-cloud', 'sess-step']));
    finish('sess-step');
    finish('sess-cloud');
    await vi.waitFor(nothingLeft);
  });
});
