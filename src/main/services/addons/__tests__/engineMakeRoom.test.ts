import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MakeRoomCancelled,
  makeRoomFor,
  pendingEngineFloorMiB,
  pendingReservationsMiB,
  releasePendingReservation,
  type MakeRoomDeps,
} from '../engineMakeRoom';

function fakeDeps(over: Partial<MakeRoomDeps> = {}) {
  const order: string[] = [];
  const deps: MakeRoomDeps = {
    engineResizable: vi.fn(async () => true),
    agentWorkRunning: async () => false,
    quitting: () => false,
    engineUp: () => true,
    announce: vi.fn((message: string) => void order.push(`announce:${message}`)),
    stopStack: vi.fn(async () => void order.push('stopStack')),
    stopMachine: vi.fn(async () => void order.push('stopMachine')),
    startStack: vi.fn(async () => {
      // The start reads the reservation to size the machine.
      order.push(`startStack:${JSON.stringify(pendingReservationsMiB())}`);
      return { success: true };
    }),
    ...over,
  };
  return { deps, order };
}

describe('makeRoomFor', () => {
  afterEach(() => releasePendingReservation('twenty'));

  it('stops the stack and machine, then starts them with the reservation counted', async () => {
    const { deps, order } = fakeDeps();
    await makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps);
    expect(order).toEqual([
      'announce:Making room for Twenty CRM…',
      'stopStack',
      'stopMachine',
      'startStack:{"twenty":2208}',
    ]);
    // Kept until the install ends, so a restart during the install keeps the size.
    expect(pendingReservationsMiB()).toEqual({ twenty: 2208 });
    expect(pendingEngineFloorMiB()).toBe(8192);
  });

  it('refuses an engine Boundary can\'t resize, without stopping anything', async () => {
    const { deps, order } = fakeDeps({ engineResizable: async () => false });
    await expect(makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps)).rejects.toThrow(/can't resize this engine/);
    expect(order).toEqual([]);
    expect(pendingReservationsMiB()).toEqual({});
  });

  it('can be cancelled before anything stops', async () => {
    const { deps, order } = fakeDeps();
    const run = new AbortController();
    run.abort();
    await expect(makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps, run.signal)).rejects.toBeInstanceOf(MakeRoomCancelled);
    expect(order).toEqual([]);
  });

  it('refuses while a chat reply runs, without stopping anything', async () => {
    const { deps, order } = fakeDeps({ agentWorkRunning: async () => true });
    await expect(makeRoomFor('lightrag', 'LightRAG', 3072, 8192, deps)).rejects.toThrow(
      'Agent work is running, and making room for LightRAG would stop it. Try again when it finishes.'
    );
    expect(order).toEqual([]);
    expect(pendingReservationsMiB()).toEqual({});
  });

  it.each(['stopStack', 'stopMachine'] as const)('starts nothing once the app quits during %s, and never settles', async (step) => {
    let quitting = false;
    const { deps, order } = fakeDeps({ quitting: () => quitting, [step]: async (): Promise<void> => void (quitting = true) });
    const settled = vi.fn();
    void makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps).then(settled, settled);
    await new Promise((resolve) => setImmediate(resolve));
    expect(quitting).toBe(true);
    expect(order.some((o) => o.startsWith('startStack'))).toBe(false);
    expect(settled).not.toHaveBeenCalled();
  });

  it('doesn’t start again at the old size when quitting failed the start', async () => {
    let quitting = false;
    const startStack = vi.fn(async () => {
      quitting = true;
      return { success: false, error: 'stopped' };
    });
    const { deps } = fakeDeps({ quitting: () => quitting, startStack });
    const settled = vi.fn();
    void makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps).then(settled, settled);
    await new Promise((resolve) => setImmediate(resolve));
    expect(startStack).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
  });

  /** The start at the new size fails with `machine set failed`; the next one works. */
  function firstStartFails(over: Partial<MakeRoomDeps> = {}) {
    const made = fakeDeps(over);
    vi.mocked(made.deps.startStack).mockImplementationOnce(async () => {
      made.order.push(`startStack:${JSON.stringify(pendingReservationsMiB())}`);
      return { success: false, error: 'machine set failed' };
    });
    return made;
  }

  it('stops the machine before it starts again at the old size, since a running one is never shrunk', async () => {
    const { deps, order } = firstStartFails();
    await expect(makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps)).rejects.toThrow(
      /back at its old size\. machine set failed/
    );
    expect(order.slice(3)).toEqual([
      'startStack:{"twenty":2208}',
      'announce:Starting the container engine at its old size…',
      'stopStack',
      'stopMachine',
      'startStack:{}',
    ]);
    expect(pendingReservationsMiB()).toEqual({});
    expect(pendingEngineFloorMiB()).toBe(0);
  });

  it('leaves the stack alone on the way back when the engine never came up', async () => {
    const { deps, order } = firstStartFails({ engineUp: () => false });
    await expect(makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps)).rejects.toThrow(/back at its old size/);
    expect(order.slice(4)).toEqual(['announce:Starting the container engine at its old size…', 'stopMachine', 'startStack:{}']);
  });

  it('goes back even when the stack does not stop', async () => {
    const { deps, order } = firstStartFails();
    vi.mocked(deps.stopStack).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('compose timed out'));
    await expect(makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps)).rejects.toThrow(/back at its old size/);
    expect(order.slice(-2)).toEqual(['stopMachine', 'startStack:{}']);
  });

  it('does not claim the old size when the machine would not stop', async () => {
    const { deps, order } = firstStartFails();
    vi.mocked(deps.stopMachine).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('machine did not stop'));
    const failure = makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps);
    await expect(failure).rejects.toThrow(/Twenty CRM wasn't installed\. The engine goes back to its old size the next time .* opens\. machine set failed/);
    expect(order.at(-1)).toBe('startStack:{}');
  });

  it('starts the stack again when stopping fails', async () => {
    const { deps, order } = fakeDeps({
      stopMachine: async () => {
        throw new Error('machine did not stop');
      },
    });
    await expect(makeRoomFor('twenty', 'Twenty CRM', 2208, 8192, deps)).rejects.toThrow(/machine did not stop/);
    expect(order.at(-1)).toBe('startStack:{}');
  });
});
