import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (...args: any[]) => any;

const h = vi.hoisted(() => {
  const order: string[] = [];
  const step = (name: string) => vi.fn(async () => void order.push(name));
  return {
    order,
    appHandlers: {} as Record<string, Handler>,
    processHandlers: {} as Record<string, Handler>,
    appReady: true,
    callLive: false,
    warnings: [] as string[],
    mainWindow: undefined as undefined | { show: ReturnType<typeof vi.fn> },
    // Spies live here, not in the mock factories: loadQuit resets modules, which re-runs them.
    app: { quit: vi.fn(), exit: vi.fn() },
    persistDebugLog: vi.fn(),
    closeDesktopAgentWindowsForGood: vi.fn(),
    quitAndInstallUpdate: vi.fn(),
    confirmQuit: vi.fn(async () => true),
    steps: {
      heldTurns: step('heldTurns'),
      hostBridge: step('hostBridge'),
      calendarHelper: step('calendarHelper'),
      experiments: step('experiments'),
      addonRuns: vi.fn(() => void order.push('addonRuns')),
      stackInstallRuns: vi.fn(() => void order.push('stackInstallRuns')),
      engineCreateRuns: vi.fn(() => void order.push('engineCreateRuns')),
      signupRuns: vi.fn(() => void order.push('signupRuns')),
      projectCreateRuns: vi.fn(() => void order.push('projectCreateRuns')),
      stackLink: step('stackLink'),
      usedServices: step('usedServices'),
      circles: step('circles'),
      inferenceRouter: step('inferenceRouter'),
      assistantStack: step('assistantStack'),
      bundledMachine: step('bundledMachine'),
      dockerDestroy: vi.fn(() => void order.push('dockerDestroy')),
    },
  };
});

vi.mock('electron', () => ({
  app: {
    on: vi.fn((event: string, fn: Handler) => {
      h.appHandlers[event] = fn;
    }),
    quit: h.app.quit,
    exit: h.app.exit,
    isReady: () => h.appReady,
  },
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
  dialog: { showMessageBox: vi.fn() },
}));
vi.mock('../persistDebugLog', () => ({
  persistDebugLog: h.persistDebugLog,
  serializeError: (error: unknown) => ({ message: String(error) }),
}));
vi.mock('../callQuit', () => ({
  isCallLive: () => h.callLive,
  quitDialogOn: vi.fn(() => vi.fn()),
  confirmQuit: h.confirmQuit,
}));
vi.mock('../services/windows', () => ({ getMainWindow: () => h.mainWindow }));
vi.mock('../services/desktopAgent/desktopAgentWindows', () => ({ closeDesktopAgentWindowsForGood: h.closeDesktopAgentWindowsForGood }));
vi.mock('../services/updates/ipcHandlers', () => ({ quitAndInstallUpdate: h.quitAndInstallUpdate }));
vi.mock('../services/assistant/AssistantStackService', () => ({
  announceAssistantStackStopping: vi.fn(),
  stopAssistantStack: h.steps.assistantStack,
  stopStackLink: h.steps.stackLink,
}));
vi.mock('../services/assistant/hermes/workloadScheduler', () => ({ withdrawHeldTurnsForQuit: h.steps.heldTurns }));
vi.mock('../services/hostBridge/hostBridgeService', () => ({ stopHostBridge: h.steps.hostBridge }));
vi.mock('../services/assistant/calendar/macCalendarHelper', () => ({ stopMacCalendarHelper: h.steps.calendarHelper }));
vi.mock('../experiments', () => ({ stopExperiments: h.steps.experiments, experimentQuitWarnings: () => h.warnings }));
vi.mock('../../../packages/circles/src/main/usedServicesRuntime', () => ({
  getUsedServices: () => ({ closeAll: h.steps.usedServices }),
}));
vi.mock('../../../packages/circles/src/main/circlesService', () => ({ stopCircles: h.steps.circles }));
// Production code imports Circles through its entry; expose the mocks above through it.
vi.mock('@boundary/circles/main', async () => ({ ...(await import('../../../packages/circles/src/main/usedServicesRuntime')), ...(await import('../../../packages/circles/src/main/circlesService')) }));
vi.mock('../services/inference/inferenceRouterService', () => ({ stopInferenceRouter: h.steps.inferenceRouter }));
vi.mock('../services/containerRuntime', () => ({ stopBundledMachineIfStarted: h.steps.bundledMachine }));
vi.mock('../services/dockerService', () => ({ dockerService: { destroy: h.steps.dockerDestroy } }));


