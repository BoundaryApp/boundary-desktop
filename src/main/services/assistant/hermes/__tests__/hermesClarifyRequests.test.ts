import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerRequest } from '../vendor/json-rpc-channel';

const debugLog = vi.hoisted(() => vi.fn());
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: debugLog }));
import {
  clearParkedClarifyRequests,
  dropParkedClarifyRequest,
  listParkedClarifyRequests,
  parkClarifyRequest,
  respondToClarifyRequest,
} from '../hermesClarifyRequests';

// Params as Hermes v0.23.2 sends them (`tui_gateway/server.py::_clarify_block`): always a list.
function request(params: Record<string, unknown>, extra: Partial<ServerRequest> = {}) {
  const respond = vi.fn();
  const req: ServerRequest = {
    id: 'srq-1',
    method: 'clarify',
    params: { session_id: 's1', ...params },
    respond,
    fail: vi.fn(),
    ...extra,
  };
  return { req, respond };
}

const oneQuestion = {
  questions: [{ qid: 'q0', question: 'Which email?', choices: null as string[] | null, multi_select: false }],
};

const batch = {
  questions: [
    { qid: 'q0', question: 'Which email?', choices: ['me@example.com (Recommended)', 'work@example.com'], multi_select: false },
    { qid: 'q1', question: 'Which plans?', choices: ['Free', 'Pro', 'Team'], multi_select: true },
    { qid: 'q2', question: 'Anything else?', choices: null as string[] | null, multi_select: false },
  ],
};

describe('hermesClarifyRequests', () => {
  afterEach(() => {
    clearParkedClarifyRequests();
    debugLog.mockClear();
  });

  it('logs ids and counts, never a question or an answer', async () => {
    const { req } = request(batch);
    parkClarifyRequest(req);
    await respondToClarifyRequest({ rpcRequestId: 'srq-1', answers: { q0: 'me@example.com' } });
    expect(debugLog.mock.calls).toEqual([
      ['clarify', 'asked', { rpcRequestId: 'srq-1', sessionId: 's1', questions: 3, multiSelect: 1, replayed: false }],
      [
        'clarify',
        'answered',
        { rpcRequestId: 'srq-1', sessionId: 's1', cancelledAll: false, answered: 1, skipped: 2 },
      ],
    ]);
    expect(JSON.stringify(debugLog.mock.calls)).not.toMatch(/example\.com|Which/);
  });

  it('parks a batch with the recommended label taken off its choice', () => {
    const { req } = request(batch);
    const event = parkClarifyRequest(req);
    expect(event).toEqual({
      rpcRequestId: 'srq-1',
      sessionId: 's1',
      replayed: false,
      questions: [
        {
          qid: 'q0',
          question: 'Which email?',
          choices: ['me@example.com', 'work@example.com'],
          recommended: 'me@example.com',
          multiSelect: false,
        },
        { qid: 'q1', question: 'Which plans?', choices: ['Free', 'Pro', 'Team'], multiSelect: true },
        { qid: 'q2', question: 'Anything else?', choices: [], multiSelect: false },
      ],
    });
    expect(listParkedClarifyRequests()).toHaveLength(1);
  });

  it('keeps the answers Hermes already locked when it replays a request after a reconnect', () => {
    const { req } = request({ ...batch, answers: { q0: 'work@example.com', q1: null, q9: 'x' } }, { replayed: true });
    expect(parkClarifyRequest(req)).toMatchObject({
      replayed: true,
      answered: { q0: 'work@example.com', q1: null },
    });
  });

  it.each([
    ['no session', { session_id: '', ...oneQuestion }],
    ['no questions', { questions: [] }],
    ['six questions', { questions: Array.from({ length: 6 }, (_, i) => ({ qid: `q${i}`, question: 'Q?' })) }],
    ['an empty question', { questions: [{ qid: 'q0', question: '  ' }] }],
    ['a repeated qid', { questions: [{ qid: 'q0', question: 'A?' }, { qid: 'q0', question: 'B?' }] }],
  ])('refuses a request with %s', (_name, params) => {
    expect(parkClarifyRequest(request(params).req)).toBeNull();
    expect(listParkedClarifyRequests()).toEqual([]);
  });

  it('ignores other methods', () => {
    expect(parkClarifyRequest(request(oneQuestion, { method: 'approval' }).req)).toBeNull();
  });

  it('sends every answer keyed by qid, a multi-select as a JSON array and a missing one as skipped', async () => {
    const { req, respond } = request(batch);
    parkClarifyRequest(req);
    const res = await respondToClarifyRequest({
      rpcRequestId: 'srq-1',
      answers: { q0: ' me@example.com ', q1: ['Free', 'Team'] },
    });
    expect(res).toEqual({ success: true });
    expect(respond).toHaveBeenCalledWith({
      answers: { q0: 'me@example.com', q1: '["Free","Team"]', q2: null },
    });
    expect(listParkedClarifyRequests()).toEqual([]);
  });

  it('sends an empty answer or an empty pick as skipped', async () => {
    const { req, respond } = request(batch);
    parkClarifyRequest(req);
    await respondToClarifyRequest({ rpcRequestId: 'srq-1', answers: { q0: '  ', q1: [], q2: null } });
    expect(respond).toHaveBeenCalledWith({ answers: { q0: null, q1: null, q2: null } });
  });

  it('cancels the whole set without answers', async () => {
    const { req, respond } = request(batch);
    parkClarifyRequest(req);
    await respondToClarifyRequest({ rpcRequestId: 'srq-1' });
    // A response without `answers` is Hermes's cancel-all (`tools/clarify_batch.py::settle_batch`).
    expect(respond).toHaveBeenCalledWith({});
  });

  it.each([
    ['an unknown qid', { q7: 'x' }, 'Invalid answer'],
    ['several picks for a single-select question', { q0: ['a', 'b'] }, 'Pick one answer'],
    ['a number', { q2: 4 as unknown as string }, 'Invalid answer'],
    ['an answer over 16 KiB', { q2: 'x'.repeat(16 * 1024 + 1) }, 'That answer is too long'],
  ])('refuses %s and keeps the request', async (_name, answers, error) => {
    const { req, respond } = request(batch);
    parkClarifyRequest(req);
    expect(await respondToClarifyRequest({ rpcRequestId: 'srq-1', answers })).toEqual({ success: false, error });
    expect(respond).not.toHaveBeenCalled();
    expect(listParkedClarifyRequests()).toHaveLength(1);
  });

  it('keeps the request when the answer cannot be sent', async () => {
    const { req } = request(oneQuestion);
    parkClarifyRequest(req, () => {
      throw new Error('Hermes gateway dropped');
    });
    expect(await respondToClarifyRequest({ rpcRequestId: 'srq-1', answers: { q0: 'a' } })).toEqual({
      success: false,
      error: 'Hermes gateway dropped',
    });
    expect(listParkedClarifyRequests()).toHaveLength(1);
  });

  it('reports a request that is no longer parked', async () => {
    const { req } = request(oneQuestion);
    parkClarifyRequest(req);
    expect(dropParkedClarifyRequest('srq-1')).toBe(true);
    expect(await respondToClarifyRequest({ rpcRequestId: 'srq-1', answers: { q0: 'a' } })).toMatchObject({
      success: false,
      errorCode: 'not-pending',
    });
  });

  it('refuses the older single form, which v0.23.2 no longer sends', () => {
    expect(parkClarifyRequest(request({ question: 'Proceed?', choices: ['Yes', 'No'] }).req)).toBeNull();
  });
});
