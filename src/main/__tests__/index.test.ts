import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import Store from 'electron-store';
import type { FakeBrowserWindow } from './fakeWindow';

/**
 * The boot sequence: src/main/index.ts loaded against a fake Electron and mocked services, then
 * driven through the handlers it registers. Each module's own behaviour is tested beside it
 * (quit.test.ts, mainWindow.test.ts, appMenu.test.ts); this file keeps how they are wired up,
 * and the quit and reopen paths that cross them.
 */

type Handler = (...args: any[]) => any;

// Loaded once, so every fresh copy of main (loadMain resets modules) makes the same fake windows.
const fake = await vi.hoisted(() => import('./fakeWindow'));
const Win = fake.FakeBrowserWindow;

const h = vi.hoisted(() => {
  /** The folder create host: `open` must run before the window and the stack start. */
  const projectCreateRuns = {
    open: vi.fn(),
    suspendForQuit: vi.fn(),
    progress: (): null => null,
    stopRun: vi.fn(),
    retryRun: vi.fn(),
    giveUpRun: vi.fn(),
  };
  const planRuns = { open: vi.fn(), suspendForQuit: vi.fn(), progress: (): null => null, report: vi.fn(() => ({ ok: true })) };
  const setStepReporter = vi.fn();
  const state = {
    appHandlers: {} as Record<string, Handler>,
    processHandlers: {} as Record<string, Handler>,
    ipcHandlers: {} as Record<string, Handler>,
    menuTemplate: [] as any[],
    appReady: false,
    squirrel: false,
    /** Another build of the app that is running, as `lsappinfo` would name it. */
    sibling: null as string | null,
    /** False in a second copy of this build. */
    gotLock: true,
    /** Startup steps whose order matters, as they ran. */
    startupOrder: [] as string[],
  };

  const electron = {
    app: {
      on: vi.fn((event: string, fn: Handler) => {
        state.appHandlers[event] = fn;
      }),
      quit: vi.fn(),
      exit: vi.fn(),
      focus: vi.fn(),
      isReady: () => state.appReady,
      // Never settles: the panel shortcut waits on it, and these tests set none.
      whenReady: () => new Promise<void>(() => undefined),
      setName: vi.fn(),
      setAppUserModelId: vi.fn(),
      setAsDefaultProtocolClient: vi.fn(),
      getPath: (name: string) => `/tmp/boundary-index-test/${name}`,
      getAppPath: () => '/tmp/boundary-index-test/app',
      getVersion: () => '0.0.0',
      getLocale: () => 'en',
      isPackaged: false,
      requestSingleInstanceLock: () => state.gotLock,
      dock: { show: vi.fn(async () => undefined) },
    },
    ipcMain: {
      handle: vi.fn((channel: string, fn: Handler) => {
        state.ipcHandlers[channel] = fn;
      }),
    },
    Menu: Object.assign(function Menu() {}, {
      buildFromTemplate: vi.fn((template: any[]) => {
        state.menuTemplate = template;
        return Object.assign([...template], { popup: vi.fn() });
      }),
      setApplicationMenu: vi.fn(),
    }),
    MenuItem: function MenuItem() {},
    globalShortcut: { register: vi.fn((_accelerator: string) => true), unregister: vi.fn((_accelerator: string) => undefined) },
    nativeTheme: { on: vi.fn(), shouldUseDarkColors: false, themeSource: 'system' },
    powerMonitor: { on: vi.fn() },
    shell: { openExternal: vi.fn(async () => undefined) },
    dialog: { showMessageBox: vi.fn() },
  };

  const services = {
    persistDebugLog: vi.fn(),
    dockerDestroy: vi.fn(),
    stopHostBridge: vi.fn(async () => undefined),
    stopAssistantStack: vi.fn(async () => undefined),
    stopExperiments: vi.fn(async () => undefined),
    stopBundledMachineIfStarted: vi.fn(async () => false),
    closeDesktopAgentWindows: vi.fn(),
    ensureAssistantStackOnLaunch: vi.fn(async (): Promise<void> => undefined),
    startUsedServices: vi.fn(async (): Promise<void> => undefined),
  };

  /** The mocked steps a normal launch runs once each, by name. */
  const bootSteps: Record<string, Mock> = {};
  const bootStep = (name: string, run: Handler = () => undefined) => (bootSteps[name] = vi.fn(run));

  return { state, electron, services, bootSteps, bootStep, projectCreateRuns, planRuns, setStepReporter, addonSuspend: vi.fn(), onStackLifecycle: vi.fn() };
});