const realPlatform = process.platform;
let exitSpy: ReturnType<typeof vi.spyOn>;

/** A fresh quit module (its flags start unset), with process listeners captured, not installed. */
async function loadQuit(platform: NodeJS.Platform = 'darwin') {
  vi.resetModules();
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  const quit = await import('../quit');
  // In the order index.ts registers them; index.test.ts holds it to that.
  const { registerRunHost } = await import('../services/runs/runHosts');
  for (const host of ['addonRuns', 'stackInstallRuns', 'engineCreateRuns', 'signupRuns', 'projectCreateRuns'] as const) {
    registerRunHost({ progress: () => null, suspendForQuit: h.steps[host] });
  }
  const onSpy = vi.spyOn(process, 'on').mockImplementation(((event: string, fn: Handler) => {
    h.processHandlers[event] = fn;
    return process;
  }) as typeof process.on);
  quit.registerShutdownHooks();
  onSpy.mockRestore();
  return quit;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  h.order.length = 0;
  h.appHandlers = {};
  h.processHandlers = {};
  h.appReady = true;
  h.callLive = false;
  h.warnings = [];
  h.mainWindow = { show: vi.fn() };
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): void => undefined) as never);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  vi.useRealTimers();
});

describe('runQuitTeardown', () => {
  it('saves the display first and stops everything in order, once', async () => {
    const quit = await loadQuit();
    const saveDisplay = vi.fn(() => void h.order.push('saveDisplay'));
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay });
    const stepMs = await quit.runQuitTeardown();
    await quit.runQuitTeardown();
    expect(h.order).toEqual([
      'saveDisplay',
      'heldTurns',
      'hostBridge',
      'calendarHelper',
      'experiments',
      'addonRuns',
      'stackInstallRuns',
      'engineCreateRuns',
      'signupRuns',
      'projectCreateRuns',
      'stackLink',
      'usedServices',
      'circles',
      'inferenceRouter',
      'assistantStack',
      'bundledMachine',
      'dockerDestroy',
    ]);
    expect(Object.keys(stepMs)).toHaveLength(13);
  });

  it.each(['a quit', 'an uncaught exception'])('says the teardown has begun before held turns are withdrawn, on %s', async (path) => {
    const quit = await loadQuit();
    const { isTearingDown } = await import('../quitState');
    expect(isTearingDown()).toBe(false);
    let atWithdrawal = false;
    h.steps.heldTurns.mockImplementationOnce(async () => {
      atWithdrawal = isTearingDown();
    });
    if (path === 'a quit') await quit.runQuitTeardown();
    else {
      h.processHandlers.uncaughtException(new Error('boom'));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(atWithdrawal).toBe(true);
  });

  it('suspends add-on runs before the stack stops', async () => {
    const quit = await loadQuit();
    await quit.runQuitTeardown();
    const at = (step: string) => h.order.indexOf(step);
    expect(at('addonRuns')).toBe(at('stackLink') - 5);
    expect(at('addonRuns')).toBeLessThan(at('assistantStack'));
  });

  it('suspends the SSH install host right after the add-on host, before the stack stops', async () => {
    const quit = await loadQuit();
    await quit.runQuitTeardown();
    const at = (step: string) => h.order.indexOf(step);
    expect(at('stackInstallRuns')).toBe(at('addonRuns') + 1);
    expect(at('stackInstallRuns')).toBeLessThan(at('stackLink'));
    expect(at('stackInstallRuns')).toBeLessThan(at('assistantStack'));
  });

  it('suspends engine creation before the bundled machine stops', async () => {
    const quit = await loadQuit();
    await quit.runQuitTeardown();
    const at = (step: string) => h.order.indexOf(step);
    expect(at('engineCreateRuns')).toBe(at('stackInstallRuns') + 1);
    expect(at('engineCreateRuns')).toBeLessThan(at('bundledMachine'));
  });

  it('suspends the sign-up host right after engine creation, before the stack stops', async () => {
    const quit = await loadQuit();
    await quit.runQuitTeardown();
    const at = (step: string) => h.order.indexOf(step);
    expect(at('signupRuns')).toBe(at('engineCreateRuns') + 1);
    expect(at('signupRuns')).toBeLessThan(at('stackLink'));
    expect(at('signupRuns')).toBeLessThan(at('assistantStack'));
  });

  it('suspends the folder create host right after the sign-up host, before the stack stops', async () => {
    const quit = await loadQuit();
    await quit.runQuitTeardown();
    const at = (step: string) => h.order.indexOf(step);
    expect(at('projectCreateRuns')).toBe(at('signupRuns') + 1);
    expect(at('projectCreateRuns')).toBeLessThan(at('stackLink'));
    expect(at('projectCreateRuns')).toBeLessThan(at('assistantStack'));
  });

  it('a run host that fails to suspend is logged and does not stop the others', async () => {
    const quit = await loadQuit();
    h.steps.addonRuns.mockImplementationOnce(() => {
      throw new Error('add-on host broke');
    });
    await quit.runQuitTeardown();
    expect(h.persistDebugLog).toHaveBeenCalledWith('startup', 'quit step failed', { step: 'runHosts', message: 'Error: add-on host broke' });
    for (const step of ['stackInstallRuns', 'engineCreateRuns', 'signupRuns', 'projectCreateRuns', 'assistantStack'] as const) {
      expect(h.steps[step]).toHaveBeenCalledTimes(1);
    }
  });

  it('logs a failed step and still runs the rest', async () => {
    const quit = await loadQuit();
    h.steps.experiments.mockRejectedValueOnce(new Error('experiment did not stop'));
    await quit.runQuitTeardown();
    expect(h.persistDebugLog).toHaveBeenCalledWith(
      'startup',
      'quit step failed',
      expect.objectContaining({ step: 'experiments' })
    );
    expect(h.steps.assistantStack).toHaveBeenCalledTimes(1);
    expect(h.steps.bundledMachine).toHaveBeenCalledTimes(1);
    expect(h.steps.dockerDestroy).toHaveBeenCalled();
  });
});

