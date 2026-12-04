import { buildComposeProfileArgs } from '../../../shared/assistantStackConstants';
import { getAssistantStackLifecycle, handleProgressLine, lifecycleTestHooks } from './stackLifecycle';
import {
  applyPsRow,
  arePortsAvailable,
  boundaryComposeProfilesCsv,
  buildProjectArgs,
  pinHostPortsInProjectEnv,
  portsToComposeEnv,
  syncEngineOverlay,
} from './stackCompose';
import { startTestHooks } from './stackStart';
import { desiredHermesConfig, hostBridgeWakeServers, settingsTestHooks } from './hermesSettingsApply';
export {
  LLM_PROXY_PUSH_RETRY,
  applyHostBridgeBrowserToHermes,
  applyLlmConnectionToHermes,
  dropAgentMcpEnv,
  setUpNewHermesProfile,
  settleHermesApply,
  syncAgentMcpServers,
} from './hermesSettingsApply';
export {
  ensureAssistantStackAndApplyLlm,
  ensureAssistantStackOnLaunch,
} from './stackLaunch';
export {
  type ProjectMountRecreateOptions,
  getWebSearchModeState,
  isCodingRootVisible,
  recreateCodingAgentForMounts,
  recreateHermesForProjectMounts,
  reloadHermesForAddons,
  setWebSearchModeRunning,
  waitUntilCodingAgentUp,
} from './stackRecreate';
export {
  announceAssistantStackMakingRoom,
  announceAssistantStackStopping,
  getAssistantStackLifecycle,
  setAssistantStackLifecycleCallback,
  setAssistantStackReadyCallback,
  type AssistantStackLifecycleCallback,
} from './stackLifecycle';
export {
  RemoteStackError,
  ensureAssistantStackRunning,
  ensureAssistantStackRunningInBackground,
} from './stackStart';
export {
  restartHermesService,
  stopAssistantStack,
} from './stackStop';
export {
  type AssistantStackAccess,
  getAssistantStackAccess,
  getLocalStackPaths,
  getProjectEnv,
  projectEnvAt,
  stackCommandsAt,
} from './stackAccess';
export {
  buildAssistantStackStatus,
  getAssistantStackStatus,
  isAssistantStackReady,
  resolveAssistantPorts,
  waitUntilAssistantHealthy,
} from './stackCompose';

/** Exported for tests */
export const __test = {
  boundaryComposeProfilesCsv,
  desiredHermesConfig,
  hostBridgeWakeServers,
  portsToComposeEnv,
  pinHostPortsInProjectEnv,
  buildProjectArgs,
  syncEngineOverlay,
  arePortsAvailable,
  buildComposeProfileArgs,
  handleProgressLine,
  applyPsRow,
  getLifecycleSnapshot: () => getAssistantStackLifecycle(),
  setLifecycleSnapshot: lifecycleTestHooks.setSnapshot,
  resetLifecycle: () => {
    lifecycleTestHooks.resetSnapshot();
    startTestHooks.reset();
    settingsTestHooks.resetRestartPending();
  },
  getEnsureRunningPromise: startTestHooks.getEnsureRunningPromise,
  resetReadyForTests: lifecycleTestHooks.resetReady,
  /** Puts every module-level variable back to its value at import, without stopping anything. */
  resetModuleStateForTests: () => {
    __test.resetLifecycle();
    lifecycleTestHooks.resetAll();
    settingsTestHooks.reset();
  },
};

// Re-exported so the app entry can start the debug-only stack link spike, and quit can stop the
// link process, without a new import edge from the core into stackHost.
export { startStackLinkSpike } from '../stackHost/link/stackLinkSpike';
export { stopStackLink } from '../stackHost/link/stackLinkClient';
export { reconnectStackHostNow } from '../stackHost/activeStack';