vi.mock('electron', () => ({
  ...h.electron,
  BrowserWindow: fake.FakeBrowserWindow,
  screen: {
    getPrimaryDisplay: () => fake.fakeDisplay,
    getAllDisplays: () => [fake.fakeDisplay],
    getDisplayNearestPoint: () => fake.fakeDisplay,
  },
}));

vi.mock('electron-squirrel-startup', () => ({
  get default() {
    return h.state.squirrel;
  },
}));
vi.mock('../perf/lagProbe', () => ({ startLagProbe: vi.fn() }));
vi.mock('../persistDebugLog', () => ({
  persistDebugLog: h.services.persistDebugLog,
  serializeError: (error: unknown) => ({ message: String(error) }),
  getDebugLogPath: () => '/tmp/boundary-index-test/boundary-debug.log',
  fileStatForLog: () => ({}),
}));
vi.mock('../services/dockerService', () => ({ dockerService: { destroy: h.services.dockerDestroy } }));
vi.mock('../services/containerRuntime', () => ({
  stopBundledMachineIfStarted: h.services.stopBundledMachineIfStarted,
}));
vi.mock('../services/onboarding/ipcHandlers', () => ({ registerOnboardingHandlers: h.bootStep('registerOnboardingHandlers') }));
vi.mock('../services/updates/ipcHandlers', () => ({
  updateMenuItem: vi.fn(() => ({ label: 'Check for Updates…', click: vi.fn() })),
  quitAndInstallUpdate: vi.fn(),
  registerUpdateHandlers: h.bootStep('registerUpdateHandlers'),
  startUpdates: vi.fn(async () => undefined),
  closeUpdatedCard: vi.fn(),
}));
vi.mock('../services/whatsNew/ipcHandlers', () => ({ registerWhatsNewHandlers: h.bootStep('registerWhatsNewHandlers') }));
vi.mock('../services/capability/ipcHandlers', () => ({ registerCapabilityHandlers: h.bootStep('registerCapabilityHandlers') }));
vi.mock('../services/setup/ipcHandlers', () => ({ registerSetupHandlers: h.bootStep('registerSetupHandlers') }));
vi.mock('../services/assistant/ipcHandlers', () => ({ registerAssistantStackHandlers: h.bootStep('registerAssistantStackHandlers') }));
// Records every subscription, from module load on; the sign-up host here is the real one.
vi.mock('../services/assistant/stackLifecycle', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/assistant/stackLifecycle')>();
  return { ...real, onAssistantStackLifecycle: h.onStackLifecycle.mockImplementation(real.onAssistantStackLifecycle) };
});
vi.mock('../services/resources/ipcHandlers', () => ({ registerResourceHandlers: h.bootStep('registerResourceHandlers') }));
// Mock factories outlive vi.resetModules, so every fresh copy of main shares this one registry; loadMain empties it.
vi.mock('../services/runs/runHosts', (importOriginal) => importOriginal());
vi.mock('../services/addons/engineGiveBackRuntime', () => ({ registerGiveBackHandlers: h.bootStep('registerGiveBackHandlers') }));
// Registers a stand-in add-on host, as the real one does.
vi.mock('../services/addons/ipcHandlers', async () => {
  const { registerRunHost } = await import('../services/runs/runHosts');
  return { registerAddonHandlers: h.bootStep('registerAddonHandlers', () => registerRunHost({ progress: () => null, suspendForQuit: h.addonSuspend })) };
});
vi.mock('../services/assistant/hermes/hermesChatIpc', () => ({ registerHermesChatHandlers: h.bootStep('registerHermesChatHandlers') }));
vi.mock('../services/assistant/hermes/hermesKanbanIpc', () => ({ registerKanbanHandlers: h.bootStep('registerKanbanHandlers') }));
vi.mock('../services/assistant/hermes/hermesAgentsIpc', () => ({ registerAgentHandlers: h.bootStep('registerAgentHandlers') }));
vi.mock('../services/assistant/hermes/hermesChannelsIpc', () => ({ registerChannelHandlers: h.bootStep('registerChannelHandlers') }));
vi.mock('../services/assistant/hermes/hermesProjects', () => ({
  getProjectCreateRuns: () => h.projectCreateRuns,
}));
vi.mock('../services/assistant/hermes/planRunsApp', () => ({
  STEP_PLANS_FLAG: 'BOUNDARY_STEP_PLANS',
  getPlanRuns: () => h.planRuns,
}));
vi.mock('../services/hostBridge/hostToolDeps', () => ({ setStepReporter: h.setStepReporter }));
vi.mock('../services/assistant/hermes/hermesProjectsIpc', () => ({ registerProjectHandlers: h.bootStep('registerProjectHandlers') }));
vi.mock('../services/assistant/coding/codingIpc', () => ({ registerCodingFolderHandlers: h.bootStep('registerCodingFolderHandlers') }));
vi.mock('../services/providerSignup/signupIpc', () => ({ registerSignupHandlers: h.bootStep('registerSignupHandlers') }));
vi.mock('../services/assistant/hermes/hermesBoard', () => ({ installBoardWebviewGuards: vi.fn() }));
vi.mock('../services/assistant/hermes/hermesVaultIpc', () => ({ registerHermesVaultHandlers: h.bootStep('registerHermesVaultHandlers') }));
vi.mock('../services/assistant/calendar/calendarIpc', () => ({ registerCalendarHandlers: h.bootStep('registerCalendarHandlers') }));
vi.mock('../services/assistant/calendar/calendarService', () => ({ startCalendarHealthChecks: h.bootStep('startCalendarHealthChecks') }));
vi.mock('../services/hostBridge/ipcHandlers', () => ({ registerHostBridgeHandlers: h.bootStep('registerHostBridgeHandlers') }));
vi.mock('../services/hostBridge/hostBridgeService', () => ({
  ensureHostBridgeStarted: vi.fn(async () => undefined),
  stopHostBridge: h.services.stopHostBridge,
}));
vi.mock('../services/hostBridge/credentialClientFiles', () => ({
  currentCredentialClientTokens: vi.fn(async () => []),
  refreshCredentialClientFiles: vi.fn(async () => undefined),
}));
vi.mock('../services/assistant/AssistantStackService', () => ({
  announceAssistantStackStopping: vi.fn(),
  ensureAssistantStackOnLaunch: h.services.ensureAssistantStackOnLaunch,
  stopAssistantStack: h.services.stopAssistantStack,
  stopStackLink: vi.fn(async () => undefined),
  reconnectStackHostNow: vi.fn(),
}));
vi.mock('../services/onboarding/LocalLlmWatcher', () => ({ startLocalLlmWatcher: h.bootStep('startLocalLlmWatcher') }));
vi.mock('../experiments', () => ({
  registerExperiments: h.bootStep('registerExperiments'),
  startExperimentsBeforeWindow: vi.fn(async () => undefined),
  stopExperiments: h.services.stopExperiments,
  experimentQuitWarnings: vi.fn(() => []),
}));
vi.mock('../siblingBuild', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../siblingBuild')>()),
  findRunningSibling: () => h.state.sibling,
}));
vi.mock('../services/desktopAgent/desktopAgentWindows', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/desktopAgent/desktopAgentWindows')>();
  return {
    ...real,
    closeDesktopAgentWindows: vi.fn(() => {
      h.services.closeDesktopAgentWindows();
      real.closeDesktopAgentWindows();
    }),
    // Quit and update close them for good; refusing them after is desktopAgentWindows' own test.
    closeDesktopAgentWindowsForGood: vi.fn(() => {
      h.services.closeDesktopAgentWindows();
      real.closeDesktopAgentWindows();
    }),
  };
});
vi.mock('../migrations', () => ({ runStartupMigrations: h.bootStep('runStartupMigrations', () => h.state.startupOrder.push('migrations')) }));
// Mock factories outlive vi.resetModules, so every fresh copy of main shares this one Circles module.
vi.mock('@boundary/circles/main', async (importOriginal) => {
  const real = await importOriginal<typeof import('@boundary/circles/main')>();
  return {
    ...real,
    configureCircles: vi.fn((host: Parameters<typeof real.configureCircles>[0]) => {
      h.state.startupOrder.push('circles host');
      real.configureCircles(host);
    }),
    startUsedServices: h.services.startUsedServices,
  };
});

