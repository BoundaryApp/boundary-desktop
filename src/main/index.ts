// First: on a Squirrel install, update or uninstall run, this stops the rest of main loading.
import { squirrelEvent } from './squirrelGate';
// Next: the lag probe times IPC handlers, so it must patch ipcMain before any register.
import { startLagProbe } from './perf/lagProbe';
import { APP_ID, APP_NAME, INSTANCE_NAME } from '../shared/buildIdentity';
import { persistDebugLog, serializeError, getDebugLogPath } from './persistDebugLog';
import { app, BrowserWindow, net, powerMonitor } from 'electron';
import path from 'node:path';
import { registerAppearanceHandlers } from './appearance';
import { registerAppBadgeHandlers, setLinuxDesktopName } from './appBadge';
import { createAppMenu } from './appMenu';
import { createConfigStore } from './configStore';
import { initCrashReports, registerCrashReports } from './crashReports';
import { createMainWindowFactory, saveDisplayForQuit } from './mainWindow';
import { installUpdate, registerQuitHandlers, registerShutdownHooks, stopStackThen } from './quit';
import { startDesktopAgent } from './services/desktopAgent/startDesktopAgent';
import { registerCallHandlers } from './callQuit';
import { registerRingAlertHandlers } from './callRingAlerts';
import { registerMediaHandlers } from './services/media';
import { registerUrlHandlers } from './openExternal';
import { registerBugReportHandlers } from './services/bugReport/ipcHandlers';
import { sendEvent } from './ipc';
import { registerOnboardingHandlers } from './services/onboarding/ipcHandlers';
import { registerCapabilityHandlers } from './services/capability/ipcHandlers';
import { registerSetupHandlers } from './services/setup/ipcHandlers';
import { registerStackLocationHandlers } from './services/assistant/stackLocationIpc';
import { registerAssistantStackHandlers } from './services/assistant/ipcHandlers';
import { registerAddonHandlers } from './services/addons/ipcHandlers';
import { registerGiveBackHandlers } from './services/addons/engineGiveBackRuntime';
import { registerRunHandlers } from './services/runs/ipcHandlers';
import { registerRunHost } from './services/runs/runHosts';
import { getProjectCreateRuns } from './services/assistant/hermes/hermesProjects';
import { getStackInstallRuns } from './services/stackHost/stackInstallRuns';
import { getEngineCreateRuns } from './services/containerRuntime/engineCreateRuns';
import { getEngineOsUpgrade } from './services/containerRuntime/engineOsUpgrade';
import { registerResourceHandlers } from './services/resources/ipcHandlers';
import { getSignupRunHost } from './services/providerSignup/signupRunHost';
import { registerSignupHandlers } from './services/providerSignup/signupIpc';
import { getPlanRuns } from './services/assistant/hermes/planRunsApp';
import { setStepReporter } from './services/hostBridge/hostToolDeps';
import { registerStepPlanHandlers } from './services/assistant/hermes/stepPlanIpc';
import { registerHermesChatHandlers } from './services/assistant/hermes/hermesChatIpc';
import { registerKanbanHandlers } from './services/assistant/hermes/hermesKanbanIpc';
import { registerAgentHandlers } from './services/assistant/hermes/hermesAgentsIpc';
import { registerChannelHandlers } from './services/assistant/hermes/hermesChannelsIpc';
import { registerProjectHandlers } from './services/assistant/hermes/hermesProjectsIpc';
import { registerCodingFolderHandlers } from './services/assistant/coding/codingIpc';
import { registerChatHistoryHandlers } from './services/assistant/chatHistory/chatHistoryIpc';
import { registerWritingVoiceHandlers } from './services/assistant/writingVoices/writingVoicesIpc';
import { registerWritingCheckHandlers } from './services/assistant/writingCheck/writingCheckIpc';
import { registerHermesVaultHandlers } from './services/assistant/hermes/hermesVaultIpc';
import { registerCalendarHandlers } from './services/assistant/calendar/calendarIpc';
import {
  startCalendarHealthChecks,
  syncMacCalendarTokensAtLaunch,
} from './services/assistant/calendar/calendarService';
import { getMacCalendarAccount } from './services/assistant/calendar/calendarStore';
import { registerHostBridgeHandlers } from './services/hostBridge/ipcHandlers';
import { registerIntegrationKeyHandlers } from './services/integrationKeys/ipcHandlers';
import { ensureHostBridgeStarted } from './services/hostBridge/hostBridgeService';
import type { CatalogSource } from './services/inference/confidential/catalogSource';
import { createCatalogSource } from './services/inference/confidential/createCatalogSource';
import { startConfidential } from './services/inference/confidential/startConfidential';
import { ConfidentialService } from './services/inference/confidential/confidentialService';
import { ConfidentialStore } from './services/inference/confidential/confidentialStore';
import { createConfidentialService } from './services/inference/confidential/createConfidentialService';
import { confidentialPoolEnabled } from './services/inference/confidential/featureFlag';
import { isFeatureFlagOn } from './featureFlags';
import { registerConfidentialHandlers } from './services/inference/confidential/ipcHandlers';
import { setAppConfidentialService } from './services/inference/confidential/appConfidentialService';
import { broadcast, getMainWindow, setMainWindowFactory, showMainWindow } from './services/windows';
import { setInferenceChainConfidential } from './services/inference/inferenceChainService';
import { setInferenceRouterPoolSender } from './services/inference/inferenceRouterService';
import { createPoolSender } from './services/inference/confidential/poolSender';
import { SpendLog } from './services/inference/confidential/spendLog';
import {
  startCirclesIfMember,
  startUsedServices,
  registerCirclesHandlers,
} from '@boundary/circles/main';
import { configureCircleSharing } from './services/circleSharing/circleSharing';
import {
  ensureAssistantStackOnLaunch,
  reconnectStackHostNow,
} from './services/assistant/AssistantStackService';
import { startLocalLlmWatcher } from './services/onboarding/LocalLlmWatcher';
import { registerExperiments, startExperimentsBeforeWindow } from './experiments';
import { findRunningSibling, refuseToStart } from './siblingBuild';
import { claimSingleInstance } from './singleInstance';
import { failSmokeRun, isSmokeRun } from './smokeExit';
import { runStartupMigrations } from './migrations';
import { recordDataVersion } from './services/updates/dataVersion';
import { registerUpdateHandlers, startUpdates } from './services/updates/ipcHandlers';
import { registerWhatsNewHandlers } from './services/whatsNew/ipcHandlers';
import { errorName } from '../shared/utils/errorText';

