/** Calibration's turn in the line for turns, over the app's own gateway rather than a stand-in. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sessions: 0, check: vi.fn(), moveSentChain: vi.fn() }));
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../../AssistantStackService', () => ({ isAssistantStackReady: async () => true }));
vi.mock('../../hermes/hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({
    createSessionWithSeed: async () => `rt-${(h.sessions += 1)}`,
    storedSessionId: (id: string) => id.replace('rt', 'st'),
  }),
}));
vi.mock('../../hermes/sessionInference', () => ({
  ensureResolvedInferenceReady: h.check,
  moveSentChain: h.moveSentChain,
}));

import { appCalibrationGateway } from '../writingVoiceCalibration';
import {
  admittedTurns,
  joinTurnLine,
  resetWorkloadSchedulerForTests,
  type TurnNeed,
  type TurnPlace,
} from '../../hermes/workloadScheduler';
import { notifyHermesReplaced } from '../../hermesLifecycle';

const finds = (need: TurnNeed) => async (_id: string, _onApply: unknown, turn: TurnPlace) => {
  turn.enter();
  return turn.claim(need) ? { ok: true } : { ok: false, wait: need.kind, model: '' };
};
const server: TurnNeed = { kind: 'server', server: 'http://127.0.0.1:1234', limit: 1 };

beforeEach(() => {
  h.sessions = 0;
  h.moveSentChain.mockClear();
  resetWorkloadSchedulerForTests();
  h.check.mockImplementation(finds(server));
});

describe('a calibration', () => {
  it('waits for the local server like any turn, then holds its slot until it is released', async () => {
    const chat = joinTurnLine({ requestId: 'chat', sessionIds: ['c'], sentAt: 0, signal: new AbortController().signal });
    chat.enter();
    chat.claim(server);
    const gateway = await appCalibrationGateway();
    const session = await gateway.createSession();
    const settled = vi.fn();
    const gate = gateway.gate(session.id);
    void gate.then(settled);
    await vi.waitFor(() => expect(h.check).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    chat.leave();
    const result = await gate;
    expect(admittedTurns()).toEqual([expect.objectContaining({ sessionIds: ['rt-1', 'st-1'], decided: true })]);
    expect(result).not.toHaveProperty('session');
    if ('release' in result) result.release();
    expect(admittedTurns()).toEqual([]);
  });

  it('opens its session again when Hermes was restarted while it waited', async () => {
    const gateway = await appCalibrationGateway();
    const session = await gateway.createSession();
    notifyHermesReplaced('settings-restart');
    expect(await gateway.gate(session.id)).toMatchObject({ ok: true, session: { id: 'rt-2', storedId: 'st-2' } });
    expect(h.moveSentChain).toHaveBeenCalledWith('rt-1', 'rt-2');
  });

  it('leaves the line when it is refused or its check throws', async () => {
    const gateway = await appCalibrationGateway();
    h.check.mockImplementationOnce(async (_id: string, _onApply: unknown, turn: TurnPlace) => {
      turn.enter();
      return { ok: false, error: 'No model.' };
    });
    expect(await gateway.gate('rt-9')).toEqual({ ok: false, error: 'No model.' });
    expect(admittedTurns()).toEqual([]);
    h.check.mockImplementationOnce(async (_id: string, _onApply: unknown, turn: TurnPlace) => {
      turn.enter();
      throw new Error('boom');
    });
    await expect(gateway.gate('rt-9')).rejects.toThrow('boom');
    expect(admittedTurns()).toEqual([]);
  });
});