const realPlatform = process.platform;
let exitSpy: ReturnType<typeof vi.spyOn>;

/** Import a fresh copy of main on `platform`, with process listeners captured instead of installed. */
async function loadMain(platform: NodeJS.Platform = 'darwin'): Promise<void> {
  vi.resetModules();
  (await import('../services/runs/runHosts')).resetRunHostsForTests();
  h.state.appHandlers = {};
  h.state.processHandlers = {};
  h.state.ipcHandlers = {};
  h.state.menuTemplate = [];
  h.state.appReady = false;
  Win.reset();
  global.mainWindow = undefined;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  const onSpy = vi.spyOn(process, 'on').mockImplementation(((event: string, fn: Handler) => {
    h.state.processHandlers[event] = fn;
    return process;
  }) as typeof process.on);
  try {
    await import('../index');
  } finally {
    onSpy.mockRestore();
  }
}

/**
 * Run app `ready` and return the window it created. The listener doesn't return its promise,
 * so this waits for the log line written once the window is up.
 */
async function ready(): Promise<FakeBrowserWindow> {
  h.state.appReady = true;
  const windowUp = new Promise<void>((resolve) => {
    h.services.persistDebugLog.mockImplementation((_area: string, message: string) => {
      if (message === 'createWindow returned') resolve();
    });
  });
  h.state.appHandlers.ready();
  await windowUp;
  h.services.persistDebugLog.mockImplementation(() => undefined);
  return Win.made.at(-1)!;
}

