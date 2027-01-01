import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDebugLog } from '../../../../__tests__/recordDebugLog';
import { FakeGatewaySocket as FakeWS, run, tick } from './fakeGatewaySocket';

const openWindows = vi.hoisted(() => ({ count: 1 }));
const broadcasts = vi.hoisted(() => [] as Array<{ channel: string; payload: unknown }>);

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () =>
      Array.from({ length: openWindows.count }, () => ({ isDestroyed: () => false })),
  },
}));
vi.mock('../../../windows', () => ({
  broadcast: (channel: string, payload: unknown) => broadcasts.push({ channel, payload }),
}));
vi.mock('../hermesDashboardAuth', () => ({
  mintDashboardWsTicket: vi.fn(async () => ({ ticket: 't', dashboardBaseUrl: 'http://127.0.0.1:9' })),
}));
vi.mock('../../localStackMode', () => ({ stackMode: () => ({ kind: 'managed', root: '/stack' }) }));
const aliases = vi.hoisted(() => new Map<string, string>([['runtime-old', 'stored-1']]));
vi.mock('../hermesAgentStore', () => ({
  getStoredSessionAlias: (id: string) => aliases.get(id) ?? null,
  setStoredSessionAlias: (runtimeId: string, storedId: string) => aliases.set(runtimeId, storedId),
}));

const loginCreated = vi.hoisted(() => vi.fn());
vi.mock('../../loginSaves/loginSavesRuntime', () => ({ getLoginSaves: () => ({ loginCreated }) }));

import {
  getHermesGatewaySession,
  HermesGatewaySession,
  resetHermesGatewaySessionForTests,
} from '../hermesGatewaySession';
import { listParkedApprovals, respondToParkedApproval } from '../hermesApprovals';
import { listParkedCredentialRequests, respondToCredentialRequest } from '../hermesCredentialRequests';
import { listParkedClarifyRequests, respondToClarifyRequest } from '../hermesClarifyRequests';
import { beginRunningTurn, resetRunningTurnsForTests } from '../hermesRunningTurns';

const realWS = globalThis.WebSocket;
const sessions: HermesGatewaySession[] = [];

function newSession(): HermesGatewaySession {
  const gw = new HermesGatewaySession();
  sessions.push(gw);
  return gw;
}

beforeEach(() => {
  // The fake socket opens, readies and answers on timers; tests move fake time with tick().
  vi.useFakeTimers();
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWS;
  FakeWS.reset();
  FakeWS.results = { 'session.list': { sessions: [] }, 'approval.pending': { approvals: [] } };
  broadcasts.length = 0;
  openWindows.count = 1;
  resetRunningTurnsForTests();
  // The redial backoff is full jitter: random 0 makes it redial at once.
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  for (const gw of sessions.splice(0)) gw.dispose();
  resetHermesGatewaySessionForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
  (globalThis as { WebSocket: unknown }).WebSocket = realWS;
});