describe('process error handlers (G15-11)', () => {
  it('logs an unhandled rejection and keeps running', async () => {
    await loadQuit();
    h.processHandlers.unhandledRejection(new Error('stray promise'));
    await vi.runAllTimersAsync();
    expect(h.persistDebugLog).toHaveBeenCalledWith('startup', 'unhandledRejection', expect.anything());
    expect(exitSpy).not.toHaveBeenCalled();
    expect(h.steps.assistantStack).not.toHaveBeenCalled();
  });

  it('runs the quit teardown on an uncaught exception, then exits', async () => {
    await loadQuit();
    h.processHandlers.uncaughtException(new Error('boom'));
    await vi.advanceTimersByTimeAsync(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(h.steps.hostBridge).toHaveBeenCalledTimes(1);
    // A quit asked for meanwhile must still wait for the stack to stop.
    expect((await import('../quitState')).isQuitting()).toBe(false);
    expect(h.steps.assistantStack).toHaveBeenCalledTimes(1);
    expect(h.steps.dockerDestroy).toHaveBeenCalled();
  });

  it('exits at the deadline when teardown hangs', async () => {
    await loadQuit();
    h.steps.assistantStack.mockImplementationOnce(() => new Promise(() => undefined));
    h.processHandlers.uncaughtException(new Error('boom'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(exitSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(h.steps.dockerDestroy).toHaveBeenCalled();
  });

  it('logs a docker client that fails to close at the deadline, then exits', async () => {
    await loadQuit();
    h.steps.assistantStack.mockImplementationOnce(() => new Promise(() => undefined));
    h.steps.dockerDestroy.mockImplementationOnce(() => {
      throw new Error('socket gone');
    });
    h.processHandlers.uncaughtException(new Error('boom'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.persistDebugLog).toHaveBeenCalledWith('startup', 'docker client close failed', {
      after: 'uncaughtException',
      message: 'Error: socket gone',
    });
    expect(h.persistDebugLog.mock.invocationCallOrder.at(-1)).toBeLessThan(exitSpy.mock.invocationCallOrder[0]);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('logs a docker client that fails to close on a signal before ready, then exits', async () => {
    await loadQuit();
    h.appReady = false;
    h.steps.dockerDestroy.mockImplementationOnce(() => {
      throw new Error('socket gone');
    });
    h.processHandlers.SIGTERM();
    expect(h.persistDebugLog).toHaveBeenCalledWith('startup', 'docker client close failed', {
      after: 'SIGTERM',
      message: 'Error: socket gone',
    });
    expect(exitSpy).toHaveBeenCalledWith(143);
  });

  it('stops writing to the console once the fatal exit has started', async () => {
    await loadQuit();
    h.processHandlers.uncaughtException(new Error('boom'));
    expect(console.error).toHaveBeenCalledTimes(1);
    // Writing to a closed stdout throws EPIPE back into this handler; logging it again loops.
    for (let i = 0; i < 50; i += 1) h.processHandlers.uncaughtException(new Error('write EPIPE'));
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(h.persistDebugLog.mock.calls.filter(([, kind]) => kind === 'uncaughtException').length).toBeLessThanOrEqual(11);
  });

  it('quits the app on SIGTERM once ready, and exits on a second signal', async () => {
    await loadQuit();
    h.processHandlers.SIGTERM();
    expect(h.app.quit).toHaveBeenCalledOnce();
    h.processHandlers.SIGTERM();
    expect(exitSpy).toHaveBeenCalledWith(143);
  });

  it('installs no signal handlers on Windows', async () => {
    await loadQuit('win32');
    expect(h.processHandlers.SIGINT).toBeUndefined();
  });
});

describe('before-quit', () => {
  it('holds the quit, shows the quit screen, stops the stack, then exits', async () => {
    const quit = await loadQuit();
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    const event = { preventDefault: vi.fn() };
    h.appHandlers['before-quit'](event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect((await import('../quitState')).isQuitting()).toBe(true);
    expect(h.closeDesktopAgentWindowsForGood).toHaveBeenCalled();
    expect(h.mainWindow!.show).toHaveBeenCalled();
    expect(h.steps.assistantStack).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(h.steps.assistantStack).toHaveBeenCalledOnce();
    expect(h.app.exit).toHaveBeenCalledWith(0);
    // The second pass, from app.exit, goes through.
    const second = { preventDefault: vi.fn() };
    h.appHandlers['before-quit'](second);
    expect(second.preventDefault).not.toHaveBeenCalled();
  });

  it('asks first during a call, and stays open on No', async () => {
    const quit = await loadQuit();
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    h.callLive = true;
    h.confirmQuit.mockResolvedValueOnce(false);
    h.appHandlers['before-quit']({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.confirmQuit).toHaveBeenCalled();
    expect((await import('../quitState')).isQuitting()).toBe(false);
    expect(h.steps.assistantStack).not.toHaveBeenCalled();
  });
});

describe('before-quit with experiment warnings', () => {
  it('gives the host files the warnings and the quitting flag', async () => {
    const quit = await loadQuit();
    const state = await import('../quitState');
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: () => undefined });
    h.warnings = ['A run is going.'];
    expect(state.quitWarnings()).toEqual(['A run is going.']);
    expect(state.isQuitting()).toBe(false);
    quit.stopStackThen(() => undefined);
    expect(state.isQuitting()).toBe(true);
  });

  it('asks before quitting while an experiment warns', async () => {
    const quit = await loadQuit();
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    h.warnings = ['A run is going.'];
    h.confirmQuit.mockResolvedValueOnce(false);
    const e = { preventDefault: vi.fn() };
    h.appHandlers['before-quit'](e);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.confirmQuit).toHaveBeenCalledWith(expect.any(Function), ['A run is going.']);
    expect((await import('../quitState')).isQuitting()).toBe(false);
  });

  it('quits at once with no call and no warning', async () => {
    const quit = await loadQuit();
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    h.appHandlers['before-quit']({ preventDefault: vi.fn() });
    expect(h.confirmQuit).not.toHaveBeenCalled();
    expect((await import('../quitState')).isQuitting()).toBe(true);
  });

  it('shows the call and the run warning together', async () => {
    const quit = await loadQuit();
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    h.callLive = true;
    h.warnings = ['A run is going.'];
    h.appHandlers['before-quit']({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.confirmQuit).toHaveBeenCalledWith(expect.any(Function), ['A run is going.']);
    expect((await import('../quitState')).isQuitting()).toBe(true);
  });
});

describe('window-all-closed', () => {
  it('keeps the app running on macOS outside development', async () => {
    const quit = await loadQuit('darwin');
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    h.appHandlers['window-all-closed']();
    expect(h.app.quit).not.toHaveBeenCalled();
  });

  it('quits elsewhere, and in development', async () => {
    let quit = await loadQuit('win32');
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    h.appHandlers['window-all-closed']();
    quit = await loadQuit('darwin');
    quit.registerQuitHandlers({ isDevelopment: true, saveDisplay: vi.fn() });
    h.appHandlers['window-all-closed']();
    expect(h.app.quit).toHaveBeenCalledTimes(2);
  });
});

describe('installing an update', () => {
  it('stops the stack, then hands over to Squirrel', async () => {
    const quit = await loadQuit();
    quit.registerQuitHandlers({ isDevelopment: false, saveDisplay: vi.fn() });
    quit.stopStackThen(quit.installUpdate);
    expect(h.quitAndInstallUpdate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(h.steps.assistantStack).toHaveBeenCalledOnce();
    expect(h.quitAndInstallUpdate).toHaveBeenCalledOnce();
    expect(quit.isInstallingUpdate()).toBe(true);
    // quitAndInstall quits by itself once the windows have closed.
    h.appHandlers['window-all-closed']();
    expect(h.app.quit).not.toHaveBeenCalled();
  });

  it('exits if Squirrel never takes over', async () => {
    const quit = await loadQuit();
    quit.installUpdate();
    expect(h.app.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.app.exit).toHaveBeenCalledWith(0);
  });
});

describe('ignoreStdioWriteErrors', () => {
  it('keeps a broken stdout or stderr from raising an uncaught exception', async () => {
    const { EventEmitter } = await import('node:events');
    const quit = await loadQuit();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    quit.ignoreStdioWriteErrors([stdout, stderr]);
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => stdout.emit('error', epipe)).not.toThrow();
    expect(() => stderr.emit('error', epipe)).not.toThrow();
    expect(() => stdout.emit('error', epipe)).not.toThrow();
    expect(h.persistDebugLog).toHaveBeenCalledTimes(1);
    expect(h.persistDebugLog).toHaveBeenCalledWith('startup', 'stdio write failed; ignoring further errors', expect.objectContaining({ code: 'EPIPE' }));
  });
});