/** `ready` under fake timers, which hold the promise it waits on until they advance. */
async function readyWithFakeTimers(): Promise<FakeBrowserWindow> {
  const windowUp = ready();
  await vi.advanceTimersByTimeAsync(0);
  return windowUp;
}

function menuItem(label: string): any {
  for (const top of h.state.menuTemplate) {
    const found = (top.submenu ?? []).find((item: any) => item.label === label);
    if (found) return found;
  }
  throw new Error(`no menu item ${label}`);
}

function closeEvent(win: FakeBrowserWindow) {
  const event = { preventDefault: vi.fn() };
  win.emit('close', event);
  return event;
}

const config = () => new Store<Record<string, unknown>>({ name: 'boundary-config' });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// The first import of main loads its whole module graph: about a second alone, and past the 5s
// test timeout during a busy full run. Each test's fresh copy after that takes milliseconds, so
// the cold load happens here, under the hook's own timeout.
beforeAll(async () => {
  const exit = vi.spyOn(process, 'exit').mockImplementation(((): void => undefined) as never);
  try {
    await loadMain();
  } finally {
    exit.mockRestore();
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  }
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  h.state.squirrel = false;
  h.state.sibling = null;
  h.state.gotLock = true;
  h.electron.app.isPackaged = false;
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): void => undefined) as never);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  exitSpy.mockRestore();
  vi.useRealTimers();
  config().delete('desktopAgentButton');
});

