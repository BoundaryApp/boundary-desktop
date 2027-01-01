import { describe, expect, it, vi } from 'vitest';
import { HermesGatewaySession } from '../hermesGatewaySession';
import type { JsonRpcGatewayClient } from '../vendor';
import { JsonRpcGatewayError } from '../vendor/json-rpc-channel';

async function createParams(opts?: Parameters<HermesGatewaySession['createSessionWithSeed']>[0]) {
  const sent: Record<string, unknown>[] = [];
  const session = new HermesGatewaySession();
  vi.spyOn(session, 'ensureConnected').mockResolvedValue({
    request: async (_method: string, params: Record<string, unknown>) => {
      sent.push(params);
      return { session_id: 'new' };
    },
  } as unknown as JsonRpcGatewayClient);
  await session.createSessionWithSeed(opts);
  return sent[0];
}

describe('createSessionWithSeed hidden', () => {
  it('sends hidden when asked', async () => {
    expect(await createParams({ hidden: true })).toMatchObject({ hidden: true });
  });

  it('leaves hidden out otherwise', async () => {
    expect(await createParams({ title: 'Chat' })).not.toHaveProperty('hidden');
  });
});

async function resumeParams(opts?: Parameters<HermesGatewaySession['resumeSession']>[1]) {
  const sent: Record<string, unknown>[] = [];
  const session = new HermesGatewaySession();
  vi.spyOn(session, 'ensureConnected').mockResolvedValue({
    request: async (_method: string, params: Record<string, unknown>) => {
      sent.push(params);
      return { session_id: 's', messages_omitted: true };
    },
  } as unknown as JsonRpcGatewayClient);
  await session.resumeSession('s', opts);
  return sent[0];
}

describe('session context', () => {
  it('is sent on create and resume, null included, and left out when not given', async () => {
    expect(await createParams({ context: 'voice' })).toMatchObject({ context: 'voice' });
    expect(await createParams({ context: null })).toHaveProperty('context', null);
    expect(await createParams({})).not.toHaveProperty('context');
    expect(await resumeParams({ context: 'voice' })).toMatchObject({ context: 'voice' });
    expect(await resumeParams({ context: null })).toHaveProperty('context', null);
    expect(await resumeParams({ omitMessages: true })).not.toHaveProperty('context');
  });
});

async function deleteParams(opts?: Parameters<HermesGatewaySession['deleteSession']>[1]) {
  const sent: Record<string, unknown>[] = [];
  const session = new HermesGatewaySession();
  vi.spyOn(session, 'ensureConnected').mockResolvedValue({
    request: async (_method: string, params: Record<string, unknown>) => {
      sent.push(params);
      return { deleted: 's' };
    },
  } as unknown as JsonRpcGatewayClient);
  await session.deleteSession('s', opts);
  return sent[0];
}

describe('deleteSession profile', () => {
  it('is sent trimmed, and left out when empty', async () => {
    expect(await deleteParams({ profile: ' scout ' })).toStrictEqual({ session_id: 's', profile: 'scout' });
    for (const opts of [undefined, { profile: null }, { profile: ' ' }]) {
      expect(await deleteParams(opts)).toStrictEqual({ session_id: 's' });
    }
  });
});

describe('deleteProfile', () => {
  const sessionAnswering = (result: unknown) => {
    const request = vi.fn(async () => result);
    const session = new HermesGatewaySession();
    vi.spyOn(session, 'ensureConnected').mockResolvedValue({ request } as unknown as JsonRpcGatewayClient);
    return { session, request };
  };

  it('runs profile delete through cli.exec and answers only the exit code', async () => {
    const { session, request } = sessionAnswering({ blocked: false, code: 1, output: '/opt/data/profiles/ana' });
    expect(await session.deleteProfile('ana')).toStrictEqual({ code: 1 });
    // The call outlasts Hermes's own limit, so a slow delete is answered rather than lost.
    expect(request).toHaveBeenCalledWith('cli.exec', { argv: ['profile', 'delete', 'ana', '--yes'], timeout: 120 }, 130_000);
  });

  it('throws when Hermes refuses to run it', async () => {
    const { session } = sessionAnswering({ blocked: true, code: -1, output: '', hint: 'no' });
    await expect(session.deleteProfile('ana')).rejects.toThrow('blocked');
  });
});

