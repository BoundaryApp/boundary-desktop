import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ persistDebugLog: vi.fn() }));

vi.mock('../persistDebugLog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../persistDebugLog')>()),
  persistDebugLog: h.persistDebugLog,
}));

import { stopEach } from '../experiments';

describe('stopEach', () => {
  it('logs a rejected stop and still runs the others', async () => {
    const good = vi.fn(async () => {});
    const list = [
      { id: 'broken', experiment: { stop: async () => Promise.reject(new Error('stop blew up')) } },
      { id: 'fine', experiment: { stop: good } },
      { id: 'no-stop', experiment: {} },
    ];

    await expect(stopEach(list)).resolves.toBeUndefined();

    expect(good).toHaveBeenCalledOnce();
    expect(h.persistDebugLog).toHaveBeenCalledOnce();
    expect(h.persistDebugLog).toHaveBeenCalledWith(
      'startup',
      'experiment stop failed',
      expect.objectContaining({ experiment: 'broken', message: 'stop blew up' })
    );
  });
});