describe('boot', () => {
  it('registers the IPC handlers and the app lifecycle', async () => {
    await loadMain();
    expect(h.state.ipcHandlers['urls:open-url']).toBeTypeOf('function');
    expect(h.state.ipcHandlers['desktop-agent:set']).toBeTypeOf('function');
    expect(Object.keys(h.state.appHandlers)).toEqual(
      expect.arrayContaining(['ready', 'activate', 'before-quit', 'window-all-closed', 'quit'])
    );
    expect(h.state.processHandlers.uncaughtException).toBeTypeOf('function');
  });

  // The migrations read Circles' store, which throws until Circles has the app's host.
  it("gives Circles the app's host before the startup migrations run", async () => {
    h.state.startupOrder = [];
    await loadMain();
    expect(h.state.startupOrder).toEqual(['circles host', 'migrations']);
  });

  it('opens the folder create host while registering handlers, before the window', async () => {
    await loadMain();
    expect(h.projectCreateRuns.open).toHaveBeenCalledOnce();
    expect(global.mainWindow).toBeUndefined();
  });

  it('opens the plan run host and gives it finish_step’s reports, before the window', async () => {
    await loadMain();
    expect(h.planRuns.open).toHaveBeenCalledOnce();
    expect(global.mainWindow).toBeUndefined();
    const report = { runId: 'k3j9x2ab', stepId: 's1', summary: '', outcome: 'done' };
    expect(h.setStepReporter.mock.lastCall![0](report)).toEqual({ ok: true });
    expect(h.planRuns.report).toHaveBeenCalledWith(report);
  });

  it('registers the run hosts in the order quit suspends them, the add-on host first', async () => {
    await loadMain();
    const { suspendRunHosts } = await import('../services/runs/runHosts');
    const suspended: string[] = [];
    h.services.persistDebugLog.mockImplementation((area: string, message: string) => {
      if (message === 'runs suspended for quit') suspended.push(area);
    });
    h.addonSuspend.mockImplementationOnce(() => suspended.push('addons'));
    h.projectCreateRuns.suspendForQuit.mockImplementationOnce(() => suspended.push('projects'));
    h.planRuns.suspendForQuit.mockImplementationOnce(() => suspended.push('step-plans'));
    suspendRunHosts((error) => {
      throw error;
    });
    h.services.persistDebugLog.mockImplementation(() => undefined);
    // 'runtime' is both the engine's creation and its update.
    expect(suspended).toEqual(['addons', 'stack-location', 'runtime', 'runtime', 'provider-signup', 'projects', 'step-plans']);
  });

  it('listens for add-on work to end before the add-on runs open', async () => {
    await loadMain();
    const { registerGiveBackHandlers } = await import('../services/addons/engineGiveBackRuntime');
    const { registerAddonHandlers } = await import('../services/addons/ipcHandlers');
    const [listening] = vi.mocked(registerGiveBackHandlers).mock.invocationCallOrder;
    expect(listening).toBeLessThan(vi.mocked(registerAddonHandlers).mock.invocationCallOrder[0]!);
  });

  // Lifecycle listeners are called in the order they subscribe, and each run host subscribes as it opens.
  it('registers the renderer’s stack lifecycle broadcast before any run host subscribes', async () => {
    await loadMain();
    const { registerAssistantStackHandlers } = await import('../services/assistant/ipcHandlers');
    const { registerAddonHandlers } = await import('../services/addons/ipcHandlers');
    const [renderer] = vi.mocked(registerAssistantStackHandlers).mock.invocationCallOrder;
    const hosts = [vi.mocked(registerAddonHandlers), h.projectCreateRuns.open, h.onStackLifecycle];
    for (const host of hosts) {
      expect(host).toHaveBeenCalled();
      expect(Math.min(...host.mock.invocationCallOrder)).toBeGreaterThan(renderer);
    }
  });

  it('sets the menu, then opens the window, on ready', async () => {
    await loadMain();
    const win = await ready();
    expect(h.electron.Menu.setApplicationMenu).toHaveBeenCalledOnce();
    expect(global.mainWindow).toBe(win);
  });

  it('logs a throw before the window step instead of leaving the rejection unhandled', async () => {
    await loadMain();
    h.electron.Menu.buildFromTemplate.mockImplementationOnce(() => {
      throw new Error('menu');
    });
    h.state.appReady = true;
    h.state.appHandlers.ready();
    await flush();
    expect(h.services.persistDebugLog).toHaveBeenCalledWith('startup', 'ready handler threw', expect.anything());
    expect(Win.made).toHaveLength(0);
  });
});

