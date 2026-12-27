import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunProgress } from '../runProgress';
import { registerRunHost, type RunHost } from '../runHosts';
import { captureIpcHandlers } from '../../__tests__/captureIpcHandlers';

const h = vi.hoisted(() => ({ broadcast: vi.fn() }));
vi.mock('../../windows', () => ({ broadcast: h.broadcast }));

const { handler } = captureIpcHandlers();
const call = (channel: string, ...args: unknown[]) => handler(channel)({}, ...args) as Promise<unknown>;

const listeners: Array<() => void> = [];
const ids = (listed: string[]) => ({
  list: () => listed.map((runId) => ({ runId, createdAt: 1 })),
  view: (id: string) => (listed.includes(id) ? { runId: id } : null),
  subscribe: (listener: () => void) => {
    listeners.push(listener);
    return (): void => undefined;
  },
});

function host(listed: string[]): RunHost {
  return {
    suspendForQuit: vi.fn(),
    progress: () => ids(listed) as unknown as RunProgress,
    stopRun: vi.fn(),
    retryRun: vi.fn(async () => undefined),
    giveUpRun: vi.fn(async () => undefined),
  };
}

const first = host(['r1']);
const second = host(['r2']);

beforeAll(async () => {
  const { registerRunHandlers } = await import('../ipcHandlers');
  registerRunHost(first);
  registerRunHost(second);
  registerRunHandlers();
});
beforeEach(() => vi.clearAllMocks());

describe('runs:* handlers', () => {
  it('lists every host’s views', async () => {
    expect(await call('runs:list')).toEqual([
      { runId: 'r1', createdAt: 1 },
      { runId: 'r2', createdAt: 1 },
    ]);
  });

  it('broadcasts the merged list when a host changes', () => {
    listeners[0]!();
    expect(h.broadcast).toHaveBeenCalledWith('runs:changed', [
      { runId: 'r1', createdAt: 1 },
      { runId: 'r2', createdAt: 1 },
    ]);
  });

  it('routes Stop, Try again and Give up to the host that lists the run', async () => {
    expect(await call('runs:stop', 'r2')).toEqual({ success: true });
    expect(await call('runs:retry', 'r1')).toEqual({ success: true });
    expect(await call('runs:give-up', 'r2')).toEqual({ success: true });
    expect(second.stopRun).toHaveBeenCalledWith('r2');
    expect(first.retryRun).toHaveBeenCalledWith('r1');
    expect(second.giveUpRun).toHaveBeenCalledWith('r2');
    expect(first.stopRun).not.toHaveBeenCalled();
  });

  it('rejects an unknown run id', async () => {
    expect(await call('runs:stop', 'nope')).toEqual({ success: false, error: 'That run isn’t listed.' });
    expect(await call('runs:retry', 'nope')).toEqual({ success: false, error: 'That run isn’t listed.' });
    expect(await call('runs:give-up', 'nope')).toEqual({ success: false, error: 'That run isn’t listed.' });
    expect(first.stopRun).not.toHaveBeenCalled();
    expect(second.stopRun).not.toHaveBeenCalled();
  });

  it('refuses a missing run id', async () => {
    expect(await call('runs:stop', 7)).toEqual({ success: false, error: 'A run id is required.' });
  });
});