describe('connection owner (G06-6, new-C-2)', () => {
  it('redials a dropped socket by itself and replays the events a turn missed', async () => {
    const gw = newSession();
    const deltas: string[] = [];
    const completed = vi.fn();
    // Subscribed before any connection exists, as a turn's listeners may be.
    gw.on('message.delta', (event) => deltas.push(String((event.payload as { text?: string }).text)));
    gw.on('message.complete', completed);
    await run(gw.ensureConnected());
    const first = FakeWS.latest;
    first.serverEvent({ type: 'message.delta', session_id: 's1', seq: 1, payload: { text: 'hi' } });
    await tick();

    FakeWS.results['session.events.since'] = {
      events: [{ type: 'message.delta', session_id: 's1', seq: 2, payload: { text: ' there' } }],
    };
    first.close();
    expect(gw.connectionState).toBe('reconnecting');
    await tick(40);

    expect(FakeWS.all).toHaveLength(2);
    expect(gw.connectionState).toBe('open');
    const second = FakeWS.latest;
    const since = second.sent.find((f) => f.method === 'session.events.since');
    expect(since?.params).toEqual({ session_id: 's1', last_seen: 1 });
    second.serverEvent({ type: 'message.complete', session_id: 's1', seq: 3, payload: {} });
    await tick();

    expect(deltas).toEqual(['hi', ' there']);
    expect(completed).toHaveBeenCalledTimes(1);
  });

  it('advertises client.capabilities once per connection', async () => {
    const gw = newSession();
    await run(gw.ensureConnected());
    await tick();
    expect(FakeWS.latest.methods().filter((m) => m === 'client.capabilities')).toHaveLength(1);
  });

  it('keeps redialing a socket that drops before the gateway is ready', async () => {
    const gw = newSession();
    await run(gw.ensureConnected());
    // The next socket closes as soon as it opens; the one after it stays up.
    const realOpen = FakeWS.prototype.dispatchEvent;
    let dropNext = true;
    vi.spyOn(FakeWS.prototype, 'dispatchEvent').mockImplementation(function (this: FakeWS, event: Event) {
      const result = realOpen.call(this, event);
      if (event.type === 'open' && dropNext && FakeWS.all.length === 2) {
        dropNext = false;
        this.close();
      }
      return result;
    });
    FakeWS.latest.close();
    await tick(80);
    expect(FakeWS.all).toHaveLength(3);
    expect(gw.connectionState).toBe('open');
  });

  it('tells open listeners about the first socket and each redial, until they unsubscribe', async () => {
    const gw = newSession();
    const opened = vi.fn();
    const unsubscribe = gw.onOpen(opened);
    await run(gw.ensureConnected());
    expect(opened).toHaveBeenCalledTimes(1);

    FakeWS.latest.close();
    await tick(40);
    expect(gw.connectionState).toBe('open');
    expect(opened).toHaveBeenCalledTimes(2);

    unsubscribe();
    FakeWS.latest.close();
    await tick(40);
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it('opens even when an open listener throws', async () => {
    const gw = newSession();
    const lines = recordDebugLog();
    gw.onOpen(() => {
      throw new Error('listener broke');
    });
    await run(gw.ensureConnected());
    expect(gw.connectionState).toBe('open');
    expect(lines).toContainEqual({
      area: 'gateway',
      message: 'open listener failed',
      data: expect.objectContaining({ name: 'Error', message: 'listener broke' }),
    });
  });

  it('does not redial after dispose', async () => {
    const gw = newSession();
    await run(gw.ensureConnected());
    gw.dispose();
    await tick(40);
    expect(FakeWS.all).toHaveLength(1);
    await expect(gw.ensureConnected()).rejects.toThrow(/disposed/);
  });
});

describe('prompts before the first send (G06-16)', () => {
  it('shows credential requests and approvals from the chat list connection, in every window', async () => {
    const gw = getHermesGatewaySession();
    await run(gw.listSessions());
    const ws = FakeWS.latest;
    await tick();
    // No approval.pending for an empty session id.
    expect(ws.methods()).not.toContain('approval.pending');

    ws.serverRequest('srv-1', 'secret', { session_id: 's1', env_var: 'FOO_KEY', prompt: 'key?' });
    ws.serverRequest('srv-2', 'approval', { session_id: 's1', request_id: 'a1', command: 'rm x' });
    await tick();

    expect(ws.answerTo('srv-1')).toBeUndefined();
    expect(listParkedCredentialRequests().map((r) => r.rpcRequestId)).toEqual(['srv-1']);
    expect(broadcasts.map((b) => b.channel)).toEqual([
      'hermes-chat:credential-request',
      'hermes-chat:approval',
    ]);
    expect(gw.storedSessionId('runtime-old')).toBe('stored-1');
  });

  it('skips a credential request when no window is open to ask', async () => {
    openWindows.count = 0;
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    FakeWS.latest.serverRequest('srv-1', 'secret', { session_id: 's1', env_var: 'FOO_KEY' });
    await tick();
    expect(FakeWS.latest.answerTo('srv-1')).toMatchObject({ result: { value: '' } });
    expect(listParkedCredentialRequests()).toEqual([]);
  });
});

describe('parked requests across a dropped socket (G07-4)', () => {
  it('tells the windows a dropped socket took a credential request', async () => {
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    FakeWS.latest.serverRequest('srv-9', 'secret', { session_id: 's1', env_var: 'FOO_KEY' });
    await tick();
    FakeWS.latest.close();
    expect(broadcasts.at(-1)).toEqual({ channel: 'hermes-chat:credential-cleared', payload: { rpcRequestId: 'srv-9' } });
  });

  it('tells the windows Hermes withdrew a credential request', async () => {
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-4', 'vault.create_login', { session_id: 's1', origin: 'https://app.example.com' });
    await tick();
    ws.serverEvent({
      type: 'request.cancel',
      payload: { id: 'srv-4', method: 'vault.create_login', reason: 'timeout' },
    });
    await tick();
    expect(broadcasts.at(-1)).toEqual({ channel: 'hermes-chat:credential-cleared', payload: { rpcRequestId: 'srv-4' } });
  });

  it('clears requests the dropped socket asked, so an answer reports failure instead of vanishing', async () => {
    const gw = newSession();
    gw.setCredentialRequestNotifier(() => true);
    await run(gw.ensureConnected());
    const first = FakeWS.latest;
    first.serverRequest('srv-9', 'secret', { session_id: 's1', env_var: 'FOO_KEY' });
    await tick();
    expect(listParkedCredentialRequests()).toHaveLength(1);

    first.close();
    expect(listParkedCredentialRequests()).toEqual([]);
    const sentBefore = FakeWS.all.map((w) => w.sent.length);
    const res = await respondToCredentialRequest({ rpcRequestId: 'srv-9', value: 'v' });
    expect(res.success).toBe(false);
    expect(FakeWS.all.map((w) => w.sent.length)).toEqual(sentBefore);
  });

  it('asks again for the approvals a drop cleared, and parks each approval once', async () => {
    const gw = newSession();
    const notified = vi.fn();
    gw.setApprovalNotifier(notified);
    await run(gw.ensureConnected());
    const first = FakeWS.latest;
    first.serverRequest('srv-5', 'approval', { session_id: 's1', request_id: 'a5', command: 'ls' });
    await tick();
    expect(listParkedApprovals().map((a) => a.rpcRequestId)).toEqual(['srv-5']);

    FakeWS.results['approval.pending'] = {
      approvals: [{ request_id: 'a5', session_id: 's1', command: 'ls', choices: ['once', 'deny'] }],
    };
    first.close();
    await tick(40);
    const second = FakeWS.latest;
    expect(second).not.toBe(first);
    expect(second.sent.find((f) => f.method === 'approval.pending')?.params).toEqual({ session_id: 's1' });
    expect(listParkedApprovals().map((a) => a.rpcRequestId)).toEqual(['pending:a5']);

    // Hermes re-sends the live request on the new socket: it replaces the replayed copy.
    second.serverRequest('srv-6', 'approval', { session_id: 's1', request_id: 'a5', command: 'ls' });
    await tick();
    expect(listParkedApprovals().map((a) => a.rpcRequestId)).toEqual(['srv-6']);
  });

  it('asks for approvals of running turns after a reconnect', async () => {
    const gw = newSession();
    await run(gw.ensureConnected());
    beginRunningTurn('req-1', ['runtime-1'], null);
    FakeWS.latest.close();
    await tick(40);
    expect(FakeWS.latest.sent.find((f) => f.method === 'approval.pending')?.params).toEqual({
      session_id: 'runtime-1',
    });
  });

  it('unparks a request Hermes withdraws with request.cancel', async () => {
    const gw = newSession();
    gw.setCredentialRequestNotifier(() => true);
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-1', 'approval', { session_id: 's1', request_id: 'a1' });
    ws.serverRequest('srv-2', 'secret', { session_id: 's1', env_var: 'K' });
    await tick();
    ws.serverEvent({ type: 'request.cancel', payload: { id: 'srv-1', method: 'approval', reason: 'timeout' } });
    ws.serverEvent({ type: 'request.cancel', payload: { id: 'srv-2', method: 'secret', reason: 'timeout' } });
    await tick();
    expect(listParkedApprovals()).toEqual([]);
    expect(listParkedCredentialRequests()).toEqual([]);
  });

  it('tells windows each approval Stop cleared: live ones by request.cancel, replayed ones by approval.cancelled', async () => {
    const gw = newSession();
    const cleared: string[] = [];
    gw.setApprovalNotifier(() => undefined, (id, reason) => cleared.push(`${id}:${reason}`));
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-1', 'approval', { session_id: 's1', request_id: 'a1' });
    FakeWS.results['approval.pending'] = { approvals: [{ request_id: 'a2', session_id: 's1' }] };
    await run(gw.replayPendingApprovals(['s1']));
    await tick();
    expect(listParkedApprovals().map((a) => a.rpcRequestId)).toEqual(['srv-1', 'pending:a2']);

    // What Hermes's session.interrupt sends: the broadcast first, then a withdrawal per open request.
    ws.serverEvent({
      type: 'approval.cancelled',
      payload: { session_id: 's1', stored_session_id: 'stored-1', reason: 'interrupt', request_ids: ['a1', 'a2'] },
    });
    ws.serverEvent({ type: 'request.cancel', payload: { id: 'srv-1', method: 'approval', reason: 'interrupted' } });
    await tick();

    expect(listParkedApprovals()).toEqual([]);
    expect(cleared.sort()).toEqual(['pending:a2:cancelled', 'srv-1:cancelled']);
    const res = await run(respondToParkedApproval({ rpcRequestId: 'srv-1', choice: 'once' }));
    expect(res.errorCode).toBe('not-pending');
  });

  it('denies the stopped session\'s parked approvals itself when session.interrupt fails', async () => {
    const gw = newSession();
    const cleared: string[] = [];
    gw.setApprovalNotifier(() => undefined, (id, reason) => cleared.push(`${id}:${reason}`));
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-1', 'approval', { session_id: 's1', request_id: 'a1' });
    ws.serverRequest('srv-2', 'approval', { session_id: 's1', request_id: 'a3', choices: ['once'] });
    ws.serverRequest('srv-9', 'approval', { session_id: 's2', request_id: 'a9' });
    FakeWS.results['approval.pending'] = { approvals: [{ request_id: 'a2', session_id: 's1' }] };
    await run(gw.replayPendingApprovals(['s1']));
    FakeWS.errors['session.interrupt'] = { code: 5000, message: 'interrupt failed' };

    await run(gw.cancelPrompt('s1'));

    // The interrupt goes out first; the denies follow it.
    expect(ws.methods().indexOf('session.interrupt')).toBeLessThan(ws.methods().indexOf('approval.respond'));
    expect(ws.answerTo('srv-1')).toMatchObject({ result: { choice: 'deny' } });
    expect(ws.sent.find((f) => f.method === 'approval.respond')?.params).toEqual({
      session_id: 's1',
      request_id: 'a2',
      choice: 'deny',
    });
    expect(cleared.sort()).toEqual(['pending:a2:stop-deny', 'srv-1:stop-deny']);
    // One that offers no deny, and another session's, stay for the user.
    expect(ws.answerTo('srv-2')).toBeUndefined();
    expect(ws.answerTo('srv-9')).toBeUndefined();
    expect(listParkedApprovals().map((a) => a.rpcRequestId).sort()).toEqual(['srv-2', 'srv-9']);
  });

  it('denies nothing twice when Hermes withdrew the approval before the deny', async () => {
    const gw = newSession();
    const cleared: string[] = [];
    gw.setApprovalNotifier(() => undefined, (id, reason) => cleared.push(`${id}:${reason}`));
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-1', 'approval', { session_id: 's1', request_id: 'a1' });
    await tick();
    ws.serverEvent({ type: 'request.cancel', payload: { id: 'srv-1', method: 'approval', reason: 'interrupted' } });
    await tick();

    await run(gw.cancelPrompt('s1'));

    expect(ws.answerTo('srv-1')).toBeUndefined();
    expect(cleared).toEqual(['srv-1:request-cancel']);
  });

  it("leaves another session's approval when approval.cancelled names a different session", async () => {
    const gw = newSession();
    const cleared: string[] = [];
    gw.setApprovalNotifier(() => undefined, (id, reason) => cleared.push(`${id}:${reason}`));
    await run(gw.ensureConnected());
    FakeWS.latest.serverRequest('srv-1', 'approval', { session_id: 's2', request_id: 'a1' });
    await tick();
    FakeWS.latest.serverEvent({ type: 'approval.cancelled', payload: { session_id: 's1', request_ids: ['a1'] } });
    await tick();
    expect(listParkedApprovals()).toHaveLength(1);
    expect(cleared).toEqual([]);
  });

  it('tells windows the approvals a dropped socket took with it', async () => {
    const gw = newSession();
    const cleared: string[] = [];
    gw.setApprovalNotifier(() => undefined, (id, reason) => cleared.push(`${id}:${reason}`));
    await run(gw.ensureConnected());
    FakeWS.latest.serverRequest('srv-1', 'approval', { session_id: 's1', request_id: 'a1' });
    await tick();
    FakeWS.latest.close();
    await tick();
    expect(cleared).toEqual(['srv-1:socket']);
  });

    it('answers a vault.create_login card over the socket that asked', async () => {
    const gw = newSession();
    const notified = vi.fn(() => true);
    gw.setCredentialRequestNotifier(notified);
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-3', 'vault.create_login', {
      session_id: 's1',
      origin: 'https://app.example.com',
      site: 'app.example.com',
      identifier: 'me@example.com',
      regenerate: false,
    });
    await tick();
    expect(notified).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'vault.create_login', identifier: 'me@example.com' })
    );
    const res = await run(respondToCredentialRequest({ rpcRequestId: 'srv-3', createLogin: { generate: true } }));
    expect(res).toEqual({ success: true });
    const reply = ws.sent.find((f) => f.id === 'srv-3');
    expect(reply?.result).toEqual({ value: '{"generate":true}' });
  });

  it('drops a vault.create_login card Hermes timed out, and sends nothing for a late answer', async () => {
    const gw = newSession();
    gw.setCredentialRequestNotifier(() => true);
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-4', 'vault.create_login', {
      session_id: 's1',
      origin: 'https://app.example.com',
      site: 'app.example.com',
      identifier: 'me@example.com',
    });
    await tick();
    // Hermes's ask_viewer gives up after 180 s and publishes request.cancel with reason "timeout".
    ws.serverEvent({
      type: 'request.cancel',
      payload: { id: 'srv-4', method: 'vault.create_login', reason: 'timeout' },
    });
    await tick();
    expect(listParkedCredentialRequests()).toEqual([]);
    const sentBefore = ws.sent.length;
    const res = await run(respondToCredentialRequest({ rpcRequestId: 'srv-4', createLogin: { generate: true } }));
    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('not-pending');
    expect(ws.sent.length).toBe(sentBefore);
  });
});