describe('a process that will not run', () => {
  /** Load main as a packaged build beside a running Boundary Beta. */
  async function loadRefused(): Promise<void> {
    h.electron.app.isPackaged = true;
    h.state.sibling = 'Boundary Beta';
    await loadMain();
  }

  function expectNothingStarted(): void {
    const ran = Object.keys(h.bootSteps).filter((name) => h.bootSteps[name].mock.calls.length > 0);
    expect(ran).toEqual([]);
    expect(h.electron.ipcMain.handle).not.toHaveBeenCalled();
    expect(h.projectCreateRuns.open).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  }

  it('is not a normal launch, which runs every boot step once', async () => {
    await loadMain();
    expect(Object.keys(h.bootSteps).length).toBeGreaterThan(20);
    const notOnce = Object.keys(h.bootSteps).filter((name) => h.bootSteps[name].mock.calls.length !== 1);
    expect(notOnce).toEqual([]);
  });

  it('registers and starts nothing beside a running sibling build', async () => {
    vi.useFakeTimers();
    await loadRefused();
    expectNothingStarted();
  });

  it('names the sibling build once ready, and exits when the dialog closes', async () => {
    await loadRefused();
    let dismiss!: () => void;
    h.electron.dialog.showMessageBox.mockImplementationOnce(() => new Promise<void>((resolve) => (dismiss = resolve)));
    h.state.appHandlers.ready();
    await flush();
    expect(h.electron.dialog.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Boundary Beta is already running' })
    );
    expect(h.electron.app.exit).not.toHaveBeenCalled();
    dismiss();
    await flush();
    expect(h.electron.app.exit).toHaveBeenCalledWith(0);
    expect(Win.made).toHaveLength(0);
  });

  // A before-quit listener would stop the stack the running build uses. With none, Electron quits.
  it('leaves quit, activate and window events to Electron while the dialog is open', async () => {
    await loadRefused();
    expect(Object.keys(h.state.appHandlers).sort()).toEqual(['child-process-gone', 'ready', 'render-process-gone']);
  });

  it('exits a second copy of this build without quitting, and registers nothing', async () => {
    vi.useFakeTimers();
    h.state.gotLock = false;
    await loadMain();
    expect(h.electron.app.exit).toHaveBeenCalledWith(0);
    expect(h.electron.app.quit).not.toHaveBeenCalled();
    expect(h.state.appHandlers).not.toHaveProperty('ready');
    expect(h.state.appHandlers).not.toHaveProperty('before-quit');
    expectNothingStarted();
  });
});

// The used services' launch step reads the stack's add-on instances, which fails while the stack
// is still provisioning or composing. Seen in an update rehearsal as `shared service instances
// unread` before compose had started.
describe('used services at launch', () => {
  it('start once the stack launch settles, not while it runs', async () => {
    let finish!: () => void;
    h.services.ensureAssistantStackOnLaunch.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    await loadMain();
    await ready();
    await flush();
    expect(h.services.ensureAssistantStackOnLaunch).toHaveBeenCalledOnce();
    expect(h.services.startUsedServices).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(h.services.startUsedServices).toHaveBeenCalledOnce();
  });

  // Their entries are kept and their listeners open when the stack can't be read.
  it('still start when the stack launch fails', async () => {
    h.services.ensureAssistantStackOnLaunch.mockImplementationOnce(async () => {
      throw new Error('compose failed');
    });
    await loadMain();
    await ready();
    await flush();
    expect(h.services.persistDebugLog).toHaveBeenCalledWith('startup', 'assistant stack launch ensure failed', expect.anything());
    expect(h.services.startUsedServices).toHaveBeenCalledOnce();
  });
});

