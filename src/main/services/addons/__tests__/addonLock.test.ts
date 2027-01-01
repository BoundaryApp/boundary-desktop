import { afterEach, expect, it, vi } from 'vitest';
import { onExclusiveWorkEnded, resetAddonLockForTests, runExclusive } from '../addonLock';

afterEach(resetAddonLockForTests);

it('tells listeners once work ends, with the lock free again, whether or not it worked', async () => {
  const next = vi.fn(async () => undefined);
  const ended = vi.fn();
  const stop = onExclusiveWorkEnded(ended);
  await runExclusive(async () => expect(ended).not.toHaveBeenCalled());
  expect(ended).toHaveBeenCalledTimes(1);
  await expect(runExclusive(() => Promise.reject(new Error('no')))).rejects.toThrow('no');
  expect(ended).toHaveBeenCalledTimes(2);
  stop();
  await runExclusive(next);
  expect(next).toHaveBeenCalled();
  expect(ended).toHaveBeenCalledTimes(2);
});

it('does not tell listeners about work it refused', async () => {
  const ended = vi.fn();
  onExclusiveWorkEnded(ended);
  await runExclusive(async () => {
    await expect(runExclusive(async (): Promise<void> => undefined)).rejects.toThrow(/already running/);
    expect(ended).not.toHaveBeenCalled();
  });
});