describe('resumeSession running and auto_continue', () => {
  async function resume(reply: Record<string, unknown>) {
    const session = new HermesGatewaySession();
    vi.spyOn(session, 'ensureConnected').mockResolvedValue({
      request: async () => ({ session_id: 's', messages_omitted: true, ...reply }),
    } as unknown as JsonRpcGatewayClient);
    return session.resumeSession('s');
  }

  it('returns a running turn and a scheduled continuation', async () => {
    expect(await resume({ running: true, auto_continue: { attempt: 2, interrupted_at: 1 } })).toEqual({
      sessionId: 's',
      messages: [],
      running: true,
      autoContinue: { attempt: 2 },
    });
  });

  it('answers not running and no continuation when the reply says nothing', async () => {
    expect(await resume({})).toMatchObject({ running: false, autoContinue: null });
  });
});

describe('readTranscript', () => {
  const rows = [
    { role: 'user', text: 'Sweep.' },
    { role: 'tool', name: 'mcp__boundary__finish_step', args: { step_id: 's1' } },
  ];
  /** Hermes v1.0.0: only a session that was already live is answered with `turn_started_at`. */
  const warm = { session_id: 'rt', stored_session_id: 'kept', messages: rows, turn_started_at: null as number | null };
  const cold = { session_id: 'rt', stored_session_id: 'kept', messages: rows, running: false };

  function answering(...replies: unknown[]) {
    const request = vi.fn(async (_method: string, _params: Record<string, unknown>) => {
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const session = new HermesGatewaySession();
    vi.spyOn(session, 'ensureConnected').mockResolvedValue({ request } as unknown as JsonRpcGatewayClient);
    return { session, request };
  }

  it('returns the rows as they are, tool rows included', async () => {
    const { session, request } = answering(cold);
    expect(await session.readTranscript('kept', { profile: 'ana' })).toEqual({
      runtimeId: 'rt',
      rows,
      running: false,
      continuedAt: null,
      liveBefore: false,
    });
    expect(request).toHaveBeenCalledWith('session.resume', { session_id: 'kept', source: 'boundary', profile: 'ana' });
  });

  it('counts a turn whose agent is still being built as running', async () => {
    const { session } = answering({ ...warm, running: false, status: 'starting' }, { ...warm, running: true }, warm);
    const running = async () => (await session.readTranscript('kept'))?.running;
    expect([await running(), await running(), await running()]).toEqual([true, true, false]);
  });

  it('says whether another process had the session open first', async () => {
    expect((await answering(warm).session.readTranscript('kept'))?.liveBefore).toBe(true);
    const { session } = answering(cold, warm);
    await session.readTranscript('kept');
    expect((await session.readTranscript('kept'))?.liveBefore).toBe(false);
  });

  it.each([
    ['the chat screen', (s: HermesGatewaySession) => s.resumeSession('kept')],
    ['an earlier read', (s: HermesGatewaySession) => s.readTranscript('kept')],
    ['a call that needed the session live', (s: HermesGatewaySession) => s.setSessionTitle('kept', 'Shed')],
  ])('remembers a continuation that was answered to %s', async (_name, first) => {
    const { session } = answering({ ...cold, auto_continue: { attempt: 1, interrupted_at: 1 } }, warm);
    const before = Date.now();
    await first(session);
    expect((await session.readTranscript('kept'))?.continuedAt).toBeGreaterThanOrEqual(before);
  });

  it('answers null for a session Hermes never stored, and passes on any other error', async () => {
    const { session } = answering(new JsonRpcGatewayError('session not found', { code: 4007 }));
    expect(await session.readTranscript('kept')).toBeNull();
    await expect(answering(new JsonRpcGatewayError('busy', { code: 5000 })).session.readTranscript('kept')).rejects.toThrow('busy');
  });

  it('counts a session it created as its own', async () => {
    const { session } = answering({ session_id: 'rt', stored_session_id: 'kept' }, warm);
    await session.createSessionWithSeed();
    expect((await session.readTranscript('kept'))?.liveBefore).toBe(false);
  });
});

describe('interruptTurn', () => {
  it('says so when Hermes was not told', async () => {
    const session = new HermesGatewaySession();
    const request = vi.fn(async () => ({ status: 'interrupted' }));
    const connect = vi.spyOn(session, 'ensureConnected').mockResolvedValue({ request } as unknown as JsonRpcGatewayClient);
    await session.interruptTurn('rt');
    expect(request).toHaveBeenCalledWith('session.interrupt', { session_id: 'rt' });
    connect.mockRejectedValue(new Error('gateway not connected'));
    await expect(session.interruptTurn('rt')).rejects.toThrow('not connected');
  });
});
