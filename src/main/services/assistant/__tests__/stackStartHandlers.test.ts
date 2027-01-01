import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  start: vi.fn(async () => ({ success: true })),
}));
vi.mock('../../../ipc', async (importOriginal) => {
  const register = (channel: string, handler: (...args: unknown[]) => unknown) => h.handlers.set(channel, handler);
  return { ...(await importOriginal<typeof import('../../../ipc')>()), handle: register, handleResult: register };
});
vi.mock('../AssistantStackService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../AssistantStackService')>()),
  ensureAssistantStackRunningAndResume: h.start,
}));

import { registerAssistantStackHandlers } from '../ipcHandlers';

describe('Start, and the starting screen’s idle kick', () => {
  it('start the stack in the way that sends what was waiting', async () => {
    registerAssistantStackHandlers();
    await h.handlers.get('assistant-stack:ensure-running')!({});
    expect(h.start).toHaveBeenCalledOnce();
  });
});