describe('how the request kinds differ', () => {
  it('answers a request it cannot read in the way each kind expects', async () => {
    const gw = newSession();
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    // No session id, so none can be shown.
    ws.serverRequest('srv-1', 'secret', { env_var: 'FOO_KEY' });
    ws.serverRequest('srv-2', 'clarify', { questions: [] });
    ws.serverRequest('srv-3', 'approval', { request_id: 'a1' });
    await tick();
    expect(ws.answerTo('srv-1')).toMatchObject({ result: { value: '' } });
    expect(ws.answerTo('srv-2')?.error).toMatchObject({ code: -32602 });
    expect(ws.answerTo('srv-3')?.error).toMatchObject({ code: -32603 });
  });

  it('keeps an approval parked when nothing could show it', async () => {
    const gw = newSession();
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-1', 'approval', { session_id: 's1', request_id: 'a1' });
    await tick();
    expect(ws.answerTo('srv-1')).toBeUndefined();
    expect(listParkedApprovals().map((a) => a.rpcRequestId)).toEqual(['srv-1']);
  });

  it('asks again after a drop for the sessions of approvals and credentials, not of clarify', async () => {
    const gw = newSession();
    gw.setCredentialRequestNotifier(() => true);
    gw.setClarifyRequestNotifier(() => true);
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-1', 'approval', { session_id: 's-approval', request_id: 'a1' });
    ws.serverRequest('srv-2', 'secret', { session_id: 's-secret', env_var: 'FOO_KEY' });
    ws.serverRequest('srv-3', 'clarify', {
      session_id: 's-clarify',
      questions: [{ qid: 'q0', question: 'Which?', choices: null, multi_select: false }],
    });
    await tick();
    ws.close();
    await tick(40);
    const asked = FakeWS.latest.sent.filter((f) => f.method === 'approval.pending').map((f) => f.params);
    expect(asked).toEqual([{ session_id: 's-approval' }, { session_id: 's-secret' }]);
  });

  it('clears what is parked on dispose without telling the windows', async () => {
    const gw = newSession();
    const cleared = vi.fn();
    gw.setApprovalNotifier(() => undefined, cleared);
    gw.setClarifyRequestNotifier(() => true, cleared);
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srv-1', 'approval', { session_id: 's1', request_id: 'a1' });
    ws.serverRequest('srv-2', 'clarify', {
      session_id: 's1',
      questions: [{ qid: 'q0', question: 'Which?', choices: null, multi_select: false }],
    });
    await tick();
    expect(listParkedApprovals()).toHaveLength(1);
    expect(listParkedClarifyRequests()).toHaveLength(1);
    gw.dispose();
    await tick();
    expect(listParkedApprovals()).toEqual([]);
    expect(listParkedClarifyRequests()).toEqual([]);
    expect(cleared).not.toHaveBeenCalled();
  });
});

