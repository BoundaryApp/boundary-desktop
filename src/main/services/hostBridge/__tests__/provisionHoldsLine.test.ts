/** Giving Hermes new bridge tokens runs the model apply, so it takes the line for turns. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApplyAssistantLlmResult } from '../../../../shared/types/assistantStack';
import type { ProvisionHermes } from '../hostBridgeService';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  apply: vi.fn(),
  ready: vi.fn(async () => true),
}));

vi.mock('../../../ipc', () => ({
  handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn),
  handleResult: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn),
}));
vi.mock('../../assistant/AssistantStackService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistant/AssistantStackService')>()),
  applyLlmConnectionToHermes: h.apply,
  applyHostBridgeBrowserToHermes: vi.fn(),
  isAssistantStackReady: h.ready,
}));
vi.mock('../hostBridgeService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hostBridgeService')>()),
  stopHostBridgeAgent: (provision: ProvisionHermes) => provision(),
  resumeHostBridgeAgent: (provision: ProvisionHermes) => provision(),
  rotateHostBridgeAgentTokens: (provision: ProvisionHermes) => provision(),
}));

import { registerHostBridgeHandlers } from '../ipcHandlers';
import { HermesApplyQueue, type ApplyRun } from '../../assistant/hermesApplyQueue';
import { joinTurnLine, resetWorkloadSchedulerForTests } from '../../assistant/hermes/workloadScheduler';

const place = (requestId: string) =>
  joinTurnLine({ requestId, sessionIds: [requestId], sentAt: 0, signal: new AbortController().signal });

/** The app's apply queue over runs the test finishes. */
function queueRuns() {
  const runs: Array<{ connection: unknown; finish: (result: ApplyAssistantLlmResult) => void }> = [];
  const queue = new HermesApplyQueue<unknown>(
    (connection) => new Promise((finish) => runs.push({ connection, finish }))
  );
  const request = (connection: unknown, options: { onRestart?: () => void } = {}) =>
    queue.request(connection, {
      showProgress: false,
      onRestart: options.onRestart ? [options.onRestart] : [],
      onStage: [],
      restoresRunningHermes: false,
    } satisfies ApplyRun);
  h.apply.mockImplementation(request);
  return { runs, request };
}

beforeEach(() => {
  h.handlers.clear();
  h.ready.mockReset().mockResolvedValue(true);
  h.apply.mockReset();
  resetWorkloadSchedulerForTests();
  registerHostBridgeHandlers();
});

describe('provisioning Hermes', () => {
  it.each([
    ['Stop agent', 'host-bridge:agent-stopped', [true]],
    ['turning access back on', 'host-bridge:agent-stopped', [false]],
    ['rotating the tokens', 'host-bridge:rotate-tokens', []],
  ] as const)('%s lets no turn start until it ends, and sends one that was checking back', async (_name, channel, args) => {
    const { runs } = queueRuns();
    const checking = place('checking');
    checking.enter();
    const done = h.handlers.get(channel)!({}, ...args);
    const next = place('next');
    expect(next.enter()).toBe(false);
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(checking.claim({ kind: 'none' })).toBe(false);
    runs[0].finish({ success: true });
    await done;
    expect((await checking.wait()).kind).toBe('admitted');
    expect(next.enter()).toBe(true);
  });

  it('queued behind a turn’s own apply, leaves that turn to check again once it has run', async () => {
    const { runs, request } = queueRuns();
    const turn = place('turn');
    turn.enter();
    turn.claim({ kind: 'switch', model: 'local' });
    const own = request('local');
    const done = h.handlers.get('host-bridge:rotate-tokens')!({});
    await vi.waitFor(() => expect(h.apply).toHaveBeenCalledOnce());
    runs[0].finish({ success: true });
    await own;
    expect(turn.claim({ kind: 'none' })).toBe(false);
    const slot = vi.fn();
    void turn.wait().then(slot);
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(slot).not.toHaveBeenCalled();
    runs[1].finish({ success: true });
    await done;
    await vi.waitFor(() => expect(slot).toHaveBeenCalledWith(expect.objectContaining({ kind: 'admitted' })));
  });

  it('frees the line when the stack is down or the apply throws', async () => {
    h.ready.mockResolvedValueOnce(false);
    await h.handlers.get('host-bridge:rotate-tokens')!({});
    expect(h.apply).not.toHaveBeenCalled();
    h.apply.mockRejectedValueOnce(new Error('boom'));
    await expect(h.handlers.get('host-bridge:rotate-tokens')!({})).rejects.toThrow('boom');
    expect(place('r1').enter()).toBe(true);
  });
});