// Before, `app.quit()` did not stop the code below it, so an install or uninstall run went on
// to claim the lock, register handlers and could open a window. Stores also opened while main's
// modules imported, so squirrelGate.ts must stop the run before any other import.
describe('Squirrel install, update and uninstall runs', () => {
  it('loads nothing past the gate and exits if Update.exe never closes', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    h.state.appHandlers = {};
    Win.reset();
    h.state.squirrel = true;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const loading = import('../index');
    let settled = false;
    void loading.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);

    const { runStartupMigrations } = await import('../migrations');
    expect(settled).toBe(false);
    expect(h.services.persistDebugLog).not.toHaveBeenCalled();
    expect(runStartupMigrations).not.toHaveBeenCalled();
    expect(h.electron.app.on).not.toHaveBeenCalled();
    expect(h.electron.ipcMain.handle).not.toHaveBeenCalled();
    expect(h.electron.app.setAppUserModelId).not.toHaveBeenCalled();
    expect(Win.made).toHaveLength(0);

    // Before Squirrel's 10 s limit on uninstall, after which it kills the app.
    await vi.advanceTimersByTimeAsync(7_999);
    expect(h.electron.app.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.electron.app.exit).toHaveBeenCalledWith(0);
  });

  it('runs migrations and registers the app lifecycle on a normal launch', async () => {
    await loadMain('win32');
    const { runStartupMigrations } = await import('../migrations');
    expect(runStartupMigrations).toHaveBeenCalledTimes(1);
    expect(h.state.appHandlers.ready).toBeTypeOf('function');
  });
});

describe('platform setup (G15-14)', () => {
  it('sets the Windows app user model id on win32 only', async () => {
    await loadMain('win32');
    expect(h.electron.app.setAppUserModelId).toHaveBeenCalledWith('com.boundary.desktop');
    vi.clearAllMocks();
    await loadMain('darwin');
    expect(h.electron.app.setAppUserModelId).not.toHaveBeenCalled();
  });

  it('sets the app name once', async () => {
    await loadMain('darwin');
    await ready();
    expect(h.electron.app.setName).toHaveBeenCalledTimes(1);
    expect(h.electron.app.setName).toHaveBeenCalledWith('Boundary');
  });

  it('registers the URL scheme named for the instance', async () => {
    await loadMain('darwin');
    expect(h.electron.app.setAsDefaultProtocolClient).toHaveBeenCalledWith('boundary');
  });
});

describe('quitting', () => {
  it('keeps the window for the quit screen, stops the stack, then exits (Cmd+Q)', async () => {
    vi.useFakeTimers();
    await loadMain();
    const win = await readyWithFakeTimers();
    h.state.appHandlers['before-quit']({ preventDefault: vi.fn() });
    expect(closeEvent(win).preventDefault).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(h.services.stopHostBridge).toHaveBeenCalledOnce();
    expect(h.services.stopAssistantStack).toHaveBeenCalledOnce();
    expect(h.services.dockerDestroy).toHaveBeenCalled();
    expect(h.electron.app.exit).toHaveBeenCalledWith(0);
  });

  it('lets the window close instead of hiding it while quitting with the desktop button on', async () => {
    // Fake timers, and the quit finishes here: a quit left running on real timers stops the stack
    // during the next test.
    vi.useFakeTimers();
    config().set('desktopAgentButton', true);
    await loadMain();
    const win = await readyWithFakeTimers();
    h.state.appHandlers['before-quit']({ preventDefault: vi.fn() });
    expect(h.services.closeDesktopAgentWindows).toHaveBeenCalled();
    closeEvent(win);
    expect(win.hide).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(h.electron.app.exit).toHaveBeenCalledWith(0);
  });

  it('restart to install keeps the window while the stack stops, then lets it close for Squirrel', async () => {
    vi.useFakeTimers();
    await loadMain();
    const win = await readyWithFakeTimers();
    const updates = await import('../services/updates/ipcHandlers');
    vi.mocked(updates.registerUpdateHandlers).mock.calls[0][0]();
    expect(closeEvent(win).preventDefault).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(h.services.stopAssistantStack).toHaveBeenCalledOnce();
    expect(updates.quitAndInstallUpdate).toHaveBeenCalledOnce();
    expect(closeEvent(win).preventDefault).not.toHaveBeenCalled();
  });
});

