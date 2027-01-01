import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countedReservations,
  heldEngineFloorMiB,
  holdEngineFloor,
  recordCountedReservations,
  resetEngineSizeRecordForTests,
} from '../../containerRuntime/engineSizeRecord';
import { createEngineGiveBack, type GiveBackDeps } from '../engineGiveBack';

vi.mock('../../../persistDebugLog', () => ({
  persistDebugLog: vi.fn(),
  serializeError: (error: unknown) => ({ message: String(error) }),
}));

const GB = 1024;

/** A 32 GB Mac whose engine takes the size its start is asked for. */
function setup(over: Partial<GiveBackDeps> = {}) {
  const mac = { engineMiB: 8 * GB as number | null, reserved: {} as Record<string, number>, sizes: true, quitting: false };
  const order: string[] = [];
  const deps: GiveBackDeps = {
    sizesEngine: () => mac.sizes,
    reservations: async () => mac.reserved,
    engineMiB: async () => mac.engineMiB,
    hostMiB: () => 32 * GB,
    agentWorkRunning: async () => false,
    stackAnswers: async () => false,
    exclusive: (work) => work(),
    quitting: () => mac.quitting,
    announce: (message) => void order.push(message),
    stopStack: async () => void order.push('stopStack'),
    stopMachine: async () => void order.push('stopMachine'),
    startStack: async () => {
      order.push(`startStack floor ${heldEngineFloorMiB()}`);
      mac.engineMiB = Math.max(5 * GB, heldEngineFloorMiB());
      return { success: true };
    },
    ...over,
  };
  const engine = createEngineGiveBack(deps);
  /** What is on now, as add-on work ending with it would leave it. */
  const nowOn = (reserved: Record<string, number>): Promise<void> => {
    mac.reserved = reserved;
    return engine.check();
  };
  return { mac, order, engine, nowOn, deps };
}

const LIGHTRAG = { lightrag: 3 * GB };

