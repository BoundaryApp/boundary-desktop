import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLifecycleSnapshot } from '../../../../shared/assistantStackLifecycle';

const h = vi.hoisted(() => ({ broadcast: vi.fn(), debugLog: vi.fn() }));
vi.mock('../../windows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../windows')>()),
  broadcast: h.broadcast,
}));
vi.mock('../../../persistDebugLog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../persistDebugLog')>()),
  persistDebugLog: h.debugLog,
}));

import { registerAssistantStackHandlers } from '../ipcHandlers';
import { lifecycleTestHooks, onAssistantStackLifecycle, setLifecycle } from '../stackLifecycle';

const CHANNEL = 'assistant-stack:lifecycle';

describe('the renderer’s lifecycle broadcast', () => {
  const order: string[] = [];

  beforeEach(() => {
    lifecycleTestHooks.resetAll();
    order.length = 0;
    h.debugLog.mockReset();
    h.broadcast.mockReset();
    h.broadcast.mockImplementation((channel: string) => order.push(channel));
  });
  afterEach(() => lifecycleTestHooks.resetAll());

  it('goes out once, before the run hosts hear, when the handlers register twice', () => {
    registerAssistantStackHandlers();
    onAssistantStackLifecycle(() => order.push('run host'));
    registerAssistantStackHandlers();
    setLifecycle(createLifecycleSnapshot('starting'));
    expect(order).toEqual([CHANNEL, 'run host']);
  });

  it('is logged when it throws, and the run hosts still hear', () => {
    registerAssistantStackHandlers();
    onAssistantStackLifecycle(() => order.push('run host'));
    h.broadcast.mockImplementation(() => {
      throw new Error('window gone');
    });
    expect(() => setLifecycle(createLifecycleSnapshot('starting'))).not.toThrow();
    expect(order).toEqual(['run host']);
    expect(h.debugLog).toHaveBeenCalledWith('assistant-stack', 'lifecycle listener threw', { error: 'window gone' });
  });
});