describe('answering a replayed approval (G07-6, G07-7)', () => {
  async function parkReplayed(): Promise<FakeWS> {
    const gw = newSession();
    await run(gw.ensureConnected());
    FakeWS.results['approval.pending'] = {
      approvals: [{ request_id: 'a1', session_id: 's1', choices: ['once', 'deny'] }],
    };
    await run(gw.replayPendingApprovals(['s1']));
    return FakeWS.latest;
  }

  it('sends nothing for a choice that was not offered, and keeps the approval', async () => {
    const ws = await parkReplayed();
    const res = await run(respondToParkedApproval({ rpcRequestId: 'pending:a1', choice: 'always' }));
    expect(res.success).toBe(false);
    const invalid = await run(respondToParkedApproval({ rpcRequestId: 'pending:a1', choice: 'yolo' as never }));
    expect(invalid.success).toBe(false);
    expect(ws.methods()).not.toContain('approval.respond');
    expect(listParkedApprovals().map((a) => a.rpcRequestId)).toEqual(['pending:a1']);
  });

  it('answers an offered choice with approval.respond and unparks it', async () => {
    const ws = await parkReplayed();
    const res = await run(respondToParkedApproval({ rpcRequestId: 'pending:a1', choice: 'once' }));
    expect(res).toEqual({ success: true });
    expect(ws.sent.find((f) => f.method === 'approval.respond')?.params).toEqual({
      session_id: 's1',
      request_id: 'a1',
      choice: 'once',
    });
    expect(listParkedApprovals()).toEqual([]);
  });

  it('reports failure and keeps the approval when approval.respond fails', async () => {
    await parkReplayed();
    FakeWS.errors['approval.respond'] = { code: 4004, message: 'no such approval' };
    const res = await run(respondToParkedApproval({ rpcRequestId: 'pending:a1', choice: 'once' }));
    expect(res).toEqual({ success: false, error: 'no such approval' });
    expect(listParkedApprovals().map((a) => a.rpcRequestId)).toEqual(['pending:a1']);
  });
});

