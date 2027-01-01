import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDebugLog } from '../../../../__tests__/recordDebugLog';
import { HermesGatewaySession } from '../hermesGatewaySession';
import { JsonRpcGatewayError } from '../vendor/json-rpc-channel';
import type { JsonRpcGatewayClient } from '../vendor';

const broadcastSessionsChanged = vi.hoisted(() => vi.fn());
const gateway = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../hermesSessionsChanged', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermesSessionsChanged')>()),
  broadcastSessionsChanged,
}));
vi.mock('electron-store', () => ({
  default: class {
    private data: Record<string, unknown>;
    constructor(opts?: { defaults?: Record<string, unknown> }) {
      this.data = structuredClone(opts?.defaults ?? {});
    }
    get(key: string): unknown {
      return this.data[key];
    }
    set(key: string | Record<string, unknown>, value?: unknown): void {
      Object.assign(this.data, typeof key === 'string' ? { [key]: value } : key);
    }
  },
}));
vi.mock('../hermesGatewaySession', async (importOriginal) => {
  const real = await importOriginal<typeof import('../hermesGatewaySession')>();
  return { ...real, getHermesGatewaySession: () => gateway.current };
});

// The gateway and this module import each other, so its lookup would use the unmocked gateway.
vi.mock('../hermesSessionIds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermesSessionIds')>()),
  storedIdFor: (id: string) => (gateway.current as HermesGatewaySession).storedSessionId(id),
}));
vi.mock('../hermesWebuiSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermesWebuiSessions')>()),
  listWebuiSessions: async (): Promise<never[]> => [],
}));

import { deleteHermesSession } from '../hermesSessionDelete';
import { createHermesChat, listHermesChatThreads, resetHermesChatSessionsForTests } from '../hermesChatSessions';
import { removeStoredAgent, setSessionAgentSlug, upsertStoredChannel } from '../hermesAgentStore';
import type { ChannelRecord } from '../../../../../shared/types/hermesChannelTypes';

type Reply = unknown | JsonRpcGatewayError;

function gatewayWith(replies: Record<string, Reply>) {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const session = new HermesGatewaySession();
  vi.spyOn(session, 'ensureConnected').mockResolvedValue({
    request: async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      const reply = replies[method];
      if (reply instanceof Error) throw reply;
      return reply;
    },
  } as unknown as JsonRpcGatewayClient);
  gateway.current = session;
  return { session, sent };
}

/** Links runtime id `rt` to stored id `st`, as a create or resume does. */
function link(session: HermesGatewaySession, runtime: string, stored: string): void {
  (session as unknown as { sessionIds: { link(r: string, s: string): void } }).sessionIds.link(runtime, stored);
}

beforeEach(() => broadcastSessionsChanged.mockClear());

describe('deleteHermesSession', () => {
  it('closes the live runtime session, then deletes the stored id', async () => {
    const { session, sent } = gatewayWith({ 'session.close': { closed: true }, 'session.delete': { deleted: 'st' } });
    link(session, 'rt', 'st');
    expect(await deleteHermesSession('rt')).toEqual({ deleted: true });
    expect(sent).toEqual([
      { method: 'session.close', params: { session_id: 'rt' } },
      { method: 'session.delete', params: { session_id: 'st' } },
    ]);
    expect(session.runtimeSessionId('st')).toBeNull();
  });

  it('still deletes the stored id when the close fails', async () => {
    const lines = recordDebugLog();
    const { session, sent } = gatewayWith({
      'session.close': new JsonRpcGatewayError('session not found', { code: 4007 }),
      'session.delete': { deleted: 'st' },
    });
    link(session, 'rt', 'st');
    expect(await deleteHermesSession('rt')).toEqual({ deleted: true });
    expect(sent.map((s) => s.method)).toEqual(['session.close', 'session.delete']);
    expect(lines).toContainEqual({
      area: 'gateway',
      message: 'session.close before delete failed',
      data: { sessionId: 'st', errorName: 'JsonRpcGatewayError', errorCode: 4007 },
    });
  });

  it('reports the delete’s error, not the close’s, when both fail', async () => {
    const { session } = gatewayWith({
      'session.close': new Error('gateway hiccup'),
      'session.delete': new JsonRpcGatewayError('cannot delete an active session', { code: 4023 }),
    });
    link(session, 'rt', 'st');
    expect(await deleteHermesSession('rt')).toEqual({ deleted: false, error: 'cannot delete an active session' });
  });

  it('deletes without a close when no runtime id is live', async () => {
    const { sent } = gatewayWith({ 'session.delete': { deleted: 'st' } });
    expect(await deleteHermesSession('st')).toEqual({ deleted: true });
    expect(sent.map((s) => s.method)).toEqual(['session.delete']);
  });

  it('treats 4007 as already deleted', async () => {
    gatewayWith({ 'session.delete': new JsonRpcGatewayError('session not found', { code: 4007 }) });
    expect(await deleteHermesSession('st')).toEqual({ deleted: true });
  });

  it('returns the error for 4023 without retrying', async () => {
    const { sent } = gatewayWith({ 'session.delete': new JsonRpcGatewayError('cannot delete an active session', { code: 4023 }) });
    expect(await deleteHermesSession('st')).toEqual({ deleted: false, error: 'cannot delete an active session' });
    expect(sent).toHaveLength(1);
    expect(broadcastSessionsChanged).not.toHaveBeenCalled();
  });

  it('broadcasts sessions-changed after a delete', async () => {
    gatewayWith({ 'session.delete': { deleted: 'st' } });
    await deleteHermesSession('st');
    expect(broadcastSessionsChanged).toHaveBeenCalledTimes(1);
  });
});