registerShutdownHooks();

persistDebugLog('startup', 'main module boot', {
  pid: process.pid,
  ppid: process.ppid,
  ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null,
  argv: process.argv,
});

process.on('exit', (code) => {
  persistDebugLog('startup', 'process.exit', { code });
});
process.on('beforeExit', (code) => {
  persistDebugLog('startup', 'process.beforeExit', { code });
});

// Windows: Squirrel runs the app to create or remove shortcuts on install, update and uninstall.
// squirrelGate.ts (the first import) stops such a run before any other module loads, so here
// `squirrelEvent` is always false.
persistDebugLog('startup', 'electron-squirrel-startup', {
  started: squirrelEvent,
  platform: process.platform,
  argv: process.argv,
});
boot();

function boot(): void {
  app.on('child-process-gone', (_event, details) => {
    persistDebugLog('startup', 'child-process-gone', {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      name: details.name,
      serviceName: details.serviceName,
    });
  });
  app.on('render-process-gone', (_event, _webContents, details) => {
    persistDebugLog('startup', 'render-process-gone', {
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });

  // Too late for userData: stores read it during import. A packaged build's name reaches userData
  // through productName, which forge.config.ts sets.
  app.setName(APP_NAME);
  setLinuxDesktopName();

  // Windows groups taskbar entries and notifications by this id.
  if (process.platform === 'win32') {
    app.setAppUserModelId(APP_ID);
  }
  if (process.platform === 'darwin') {
    app.setAsDefaultProtocolClient(INSTANCE_NAME);
  }

  // Packaged only, so a dev build can run beside an installed app.
  const runningSibling = app.isPackaged ? findRunningSibling() : null;
  if (runningSibling) {
    // No quit handlers either: they would stop the stack the running build may be using.
    whenReady(() => refuseToStart(app, runningSibling));
    return;
  }
  const isPrimaryInstance = claimSingleInstance(app, () => {
    void showMainWindow().catch((error: unknown) => {
      persistDebugLog('startup', 'second instance could not show the window', serializeError(error));
    });
  });
  if (!isPrimaryInstance) return;

  // Only a process that will run gets here, so nothing below needs to check.

  const isDevelopment =
    process.env.NODE_ENV === 'development' ||
    process.env.ENVIRONMENT === 'dev' ||
    process.env.ENVIRONMENT === 'development';

  if (isDevelopment && process.stdin) {
    process.stdin.on('end', () => {
      persistDebugLog('startup', 'stdin ended; quitting in development', { appReady: app.isReady() });
      if (app.isReady()) {
        app.quit();
      }
    });
  }

  const store = createConfigStore();

  // Before anything in Circles runs: the startup migrations below read Circles' store.
  configureCircleSharing();

  // Off unless the person turned on Send crash reports; must start before app is ready.
  initCrashReports(store);
  // Before the services below read the data these change.
  runStartupMigrations();
  recordDataVersion(store, app.getVersion());

  registerAppearanceHandlers(store);
  registerCrashReports();
  startDesktopAgent({
    store,
    showWindow: () => void showMainWindow(),
    // The shortcut from any app does what ⌘J does in the page (ADR 0058 §11).
    togglePanel: () => {
      const win = getMainWindow();
      if (win) sendEvent(win.webContents, 'app:menu-command', 'toggle-agent');
    },
  });
  registerAppBadgeHandlers();
  registerMediaHandlers();
  registerCallHandlers();
  registerRingAlertHandlers();
  registerUrlHandlers();
  registerBugReportHandlers();
  registerOnboardingHandlers();
  registerCapabilityHandlers();
  registerSetupHandlers();
  registerAssistantStackHandlers();
  registerStackLocationHandlers();
  registerResourceHandlers();
  // Before the add-on runs open, so one resumed at launch is seen to end.
  registerGiveBackHandlers();
  // Quit suspends the run hosts in the order they register here, the add-on host first.
  registerAddonHandlers();
  // Quit: the connection drop it causes mustn't end an SSH install's run.
  const installRuns = getStackInstallRuns();
  installRuns.open();
  registerRunHost(installRuns);
  // Opens its engine on the first runtime resolve, which supplies the Podman paths its run needs.
  // Quit ends a `podman machine init` in flight; the next launch reconciles the half-made machine.
  const engineCreateRuns = getEngineCreateRuns();
  engineCreateRuns.enable();
  registerRunHost(engineCreateRuns);
  // Not a durable run, but quit ends its download the same way; the next launch reads what is left.
  registerRunHost(getEngineOsUpgrade());
  // Quit: a Connect waiting on its take gets its answer before the gateway goes away.
  const signupRuns = getSignupRunHost();
  signupRuns.open();
  registerRunHost(signupRuns);
  // Before the window and the stack start: its launch drop must be queued ahead of the stack start's hold.
  // Quit: a create cut off by the stack stop records no failure and keeps its record, and one
  // sent after it is refused.
  const projectCreateRuns = getProjectCreateRuns();
  projectCreateRuns.open();
  registerRunHost(projectCreateRuns);
  // Quit: notes the plan step whose turn the stack stop cuts off, so the next launch sends it again.
  const planRuns = getPlanRuns();
  planRuns.open();
  registerRunHost(planRuns);
  setStepReporter((report) => planRuns.report(report));
  // After every host has registered.
  registerRunHandlers();
  registerHermesChatHandlers();
  registerStepPlanHandlers();
  registerSignupHandlers();
  registerKanbanHandlers();
  registerAgentHandlers();
  registerChannelHandlers();
  registerProjectHandlers();
  registerCodingFolderHandlers();
  registerWritingVoiceHandlers();
  registerChatHistoryHandlers();
  registerWritingCheckHandlers();
  registerHermesVaultHandlers();
  registerCalendarHandlers();
  startCalendarHealthChecks();
  registerHostBridgeHandlers();
  registerIntegrationKeyHandlers();
  const poolEnabled = confidentialPoolEnabled(process.env, app.isPackaged, () => isFeatureFlagOn('BOUNDARY_CONFIDENTIAL_POOL'));
  const catalogSource = poolEnabled ? createCatalogSourceForApp() : null;
  const confidentialService = createConfidentialServiceForApp(poolEnabled, catalogSource);
  registerConfidentialHandlers(confidentialService, catalogSource);
  if (poolEnabled) {
    setAppConfidentialService(confidentialService);
    setInferenceChainConfidential(confidentialService);
    setInferenceRouterPoolSender(
      createPoolSender({
        service: confidentialService,
        log: (message, data) => persistDebugLog('confidential', message, data),
        recordSpend: (entry) => confidentialService.recordSpend(entry),
      })
    );
  }
  registerCirclesHandlers();
  registerUpdateHandlers(() => stopStackThen(installUpdate), createAppMenu);
  registerWhatsNewHandlers();
  startLocalLlmWatcher();

  registerExperiments();

  const smokeDeps = {
    exit: (code: number) => app.exit(code),
    log: (message: string, fields: Record<string, unknown>) => {
      persistDebugLog('startup', message, fields);
      console.log(`[smoke] ${message}`, JSON.stringify(fields));
    },
  };

  const createWindow = createMainWindowFactory({ store, isDevelopment, smokeDeps });
  setMainWindowFactory(createWindow);

  async function onAppReady(): Promise<void> {
    startLagProbe();
    persistDebugLog('startup', 'app ready entered', {
      isPackaged: app.isPackaged,
      isDevelopment,
      cwd: process.cwd(),
      userData: app.getPath('userData'),
      logs: app.getPath('logs'),
      temp: app.getPath('temp'),
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath ?? null,
      debugLogPath: getDebugLogPath(),
      version: app.getVersion(),
      locale: app.getLocale(),
    });
    createAppMenu();
    // Not awaited: a slow provider must not hold up startup.
    void startConfidential(confidentialService, catalogSource, (message, data) => persistDebugLog('confidential', message, data));
    await startUpdates();
    // Older builds kept these secrets in plaintext in boundary-config. Nothing reads them now.
    for (const key of ['apiKey', 'secretToken', 'databaseUrl'] as const) {
      store.delete(key);
    }

    if (process.platform === 'darwin' && app.dock) {
      app.dock.show().catch((error: unknown) => {
        persistDebugLog('startup', 'dock show failed', serializeError(error));
      });
    }

    // Experiments finish their startup before the window opens; a failure quits, as below.
    try {
      await startExperimentsBeforeWindow();

      await createWindow();
      persistDebugLog('startup', 'createWindow returned', {
        hasWindow: Boolean(getMainWindow()),
      });
      // A smoke run checks only that the packaged window loads; it starts nothing that needs a
      // container engine or the network.
      if (isSmokeRun()) return;

      // Host bridge (ADR 0027). The stack's Hermes config step waits for it too.
      void ensureHostBridgeStarted().catch((error) => {
        persistDebugLog('startup', 'host bridge start failed at launch', serializeError(error));
      });
      // The Mac calendar account's agent tokens, which open the bridge's `/calendar` route. The
      // bridge service keeps them for every launch, so a bridge started later (after Stop agent is
      // turned off) gets them too.
      if (getMacCalendarAccount()) void syncMacCalendarTokensAtLaunch();

      const stackLaunched = ensureAssistantStackOnLaunch().catch((error: unknown) => {
        persistDebugLog('startup', 'assistant stack launch ensure failed', serializeError(error));
      });
      // A stack host whose connection dropped tries again at once on waking and unlocking,
      // since the network that dropped it is usually back by then.
      powerMonitor.on('resume', reconnectStackHostNow);
      powerMonitor.on('unlock-screen', reconnectStackHostNow);
      // Dates a timeout that ran across a sleep: timers and Hermes stop, and the clock doesn't.
      powerMonitor.on('suspend', () => persistDebugLog('startup', 'computer going to sleep'));
      powerMonitor.on('resume', () => persistDebugLog('startup', 'computer woke'));

      // Circles start at launch only for someone who belongs to one (ADR 0032).
      startCirclesIfMember();
      // Listeners for services used from a Circle, so their workspaces answer, if only to say the
      // provider is offline (ADR 0048 §11). They start once the stack launch settles: their first
      // step reads the stack's add-on instances, which fails while the stack is provisioning or
      // composing. After a failed launch they start anyway, keeping every entry.
      void stackLaunched.then(startUsedServices).catch((error: unknown) => {
        persistDebugLog('circles', 'used services did not start', { error: errorName(error) });
      });
    } catch (error) {
      persistDebugLog('startup', 'ready try/catch quitting app (first-launch candidate)', {
        ...serializeError(error),
      });
      console.error('Startup failed before the main window opened:', error);
      if (isSmokeRun()) return failSmokeRun(smokeDeps, error);
      app.quit();
    }
  }

  whenReady(onAppReady);

  registerQuitHandlers({ isDevelopment, saveDisplay: () => saveDisplayForQuit(store) });

  app.on('activate', () => {
    persistDebugLog('startup', 'activate', {
      windowCount: BrowserWindow.getAllWindows().length,
    });
    void showMainWindow().catch((error: unknown) => {
      persistDebugLog('startup', 'activate could not show the window', serializeError(error));
    });
  });
}

function whenReady(run: () => Promise<void>): void {
  app.on('ready', () => {
    run().catch((error: unknown) => {
      persistDebugLog('startup', 'ready handler threw', serializeError(error));
      console.error('Startup failed:', error);
    });
  });
}

function resourcesDir(): string {
  return app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
}

function createCatalogSourceForApp(): CatalogSource | null {
  return createCatalogSource({
    resourcesDir: resourcesDir(),
    dir: path.join(app.getPath('userData'), 'confidential-catalog'),
    isPackaged: app.isPackaged,
    env: process.env,
    // Electron's own fetch, so system proxy settings apply.
    fetchImpl: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
    log: (message, data) => persistDebugLog('confidential', message, data ?? {}),
  });
}

function createConfidentialServiceForApp(enabled: boolean, catalogSource: CatalogSource | null): ConfidentialService {
  return createConfidentialService({
    enabled,
    resourcesDir: resourcesDir(),
    ...(catalogSource ? { catalogSource } : {}),
    makeStore: () => new ConfidentialStore(),
    makeSpendLog: () => new SpendLog(),
    onChange: (state) => broadcast('confidential:state', state),
  });
}
