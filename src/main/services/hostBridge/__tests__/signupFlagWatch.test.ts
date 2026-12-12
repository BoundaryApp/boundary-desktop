import { describe, expect, it, vi } from 'vitest';
import { watchSignupFlag, type SignupFlagWatchDeps } from '../signupFlagWatch';

function setup(overrides: { clients?: number; reload?: () => Promise<void> } = {}) {
  const flag = { on: false };
  const held: { listener: (() => void) | null } = { listener: null };
  const order: string[] = [];
  const deps = {
    isOn: vi.fn((): boolean => flag.on),
    onFlagChange: vi.fn((fn: () => void): (() => void) => {
      held.listener = fn;
      return () => undefined;
    }),
    syncListing: vi.fn((): void => void order.push('sync')),
    hermesClients: vi.fn((): number => overrides.clients ?? 1),
    reload: vi.fn(async (): Promise<void> => {
      order.push('reload');
      await overrides.reload?.();
    }),
    log: vi.fn(),
  };
  const wired: SignupFlagWatchDeps = deps;
  watchSignupFlag(wired);
  const fire = async (change = true): Promise<void> => {
    if (change) flag.on = !flag.on;
    held.listener?.();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { deps, fire, order };
}

describe('watchSignupFlag', () => {
  it('posts the new listing, then reloads once when Hermes is connected', async () => {
    const { deps, fire, order } = setup();
    await fire();
    expect(order).toEqual(['sync', 'reload']);
    expect(deps.reload).toHaveBeenCalledTimes(1);
  });

  it('posts the listing but does not reload with no Hermes clients', async () => {
    const { deps, fire } = setup({ clients: 0 });
    await fire();
    expect(deps.syncListing).toHaveBeenCalledTimes(1);
    expect(deps.reload).not.toHaveBeenCalled();
  });

  it('ignores a change to another flag', async () => {
    const { deps, fire } = setup();
    await fire(false);
    expect(deps.syncListing).not.toHaveBeenCalled();
    expect(deps.reload).not.toHaveBeenCalled();
    await fire();
    expect(deps.syncListing).toHaveBeenCalledTimes(1);
    expect(deps.reload).toHaveBeenCalledTimes(1);
  });

  it('logs a reload failure and does not throw', async () => {
    const { deps, fire } = setup({
      reload: async () => {
        throw new Error('gateway down');
      },
    });
    await expect(fire()).resolves.toBeUndefined();
    expect(deps.log).toHaveBeenCalledWith('sign-up tool reload failed', { error: 'Error' });
  });
});
