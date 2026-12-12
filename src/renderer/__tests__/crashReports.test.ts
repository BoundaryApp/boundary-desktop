import { describe, expect, it, vi } from 'vitest';
import type { CrashReportsView } from '../../shared/crashReports';
import { startRendererCrashReports } from '../crashReports';

const view = (active: boolean): CrashReportsView => ({
  available: true,
  on: active,
  fromEnv: false,
  active,
  restartNeeded: false,
});

describe('startRendererCrashReports', () => {
  it('starts the renderer SDK when main is reporting', async () => {
    const init = vi.fn();
    const load = vi.fn(async () => ({ init }));
    await startRendererCrashReports({ get: async () => view(true) }, load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledWith({});
  });

  it('does not load the SDK when main is not reporting', async () => {
    const load = vi.fn();
    await startRendererCrashReports({ get: async () => view(false) }, load);
    expect(load).not.toHaveBeenCalled();
  });

  it('does nothing without the bridge', async () => {
    const load = vi.fn();
    await startRendererCrashReports(undefined, load);
    expect(load).not.toHaveBeenCalled();
  });

  it('swallows a failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      startRendererCrashReports({ get: async () => view(true) }, () => Promise.reject(new Error('x'))),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