describe('reopening the window', () => {
  it('a menu command after the window closed reopens it and sends once loaded (G15-10)', async () => {
    await loadMain();
    const first = await ready();
    first.close();
    menuItem('Settings…').click();
    await vi.waitFor(() => expect(Win.made).toHaveLength(2));
    const second = Win.made[1];
    // The window adds one did-finish-load listener; the menu command adds the second.
    await vi.waitFor(() => expect(second.webContents.listeners['did-finish-load']).toHaveLength(2));
    second.webContents.loading = false;
    second.webContents.emit('did-finish-load');
    expect(second.webContents.send).toHaveBeenCalledWith('app:menu-command', 'go-settings');
    expect(first.webContents.send).not.toHaveBeenCalled();
  });

  it('activate shows the main window, never another window', async () => {
    config().set('desktopAgentButton', true);
    await loadMain();
    const win = await ready();
    closeEvent(win);
    // A desktop button window; getAllWindows() makes no promise about order.
    const other = new Win({});
    Win.made = [other, ...Win.made.filter((w) => w !== other)];
    h.state.appHandlers.activate();
    await flush();
    expect(win.show).toHaveBeenCalled();
    expect(other.show).not.toHaveBeenCalled();
  });
});

describe('the desktop button switch (ADR 0058)', () => {
  it('turns background throttling back on when switched off', async () => {
    config().set('desktopAgentButton', true);
    await loadMain();
    const win = await ready();
    await h.state.ipcHandlers['desktop-agent:set']({}, false);
    expect(win.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
  });

  it('shows the hidden window, then closes the desktop windows, when switched off', async () => {
    config().set('desktopAgentButton', true);
    await loadMain();
    const win = await ready();
    closeEvent(win);
    win.show.mockClear();
    const order: string[] = [];
    win.show.mockImplementation(() => order.push('show'));
    h.services.closeDesktopAgentWindows.mockImplementation(() => order.push('close desktop windows'));
    await h.state.ipcHandlers['desktop-agent:set']({}, false);
    expect(order).toEqual(['show', 'close desktop windows']);
  });

  it('holds the shortcut, tells the page, then sets throttling and the windows, on and off', async () => {
    config().set('desktopAgentButton', false);
    config().set('desktopAgentShortcut', 'Alt+Space');
    await loadMain();
    const win = await ready();
    const order: string[] = [];
    h.electron.globalShortcut.register.mockImplementation((accelerator: string) => {
      order.push(`register ${accelerator}`);
      return true;
    });
    h.electron.globalShortcut.unregister.mockImplementation((accelerator: string) => {
      order.push(`unregister ${accelerator}`);
    });
    win.webContents.send.mockImplementation((channel: string, ...args: unknown[]) => {
      if (channel === 'desktop-agent:changed') order.push(`changed ${String(args[0])}`);
    });
    win.webContents.setBackgroundThrottling.mockImplementation((on: boolean) => {
      order.push(`throttling ${on}`);
    });
    win.show.mockImplementation(() => order.push('show'));
    h.services.closeDesktopAgentWindows.mockImplementation(() => order.push('close desktop windows'));

    await h.state.ipcHandlers['desktop-agent:set']({}, true);
    expect(order).toEqual(['register Alt+Space', 'changed true', 'throttling false']);

    order.length = 0;
    closeEvent(win);
    await h.state.ipcHandlers['desktop-agent:set']({}, false);
    expect(order).toEqual(['unregister Alt+Space', 'changed false', 'throttling true', 'show', 'close desktop windows']);
  });
});
