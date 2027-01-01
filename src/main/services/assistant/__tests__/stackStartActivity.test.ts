import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLifecycleSnapshot } from '../../../../shared/assistantStackLifecycle';

const { ensure, apply, resume } = vi.hoisted(() => ({ ensure: vi.fn(), apply: vi.fn(), resume: vi.fn(async () => 0) }));
vi.mock('../hermes/heldSends', () => ({ resumeHeldSends: resume }));
vi.mock('../stackStart', () => ({ ensureAssistantStackRunning: ensure }));
vi.mock('../hermesSettingsApply', () => ({ applyLlmConnectionToHermes: apply }));
vi.mock('../../onboarding/OpenAiOnboardingStore', () => ({ getLlmConnection: async () => ({ model: 'm' }) }));
vi.mock('../../inference/appInferenceChoice', () => ({ getAppSharedModel: (): null => null }));

import { setLifecycle } from '../stackLifecycle';
import { ensureAssistantStackAndApplyLlm, ensureAssistantStackRunningAndResume } from '../stackLaunch';
import { joinTurnLine, resetWorkloadSchedulerForTests } from '../hermes/workloadScheduler';
import { isStackComingUp, isStackStartRunning, trackStackBringUp, trackStackStart, whenStackStartSettled } from '../stackStartActivity';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const phase = (name: 'idle' | 'starting' | 'ready') => setLifecycle(createLifecycleSnapshot(name, { message: name }));

afterEach(() => {
  phase('idle');
  resetWorkloadSchedulerForTests();
});

describe('stack start activity', () => {
  it('counts the stack as coming up until its bring-up reaches ready', async () => {
    phase('starting');
    const up = deferred();
    const tracked = trackStackBringUp(up.promise);
    expect(isStackComingUp()).toBe(true);
    phase('ready');
    expect(isStackComingUp()).toBe(false);
    up.resolve();
    await tracked;
    phase('starting');
    expect(isStackComingUp()).toBe(false);
  });

  it('settles only when every tracked start has ended, a failed one included', async () => {
    const first = deferred();
    const second = deferred();
    const failed = trackStackStart(first.promise).catch((error: Error) => error.message);
    void trackStackStart(second.promise);
    const settled = vi.fn();
    const waiting = whenStackStartSettled().then(settled);
    first.reject(new Error('compose failed'));
    expect(await failed).toBe('compose failed');
    expect(settled).not.toHaveBeenCalled();
    expect(isStackStartRunning()).toBe(true);
    second.resolve();
    await waiting;
    expect(isStackStartRunning()).toBe(false);
  });

  it('counts the model settings step as part of the start', async () => {
    const applied = deferred<{ success: boolean; error: string }>();
    ensure.mockResolvedValue({ success: true, status: { ready: true } });
    apply.mockReturnValue(applied.promise);
    const start = ensureAssistantStackAndApplyLlm();
    await vi.waitFor(() => expect(apply).toHaveBeenCalled());
    expect(isStackStartRunning()).toBe(true);
    applied.resolve({ success: false, error: 'no model' });
    await start;
    expect(isStackStartRunning()).toBe(false);
  });

  it('lets no turn start while it applies the model, and tells those that wait of a restart', async () => {
    const place = joinTurnLine({ requestId: 'r1', sessionIds: ['s1'], sentAt: 0, signal: new AbortController().signal });
    const applied = deferred<{ success: boolean }>();
    ensure.mockResolvedValue({ success: true, status: { ready: true } });
    apply.mockReset().mockReturnValue(applied.promise);
    const start = ensureAssistantStackAndApplyLlm();
    await vi.waitFor(() => expect(apply).toHaveBeenCalled());
    expect(place.enter()).toBe(false);
    const restarting = vi.fn();
    void place.applyEnded(restarting);
    apply.mock.calls[0][1].onRestart();
    expect(restarting).toHaveBeenCalledOnce();
    applied.resolve({ success: true });
    await start;
    expect(place.enter()).toBe(true);
  });

  it('starts the held sends once the model is applied, before the line is free, without waiting for them', async () => {
    const applied = deferred<{ success: boolean }>();
    ensure.mockResolvedValue({ success: true, status: { ready: true } });
    apply.mockReset().mockReturnValue(applied.promise);
    resume.mockClear();
    const free: boolean[] = [];
    resume.mockImplementationOnce(() => {
      const place = joinTurnLine({ requestId: 'r2', sessionIds: ['s2'], sentAt: 0, signal: new AbortController().signal });
      free.push(place.enter());
      return new Promise<number>(() => undefined);
    });
    const start = ensureAssistantStackAndApplyLlm();
    await vi.waitFor(() => expect(apply).toHaveBeenCalled());
    expect(resume).not.toHaveBeenCalled();
    applied.resolve({ success: true });
    await start;
    expect(resume).toHaveBeenCalledOnce();
    expect(free).toEqual([false]);
  });

  it('starts the held sends after a start by hand that succeeds, and not after one that fails', async () => {
    resume.mockClear();
    ensure.mockResolvedValueOnce({ success: false, error: 'no engine' });
    await ensureAssistantStackRunningAndResume();
    expect(resume).not.toHaveBeenCalled();
    ensure.mockResolvedValueOnce({ success: true, status: { ready: true } });
    expect((await ensureAssistantStackRunningAndResume()).success).toBe(true);
    expect(resume).toHaveBeenCalledOnce();
  });

  it('leaves them to a start that is about to apply the model', async () => {
    const up = deferred<{ success: boolean; status: { ready: boolean } }>();
    const applied = deferred<{ success: boolean }>();
    ensure.mockReset().mockReturnValue(up.promise);
    apply.mockReset().mockReturnValue(applied.promise);
    resume.mockClear();
    const byHand = ensureAssistantStackRunningAndResume();
    const launch = ensureAssistantStackAndApplyLlm();
    up.resolve({ success: true, status: { ready: true } });
    await byHand;
    expect(resume).not.toHaveBeenCalled();
    applied.resolve({ success: true });
    await launch;
    expect(resume).toHaveBeenCalledOnce();
  });
});
