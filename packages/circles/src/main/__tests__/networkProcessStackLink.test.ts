// @own-worker: loads the network entry, which starts once per process.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { networkProcessHarness } from './networkProcessHarness';

const { send, load, restore } = networkProcessHarness();

describe('circles network process, stack-link mode', () => {
  const exit = vi.fn();

  beforeAll(async () => {
    await load();
    (process as unknown as { exit: unknown }).exit = exit;
  });

  afterAll(restore);

  it('exits on its own after stack-link-stop', async () => {
    send({ type: 'stack-link-stop' });
    for (let i = 0; i < 20 && !exit.mock.calls.length; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(exit).toHaveBeenCalledWith(0);
  });
});
