import { describe, expect, it } from 'vitest';
import type { ApplyAssistantLlmResult } from '../../../../shared/types/assistantStack';
import { HermesApplyQueue, type ApplyRun } from '../hermesApplyQueue';

/** A run the test finishes by hand, recording what each call received. */
function fakeRuns() {
  const calls: Array<{ connection: string; options: ApplyRun; finish: (result: ApplyAssistantLlmResult) => void; fail: (error: Error) => void }> = [];
  const run = (connection: string, options: ApplyRun) =>
    new Promise<ApplyAssistantLlmResult>((resolve, reject) => {
      calls.push({ connection, options, finish: resolve, fail: reject });
    });
  return { calls, run };
}

const options = (overrides: Partial<ApplyRun> = {}): ApplyRun => ({
  showProgress: false,
  onRestart: [],
  onStage: [],
  restoresRunningHermes: false,
  ...overrides,
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('HermesApplyQueue', () => {
  it('runs one apply at a time and runs requests made during it once, with the latest connection', async () => {
    const { calls, run } = fakeRuns();
    const queue = new HermesApplyQueue(run);
    const first = queue.request('a', options());
    const second = queue.request('b', options());
    const third = queue.request('c', options({ showProgress: true }));
    expect(calls.map((c) => c.connection)).toEqual(['a']);

    calls[0].finish({ success: true });
    await expect(first).resolves.toEqual({ success: true });
    await flush();
    expect(calls.map((c) => c.connection)).toEqual(['a', 'c']);
    expect(calls[1].options.showProgress).toBe(true);

    calls[1].finish({ success: false, error: 'no' });
    await expect(second).resolves.toEqual({ success: false, error: 'no' });
    await expect(third).resolves.toEqual({ success: false, error: 'no' });
    await flush();
    expect(calls).toHaveLength(2);
  });

  it('keeps progress on when an earlier joiner asked for it, and takes the latest signal', async () => {
    const { calls, run } = fakeRuns();
    const queue = new HermesApplyQueue(run);
    void queue.request('a', options());
    const signal = new AbortController().signal;
    void queue.request('b', options({ showProgress: true, signal }));
    void queue.request('c', options());
    calls[0].finish({ success: true });
    await flush();
    expect(calls[1].options.showProgress).toBe(true);
    expect(calls[1].options.signal).toBeUndefined();
  });

  it('gives every joiner of the queued run its restart and stage listeners', async () => {
    const { calls, run } = fakeRuns();
    const queue = new HermesApplyQueue(run);
    void queue.request('a', options());
    const restarts: string[] = [];
    void queue.request('b', options({ onRestart: [() => restarts.push('b')] }));
    void queue.request('c', options({ onRestart: [() => restarts.push('c')] }));
    calls[0].finish({ success: true });
    await flush();
    for (const listener of calls[1].options.onRestart) listener();
    expect(restarts).toEqual(['b', 'c']);
  });

  it('turns a thrown run into a failed result and moves on', async () => {
    const { calls, run } = fakeRuns();
    const queue = new HermesApplyQueue(run);
    const first = queue.request('a', options());
    calls[0].fail(new Error('compose went away'));
    await expect(first).resolves.toEqual({ success: false, error: 'compose went away' });
    await flush();
    void queue.request('b', options());
    expect(calls.map((c) => c.connection)).toEqual(['a', 'b']);
  });

  it('settles after the running and queued runs, adding its listener to the running run', async () => {
    const { calls, run } = fakeRuns();
    const queue = new HermesApplyQueue(run);
    void queue.request('a', options());
    void queue.request('b', options());
    let restarted = false;
    let settled = false;
    void queue.settle(() => {
      restarted = true;
    }, false).then(() => {
      settled = true;
    });
    for (const listener of calls[0].options.onRestart) listener();
    expect(restarted).toBe(true);

    calls[0].finish({ success: true });
    await flush();
    expect(settled).toBe(false);
    calls[1].finish({ success: true });
    await flush();
    expect(settled).toBe(true);
  });

  it('fires the listener at once while Hermes is restarting, and does nothing when idle', async () => {
    const { calls, run } = fakeRuns();
    const queue = new HermesApplyQueue(run);
    let fired = 0;
    await queue.settle(() => fired++, true);
    expect(fired).toBe(0);

    void queue.request('a', options());
    const settling = queue.settle(() => fired++, true);
    expect(fired).toBe(1);
    expect(calls[0].options.onRestart).toHaveLength(0);
    calls[0].finish({ success: true });
    await settling;
  });
});
