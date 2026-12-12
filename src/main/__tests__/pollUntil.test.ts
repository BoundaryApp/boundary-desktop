import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from '../pollUntil';

describe('pollUntil', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('returns true on the first passing check without sleeping', async () => {
    const check = vi.fn(async () => true);
    const onMiss = vi.fn();
    await expect(pollUntil({ check, timeoutMs: 10_000, intervalMs: 2_000, onMiss })).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
    expect(onMiss).not.toHaveBeenCalled();
  });

  it('checks every interval and reports each miss with the elapsed time', async () => {
    let calls = 0;
    const check = vi.fn(async () => ++calls === 3);
    const onMiss = vi.fn();
    const done = pollUntil({ check, timeoutMs: 10_000, intervalMs: 2_000, onMiss });
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(done).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(3);
    expect(onMiss.mock.calls).toEqual([[0], [2_000]]);
  });

  it('never sleeps past the deadline and checks once more there', async () => {
    const times: number[] = [];
    const start = Date.now();
    const check = vi.fn(async () => {
      times.push(Date.now() - start);
      return false;
    });
    const done = pollUntil({ check, timeoutMs: 5_000, intervalMs: 2_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(done).resolves.toBe(false);
    expect(times).toEqual([0, 2_000, 4_000, 5_000]);
  });

  it('does not run onMiss after the last miss', async () => {
    const onMiss = vi.fn();
    const done = pollUntil({ check: async () => false, timeoutMs: 1_000, intervalMs: 2_000, onMiss });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toBe(false);
    expect(onMiss).toHaveBeenCalledTimes(1);
  });

  it('counts a check that throws as a miss', async () => {
    let calls = 0;
    const check = vi.fn(async () => {
      if (++calls === 1) throw new Error('refused');
      return true;
    });
    const done = pollUntil({ check, timeoutMs: 10_000, intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toBe(true);
  });

  it('checks once with no time left', async () => {
    const check = vi.fn(async () => false);
    await expect(pollUntil({ check, timeoutMs: 0, intervalMs: 1_000 })).resolves.toBe(false);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
