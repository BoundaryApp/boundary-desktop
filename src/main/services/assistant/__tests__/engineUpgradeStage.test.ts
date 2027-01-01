import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('../AssistantStackStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../AssistantStackStore')>()),
  getStartRuns: (): never[] => [],
  recordStartRun: h.record,
}));

import {
  resetRuntimeProvisionProgressForTests,
  setRuntimeProvisionStage,
} from '../../containerRuntime/provisionProgress';
import { followEngineUpgradeStage } from '../engineUpgradeStage';
import {
  beginStartRun,
  emitStage,
  finishStartTimer,
  getAssistantStackLifecycle,
  lifecycleTestHooks,
} from '../stackLifecycle';

describe('the engine update as a start-up step', () => {
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    lifecycleTestHooks.resetAll();
    resetRuntimeProvisionProgressForTests();
    h.record.mockReset();
    stop = followEngineUpgradeStage();
  });
  afterEach(() => {
    stop();
    lifecycleTestHooks.resetAll();
    resetRuntimeProvisionProgressForTests();
    vi.useRealTimers();
  });

  it('shows while the engine updates, then gives the step back', () => {
    beginStartRun(false);
    emitStage('hostSetup', 'Setting up…');
    setRuntimeProvisionStage('upgrade');
    expect(getAssistantStackLifecycle()).toMatchObject({ phase: 'starting', stage: 'engineUpgrade' });
    setRuntimeProvisionStage('connect');
    expect(getAssistantStackLifecycle()).toMatchObject({ phase: 'starting', stage: 'hostSetup' });
  });

  it('shows when the update began before the start did', () => {
    setRuntimeProvisionStage('upgrade');
    expect(getAssistantStackLifecycle().phase).toBe('idle');
    emitStage('provision', 'Preparing…');
    expect(getAssistantStackLifecycle().stage).toBe('engineUpgrade');
  });

  it('leaves the update out of what later starts are expected to take', () => {
    beginStartRun(false);
    emitStage('provision', 'Preparing…');
    setRuntimeProvisionStage('upgrade');
    vi.advanceTimersByTime(20 * 60_000);
    setRuntimeProvisionStage('connect');
    vi.advanceTimersByTime(5_000);
    finishStartTimer();
    expect(h.record).toHaveBeenCalledWith('relaunch', expect.objectContaining({ stackUp: 5_000 }));
  });

  it('does nothing on a start with no update', () => {
    emitStage('provision', 'Preparing…');
    setRuntimeProvisionStage('start');
    setRuntimeProvisionStage('connect');
    expect(getAssistantStackLifecycle().stage).toBe('provision');
  });
});
