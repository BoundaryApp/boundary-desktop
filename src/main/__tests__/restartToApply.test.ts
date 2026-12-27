import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ packaged: true, callLive: false, relaunch: vi.fn(), quit: vi.fn() }));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return h.packaged;
    },
    relaunch: h.relaunch,
    quit: h.quit,
  },
}));
vi.mock('../callQuit', () => ({ isCallLive: () => h.callLive }));

import { relaunchApp, restartRefusal } from '../restartToApply';

describe('restartRefusal', () => {
  beforeEach(() => {
    h.packaged = true;
    h.callLive = false;
  });

  it('refuses a development build first, even during a call', () => {
    h.packaged = false;
    h.callLive = true;
    expect(restartRefusal()).toBe('Development build: quit and run bun run dev again.');
  });

  it('refuses a packaged build during a call', () => {
    h.callLive = true;
    expect(restartRefusal()).toBe('End the call first, then restart.');
  });

  it('allows a packaged build with no call', () => {
    expect(restartRefusal()).toBeNull();
  });
});

describe('relaunchApp', () => {
  it('arms the relaunch before quitting', () => {
    h.relaunch.mockClear();
    h.quit.mockClear();
    relaunchApp();
    expect(h.relaunch).toHaveBeenCalledOnce();
    expect(h.quit).toHaveBeenCalledOnce();
    expect(h.relaunch.mock.invocationCallOrder[0]).toBeLessThan(h.quit.mock.invocationCallOrder[0]);
  });
});
