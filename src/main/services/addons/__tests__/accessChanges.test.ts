import { describe, expect, it, vi } from 'vitest';
import { instanceAccessChanged, onInstanceAccessChanged } from '../accessChanges';

describe('instance access changes', () => {
  it('reaches every listener until it unsubscribes, and a failing one doesn’t stop the rest or throw', async () => {
    const failing = vi.fn(async () => {
      throw new Error('stack gone');
    });
    const seen = vi.fn(async (_addon: string, _slug: string) => undefined);
    const offFailing = onInstanceAccessChanged(failing);
    const off = onInstanceAccessChanged(seen);
    await expect(instanceAccessChanged('actual', 'home')).resolves.toBeUndefined();
    expect(seen).toHaveBeenCalledWith('actual', 'home');
    off();
    offFailing();
    await instanceAccessChanged('actual', 'home');
    expect(seen).toHaveBeenCalledTimes(1);
    expect(failing).toHaveBeenCalledTimes(1);
  });
});
