import { ipcMain } from 'electron';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

import { registerCrashReportsHandlers } from '../../crashReports/ipc';
import { createCrashReportsSetting, type CrashReportsSetting } from '../../crashReports/setting';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function registered(channel: string): Handler {
  const call = vi.mocked(ipcMain.handle).mock.calls.findLast(([name]) => name === channel);
  if (!call) throw new Error(`nothing registered for ${channel}`);
  return call[1] as Handler;
}

let setting: CrashReportsSetting;
let relaunch: Mock<() => void>;
let changed: Mock<() => void>;
let refusal: string | null;
let active: boolean;

function register(env: Record<string, string> = {}): void {
  let stored: unknown;
  setting = createCrashReportsSetting({
    env,
    store: { get: () => stored, set: (_k, v) => (stored = v) },
  });
  registerCrashReportsHandlers({
    setting,
    available: true,
    active: () => active,
    restartRefusal: () => refusal,
    relaunch,
    changed,
  });
}

beforeEach(() => {
  vi.mocked(ipcMain.handle).mockClear();
  relaunch = vi.fn<() => void>();
  changed = vi.fn<() => void>();
  refusal = null;
  active = false;
  register();
});

describe('crash reports IPC', () => {
  it('reports the view', async () => {
    expect(await registered('crash-reports:get')({})).toEqual({
      available: true,
      on: false,
      fromEnv: false,
      active: false,
      restartNeeded: false,
    });
  });

  it('reports a switch set from the environment', async () => {
    register({ BOUNDARY_CRASH_REPORTS: '1' });
    active = true;
    expect(await registered('crash-reports:get')({})).toMatchObject({ on: true, fromEnv: true, active: true });
  });

  it('refuses a value that is not a boolean', async () => {
    expect(await registered('crash-reports:set')({}, 'yes')).toMatchObject({ success: false });
    expect(setting.current()).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it('stores the switch, tells the windows and asks for a restart', async () => {
    expect(await registered('crash-reports:set')({}, true)).toEqual({ success: true });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await registered('crash-reports:get')({})).toMatchObject({ on: true, restartNeeded: true });
  });

  it('refuses a restart with the reason', async () => {
    refusal = 'End the call first, then restart.';
    expect(await registered('crash-reports:restart')({})).toEqual({
      success: false,
      error: 'End the call first, then restart.',
    });
    expect(relaunch).not.toHaveBeenCalled();
  });

  it('relaunches when allowed', async () => {
    expect(await registered('crash-reports:restart')({})).toEqual({ success: true });
    expect(relaunch).toHaveBeenCalledTimes(1);
  });
});
