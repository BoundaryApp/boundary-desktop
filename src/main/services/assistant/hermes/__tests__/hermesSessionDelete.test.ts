import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HermesGatewaySession } from '../hermesGatewaySession';
import { JsonRpcGatewayError } from '../vendor/json-rpc-channel';
import type { JsonRpcGatewayClient } from '../vendor';

const broadcastSessionsChanged = vi.hoisted(() => vi.fn());
const gateway = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../hermesSessionsChanged', () => ({ broadcastSessionsChanged }));
vi.mock('../hermesGatewaySession', async (importOriginal) => {
  const real = await importOriginal<typeof import('../hermesGatewaySession')>();
  return { ...real, getHermesGatewaySession: () => gateway.current };
});

import { deleteHermesSession } from '../hermesSessionDelete';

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
  (session as unknown as { linkStored(r: string, s: string): void }).linkStored(runtime, stored);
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
    const { session, sent } = gatewayWith({
      'session.close': new JsonRpcGatewayError('session not found', { code: 4007 }),
      'session.delete': { deleted: 'st' },
    });
    link(session, 'rt', 'st');
    expect(await deleteHermesSession('rt')).toEqual({ deleted: true });
    expect(sent.map((s) => s.method)).toEqual(['session.close', 'session.delete']);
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