describe('the offer', () => {
  beforeEach(resetEngineSizeRecordForTests);

  it('appears when something the engine was sized for is turned off', async () => {
    recordCountedReservations(['lightrag']);
    const { engine, nowOn } = setup();
    const seen = vi.fn();
    engine.onChange(seen);
    await nowOn({});
    expect(engine.view()).toEqual({ kind: 'offer', mib: 3 * GB });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('stays away when nothing was turned off, however large the engine is', async () => {
    // A launch that found the machine still running at a large size.
    recordCountedReservations([]);
    const { engine, nowOn } = setup();
    await nowOn({});
    expect(engine.view()).toBeNull();
  });

  it('does not come back after Later until something else is turned off', async () => {
    recordCountedReservations(['lightrag', 'email']);
    const { engine, nowOn } = setup();
    await nowOn({ email: 320 });
    expect(engine.view()?.kind).toBe('offer');
    engine.later();
    expect(engine.view()).toBeNull();
    await nowOn({ email: 320 });
    expect(engine.view()).toBeNull();
    await nowOn({});
    expect(engine.view()).toEqual({ kind: 'offer', mib: 3 * GB });
  });

  it('adds up several changes, and shows at the one that reaches 2 GiB', async () => {
    recordCountedReservations(['n8n', 'email']);
    const { mac, engine, nowOn } = setup();
    mac.engineMiB = 7 * GB;
    await nowOn({ email: 384 });
    expect(engine.view()).toBeNull();
    await nowOn({});
    expect(engine.view()).toEqual({ kind: 'offer', mib: 2 * GB });
  });

  it('goes when the memory is needed again', async () => {
    recordCountedReservations(['lightrag']);
    const { engine, nowOn } = setup();
    await nowOn({});
    await nowOn(LIGHTRAG);
    expect(engine.view()).toBeNull();
  });

  it('counts an add-on turned on after the engine started', async () => {
    recordCountedReservations([]);
    const { engine, nowOn } = setup();
    await nowOn(LIGHTRAG);
    await nowOn({});
    expect(engine.view()?.kind).toBe('offer');
  });

  it('never appears where Boundary does not size the engine', async () => {
    const { mac, engine, nowOn } = setup();
    // No engine was sized in this process (Docker Desktop, Linux, a remote stack).
    await nowOn({});
    expect(engine.view()).toBeNull();
    // The stack moved to another computer after one was.
    recordCountedReservations(['lightrag']);
    mac.sizes = false;
    await nowOn({});
    expect(engine.view()).toBeNull();
  });

  it('finds the change at the next look when a size could not be read', async () => {
    recordCountedReservations(['lightrag']);
    const { mac, engine, nowOn } = setup();
    mac.engineMiB = null;
    await nowOn({});
    expect(engine.view()).toBeNull();
    expect(countedReservations()).toEqual(['lightrag']);
    mac.engineMiB = 8 * GB;
    await engine.check();
    expect(engine.view()?.kind).toBe('offer');
  });

  it('is not made from reservations that could not be read', async () => {
    recordCountedReservations(['lightrag']);
    const { engine } = setup({ reservations: () => Promise.reject(new Error('unreadable')) });
    await engine.check();
    expect(engine.view()).toBeNull();
  });
});

describe('giving back', () => {
  beforeEach(() => {
    resetEngineSizeRecordForTests();
    recordCountedReservations(['lightrag']);
  });

  const offered = async (over: Partial<GiveBackDeps> = {}) => {
    const made = setup(over);
    await made.nowOn({});
    return made;
  };

  it('restarts the engine smaller and closes the card', async () => {
    const { engine, order, mac } = await offered();
    await engine.giveBack({ stopWork: false });
    expect(order).toEqual(['Giving memory back to your computer…', 'stopStack', 'stopMachine', 'startStack floor 0']);
    expect(mac.engineMiB).toBe(5 * GB);
    expect(engine.view()).toBeNull();
  });

  it('refuses while agent work runs, unless asked to stop it', async () => {
    const { engine, order } = await offered({ agentWorkRunning: async () => true });
    await expect(engine.giveBack({ stopWork: false })).rejects.toThrow(/Agent work is running/);
    expect(order).toEqual([]);
    expect(engine.view()?.kind).toBe('offer');
    await engine.giveBack({ stopWork: true });
    expect(order).toContain('stopStack');
  });

  it('stops nothing while add-on work holds the lock, or with no offer', async () => {
    const locked = await offered({ exclusive: () => Promise.reject(new Error('An add-on install is already running.')) });
    await expect(locked.engine.giveBack({ stopWork: true })).rejects.toThrow(/already running/);
    expect(locked.order).toEqual([]);
    const none = setup();
    await expect(none.engine.giveBack({ stopWork: true })).rejects.toThrow(/no memory to give back/);
    expect(none.order).toEqual([]);
  });

  it('starts what was running when the stop fails', async () => {
    const { engine, order } = await offered({ stopStack: () => Promise.reject(new Error('compose timed out')) });
    await engine.giveBack({ stopWork: false });
    expect(order).toEqual(['Giving memory back to your computer…', 'startStack floor 0']);
    expect(engine.view()).toEqual({ kind: 'problem', message: 'Couldn’t give the memory back. compose timed out' });
  });

  it('goes back to the old size, through a machine stop, when the smaller start fails', async () => {
    let starts = 0;
    const { engine, order } = await offered({
      startStack: async () => {
        order.push(`startStack floor ${heldEngineFloorMiB()}`);
        starts += 1;
        return starts === 1 ? { success: false, error: 'out of memory' } : { success: true };
      },
    });
    await engine.giveBack({ stopWork: false });
    expect(order.slice(3)).toEqual([
      'startStack floor 0',
      'Starting the container engine at its old size…',
      'stopStack',
      'stopMachine',
      `startStack floor ${8 * GB}`,
    ]);
    expect(engine.view()).toMatchObject({ kind: 'problem', message: expect.stringContaining('old size of 8 GB') });
    // Held for the session, so a Retry doesn't shrink it again.
    expect(heldEngineFloorMiB()).toBe(8 * GB);
  });

  it('does not touch the stack on the way back when the engine never came up', async () => {
    let starts = 0;
    const { engine, order, mac } = await offered({
      startStack: async () => {
        starts += 1;
        if (starts === 1) mac.sizes = false;
        return starts === 1 ? { success: false } : { success: true };
      },
    });
    await engine.giveBack({ stopWork: false });
    expect(order.filter((step) => step === 'stopStack')).toHaveLength(1);
    expect(order.filter((step) => step === 'stopMachine')).toHaveLength(2);
  });

  it('says so when neither size starts', async () => {
    const { engine } = await offered({ startStack: async () => ({ success: false, error: 'no engine' }) });
    await engine.giveBack({ stopWork: false });
    expect(engine.view()).toEqual({
      kind: 'problem',
      message: 'Couldn’t give the memory back. The assistant didn’t start again. no engine',
    });
  });

  it('keeps the smaller size when the stack answers and only a later step failed', async () => {
    const startStack = vi.fn(async () => ({ success: false, error: 'model settings' }));
    const { engine } = await offered({ startStack, stackAnswers: async () => true });
    await engine.giveBack({ stopWork: false });
    expect(startStack).toHaveBeenCalledTimes(1);
    expect(heldEngineFloorMiB()).toBe(0);
  });

  it('says the engine shrinks later when the restart left it large', async () => {
    const { engine } = await offered({ startStack: async () => ({ success: true }) });
    await engine.giveBack({ stopWork: false });
    expect(engine.view()).toMatchObject({ kind: 'problem', message: expect.stringContaining('shrinks the next time') });
  });

  it('starts nothing once the app is quitting', async () => {
    const made = await offered();
    made.mac.quitting = true;
    await made.engine.giveBack({ stopWork: false });
    expect(made.order.some((step) => step.startsWith('startStack'))).toBe(false);
  });

  it('lets a new try shrink an engine held at its old size', async () => {
    const { engine } = await offered();
    holdEngineFloor(8 * GB);
    await engine.giveBack({ stopWork: false });
    expect(engine.view()).toBeNull();
    expect(heldEngineFloorMiB()).toBe(0);
  });
});