describe('session list (CR 0033)', () => {
  it('leaves out cron sessions with no messages, keeps the rest', async () => {
    FakeWS.results['session.list'] = {
      sessions: [
        { id: 'local-skipped', title: '', preview: '', source: 'cron', message_count: 0 },
        { id: 'local-ran', title: 'Daily Journal Entry · Nov 12 03:00', source: 'cron', message_count: 2 },
        { id: 'chat-1', title: 'Plan the launch', source: 'boundary', message_count: 4 },
        { id: 'chat-2', title: 'Older stack', source: 'boundary' },
      ],
    };
    const gw = newSession();
    const listed = await run(gw.listSessions());
    expect(listed.map((s) => s.id)).toEqual(['local-ran', 'chat-1', 'chat-2']);
    expect(listed.map((s) => s.messageCount)).toEqual([2, 4, undefined]);
    expect('messageCount' in listed[2]).toBe(false);
  });

  // Hermes orders the rows by last activity but sends only `started_at` (`_listing_rows`,
  // `_session_row_summary`), so a chat was last used no earlier than any chat below it.
  it('dates an old chat used recently no earlier than the chats listed below it', async () => {
    const at = (day: number) => Date.UTC(2026, 11, day) / 1000;
    FakeWS.results['session.list'] = {
      sessions: [
        { id: 'old-used-today', source: 'telegram', started_at: at(1) },
        { id: 'new', source: 'boundary', started_at: at(20) },
        { id: 'older', source: 'boundary', started_at: at(10) },
        { id: 'undated', source: 'boundary' },
      ],
    };
    const listed = await run(newSession().listSessions());
    expect(listed.map((s) => [s.id, s.updatedAt?.slice(0, 10), s.createdAt?.slice(0, 10)])).toEqual([
      ['old-used-today', '2026-12-20', '2026-12-01'],
      ['new', '2026-12-20', '2026-12-20'],
      ['older', '2026-12-10', '2026-12-10'],
      ['undated', undefined, undefined],
    ]);
  });
});