describe('deleting a new chat Hermes doesn’t list yet', () => {
  // session.list leaves out a session with no messages, so Boundary lists the chat itself.
  const newChat = async (deleteReply: Reply) => {
    resetHermesChatSessionsForTests();
    const { session } = gatewayWith({ 'session.close': { closed: true }, 'session.delete': deleteReply });
    vi.spyOn(session, 'createSessionWithSeed').mockImplementation(async () => {
      link(session, 'new-rt', 'new-st');
      return 'new-rt';
    });
    vi.spyOn(session, 'listSessions').mockResolvedValue([]);
    await createHermesChat();
    expect(await listed()).toEqual(['new-st']);
  };
  const listed = async () => (await listHermesChatThreads()).threads.map((t) => t.id);

  it.each(['new-st', 'new-rt'])('takes it out of the chat list when deleted as %s', async (id) => {
    await newChat({ deleted: 'new-st' });
    expect(await deleteHermesSession(id)).toEqual({ deleted: true });
    expect(await listed()).toEqual([]);
  });

  it('takes it out when Hermes never stored it', async () => {
    await newChat(new JsonRpcGatewayError('session not found', { code: 4007 }));
    expect(await deleteHermesSession('new-rt')).toEqual({ deleted: true });
    expect(await listed()).toEqual([]);
  });

  it('keeps it when the delete fails', async () => {
    await newChat(new JsonRpcGatewayError('cannot delete an active session', { code: 4023 }));
    expect((await deleteHermesSession('new-st')).deleted).toBe(false);
    expect(await listed()).toEqual(['new-st']);
  });
});

describe('deleteHermesSession profile', () => {
  const deleted = { 'session.close': { closed: true }, 'session.delete': { deleted: 'x' } };

  it('deletes an agent’s chat from that agent’s profile', async () => {
    const { session, sent } = gatewayWith(deleted);
    link(session, 'agent-rt', 'agent-st');
    setSessionAgentSlug('agent-st', 'quiet-check-a');
    await deleteHermesSession('agent-st');
    expect(sent).toStrictEqual([
      { method: 'session.close', params: { session_id: 'agent-rt' } },
      { method: 'session.delete', params: { session_id: 'agent-st', profile: 'quiet-check-a' } },
    ]);
  });

  it('counts a chat that went with its deleted agent as deleted', async () => {
    setSessionAgentSlug('st', 'gone');
    removeStoredAgent('gone', new Date());
    const { sent } = gatewayWith({ 'session.delete': new JsonRpcGatewayError('session not found', { code: 4007 }) });
    expect(await deleteHermesSession('st')).toEqual({ deleted: true });
    expect(sent.map((s) => s.params)).toEqual([{ session_id: 'st' }]);
  });

  it('finds the agent recorded under the stored id from the runtime id', async () => {
    const { session, sent } = gatewayWith(deleted);
    link(session, 'by-rt', 'by-st');
    setSessionAgentSlug('by-st', 'quiet-check-a');
    await deleteHermesSession('by-rt');
    expect(sent.at(-1)?.params).toStrictEqual({ session_id: 'by-st', profile: 'quiet-check-a' });
  });

  it.each([
    ['a chat with no agent', 'plain-st', () => {}],
    ['the built-in agent’s chat', 'builtin-st', () => setSessionAgentSlug('builtin-st', 'assistant')],
    [
      'a channel’s chat',
      'room-st',
      () => {
        setSessionAgentSlug('room-st', 'quiet-check-a');
        upsertStoredChannel({ memberSlugs: [], id: 'room', sessionId: 'room-st' } as ChannelRecord);
      },
    ],
  ])('names no profile for %s', async (_name, id, record) => {
    const { sent } = gatewayWith(deleted);
    record();
    await deleteHermesSession(id);
    expect(sent).toStrictEqual([{ method: 'session.delete', params: { session_id: id } }]);
  });
});
