import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrashReportsView } from '../../shared/crashReports';
import { reportRenderError, resetCrashReportsForTests, startRendererCrashReports } from '../crashReports';

const view = (active: boolean): CrashReportsView => ({
  available: true,
  on: active,
  fromEnv: false,
  active,
  restartNeeded: false,
});

beforeEach(() => resetCrashReportsForTests());

describe('startRendererCrashReports', () => {
  it('starts the renderer SDK when main is reporting', async () => {
    const init = vi.fn();
    const load = vi.fn(async () => ({ init, captureException: vi.fn() }));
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

describe('reportRenderError', () => {
  const hint = { mechanism: { type: 'react.error_boundary', handled: false } };

  function sdk() {
    const captureException = vi.fn();
    return { captureException, load: async () => ({ init: vi.fn(), captureException }) };
  }

  it('sends the error once the SDK has started', async () => {
    const { captureException, load } = sdk();
    await startRendererCrashReports({ get: async () => view(true) }, load);
    const error = new Error('x');
    reportRenderError(error);
    expect(captureException.mock.calls).toEqual([[error, hint]]);
  });

  it('holds an error caught while the SDK loads, then sends it', async () => {
    const { captureException, load } = sdk();
    const started = startRendererCrashReports({ get: async () => view(true) }, load);
    const error = new Error('x');
    reportRenderError(error);
    expect(captureException).not.toHaveBeenCalled();
    await started;
    expect(captureException.mock.calls).toEqual([[error, hint]]);
  });

  it('drops held and later errors when reports are off', async () => {
    const { captureException, load } = sdk();
    const started = startRendererCrashReports({ get: async () => view(false) }, load);
    reportRenderError(new Error('held'));
    await started;
    reportRenderError(new Error('later'));
    // A later start must not find the dropped errors.
    await startRendererCrashReports({ get: async () => view(true) }, load);
    expect(captureException).not.toHaveBeenCalled();
  });
});
