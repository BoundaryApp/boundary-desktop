import { beforeEach, describe, expect, it, vi } from 'vitest';

const flag = vi.hoisted(() => ({ on: false, changed: (): void => undefined }));
const pinStepPlanTools = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const broadcast = vi.hoisted(() => vi.fn());
const persistDebugLog = vi.hoisted(() => vi.fn());
vi.mock('../../../../featureFlags', () => ({
  isFeatureFlagOn: () => flag.on,
  appFeatureFlags: () => ({ onChange: (fn: () => void): void => {
      flag.changed = fn;
    } }),
}));
vi.mock('../../hermesSettingsApply', () => ({ pinStepPlanTools }));
vi.mock('../../../windows', () => ({ broadcast }));
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog }));
const handlers = vi.hoisted(() => new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>());
const planRuns = vi.hoisted(() => ({ summarise: vi.fn(), run: vi.fn(), answer: vi.fn(), stop: vi.fn() }));
vi.mock('../../../../ipc', () => ({ handle: vi.fn(), handleResult: handlers.set.bind(handlers) }));
vi.mock('../planRunsApp', () => ({ STEP_PLANS_FLAG: 'BOUNDARY_STEP_PLANS', getPlanRuns: () => planRuns }));
vi.mock('../stepPlanStore', () => ({ openStepPlan: vi.fn(), changeStepPlan: vi.fn() }));

import { registerStepPlanHandlers } from '../stepPlanIpc';

const turn = async (on: boolean) => {
  flag.on = on;
  flag.changed();
  await Promise.resolve();
  await Promise.resolve();
};

describe('the step plans flag', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flag.on = false;
    registerStepPlanHandlers();
  });

  it('pins the tool when switched on, and tells the chat each time', async () => {
    await turn(true);
    await turn(true);
    await turn(false);
    expect(pinStepPlanTools).toHaveBeenCalledTimes(1);
    expect(broadcast.mock.calls).toEqual([
      ['step-plans:on-changed', true],
      ['step-plans:on-changed', false],
    ]);
  });

  it('logs a pin that failed', async () => {
    pinStepPlanTools.mockRejectedValueOnce(new Error('container gone'));
    await turn(true);
    expect(persistDebugLog).toHaveBeenCalledWith('step-plans', 'step plan tools not pinned', expect.anything());
  });
});

describe('a plan’s run', () => {
  it.each([
    ['summarise', { sessionId: 'chat', callId: 'call_0' }],
    ['run', { sessionId: 'chat', callId: 'call_0', chatSummary: 'Tidy.' }],
    ['answer', { runId: 'k3j9x2ab', holdId: 'h', answer: { choice: 'go' } }],
  ] as const)('passes step-plans:%s to the run host', async (name, payload) => {
    planRuns[name].mockResolvedValue({ success: true });
    expect(await handlers.get(`step-plans:${name}`)!({}, payload)).toEqual({ success: true });
    expect(planRuns[name]).toHaveBeenCalledWith(payload);
  });

  it('stops the run it is given', async () => {
    planRuns.stop.mockReturnValue({ success: true });
    expect(await handlers.get('step-plans:stop')!({}, { runId: 'k3j9x2ab' })).toEqual({ success: true });
    expect(planRuns.stop).toHaveBeenCalledWith('k3j9x2ab');
  });
});