describe('clarify requests (the agent asks the person)', () => {
  const batch = {
    session_id: 's1',
    questions: [
      { qid: 'q0', question: 'Which email?', choices: ['me@example.com (Recommended)', 'work@example.com'], multi_select: false },
      { qid: 'q1', question: 'Anything else?', choices: null, multi_select: false },
    ],
  };

  it('parks a clarify request, shows it in every window and answers it over the socket that asked', async () => {
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srq-1', 'clarify', batch);
    await tick();

    expect(ws.answerTo('srq-1')).toBeUndefined();
    expect(broadcasts.map((b) => b.channel)).toEqual(['hermes-chat:clarify-request']);
    expect(listParkedClarifyRequests().map((r) => r.rpcRequestId)).toEqual(['srq-1']);

    const res = await run(
      respondToClarifyRequest({ rpcRequestId: 'srq-1', answers: { q0: 'me@example.com' } })
    );
    expect(res).toEqual({ success: true });
    expect(ws.answerTo('srq-1')?.result).toEqual({ answers: { q0: 'me@example.com', q1: null } });
    expect(listParkedClarifyRequests()).toEqual([]);
  });

  it('skips every question when no window is open to ask', async () => {
    openWindows.count = 0;
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    FakeWS.latest.serverRequest('srq-1', 'clarify', batch);
    await tick();
    expect(FakeWS.latest.answerTo('srq-1')?.result).toEqual({});
    expect(listParkedClarifyRequests()).toEqual([]);
  });

  it('refuses a clarify request with no questions it can show', async () => {
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    FakeWS.latest.serverRequest('srq-1', 'clarify', { session_id: 's1', questions: [] });
    await tick();
    expect(FakeWS.latest.answerTo('srq-1')?.error).toMatchObject({ code: -32602 });
    expect(broadcasts).toEqual([]);
  });

  it('drops a request Hermes withdraws, tells the windows, and sends nothing for a late answer', async () => {
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    const ws = FakeWS.latest;
    ws.serverRequest('srq-1', 'clarify', batch);
    await tick();
    // Hermes gives up after agent.clarify_timeout (90 s by default) and sends request.cancel.
    ws.serverEvent({ type: 'request.cancel', payload: { id: 'srq-1', method: 'clarify', reason: 'timeout' } });
    await tick();
    expect(listParkedClarifyRequests()).toEqual([]);
    expect(broadcasts.at(-1)).toEqual({ channel: 'hermes-chat:clarify-cleared', payload: { rpcRequestId: 'srq-1' } });

    const sentBefore = ws.sent.length;
    const res = await run(respondToClarifyRequest({ rpcRequestId: 'srq-1', answers: { q0: 'x' } }));
    expect(res.errorCode).toBe('not-pending');
    expect(ws.sent.length).toBe(sentBefore);
  });

  it('clears requests a dropped socket asked and tells the windows', async () => {
    const gw = getHermesGatewaySession();
    await run(gw.ensureConnected());
    FakeWS.latest.serverRequest('srq-1', 'clarify', batch);
    await tick();
    FakeWS.latest.close();
    expect(listParkedClarifyRequests()).toEqual([]);
    expect(broadcasts.at(-1)).toEqual({ channel: 'hermes-chat:clarify-cleared', payload: { rpcRequestId: 'srq-1' } });
  });
});

describe('a login the agent created', () => {
  it('passes vault.login_created’s payload on, with no turn listening', async () => {
    const gw = newSession();
    await run(gw.ensureConnected());
    const payload = {
      session_id: 's1',
      profile: 'default',
      handle: 'vault_0123456789ab',
      origin: 'https://new.example.com',
      identifier: 'sam@example.com',
      regenerated: false,
    };
    FakeWS.latest.serverEvent({ type: 'vault.login_created', session_id: 's1', seq: 1, payload });
    await tick();
    expect(loginCreated).toHaveBeenCalledExactlyOnceWith(payload);
  });
});
