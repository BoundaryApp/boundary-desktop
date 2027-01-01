import { handle, handleResult } from '../../ipc';
import { broadcast } from '../windows';
import {
  ensureAssistantStackAndApplyLlm,
  ensureAssistantStackRunningAndResume,
  ensureAssistantStackRunningInBackground,
  getAssistantStackLifecycle,
  getAssistantStackStatus,
  reconnectStackHostNow,
  setAssistantStackReadyCallback,
  getWebSearchModeState,
  setWebSearchModeRunning,
} from './AssistantStackService';
import { onAssistantStackLifecycle } from './stackLifecycle';
import { followEngineUpgradeStage } from './engineUpgradeStage';
import { getEngineNotice } from '../containerRuntime/engineNotice';
import { getEngineOsUpgrade } from '../containerRuntime/engineOsUpgrade';
import { createStartupNotifier } from './startupNotice';
import { clearStackUpgradeResult, readStackUpgradeResult, removeStackUpgradeNeed } from './provisionSovereignStack';
import { runExclusive } from '../addons/addonLock';
import { rekeyLocalTwentyOnStack } from '../addons/twentyCrmInit';
import { replaceLocalVaultCaOnStack } from '../addons/bitwardenLocalCa';
import { onCallbackStateChange } from '../stackHost/callbackState';
import { getStackCapabilities } from '../stackHost/capabilities';
import { readStackOwnModel } from './stackOwnModel';
import {
  BITWARDEN_LOCAL_CA_NEED,
  TWENTY_CRM_INIT_NEED,
  type AssistantStackLifecycleSnapshot,
} from '../../../shared/types/assistantStack';
import { APP_NAME } from '../../../shared/buildIdentity';

const noticeStartup = createStartupNotifier();

/** Upgrade `needs_user` ids Boundary acts on; a result with `reason` keeps the entry. */
const UPGRADE_NEED_ACTIONS: Record<string, () => Promise<{ reason: string; message: string } | { ok: true }>> = {
  [TWENTY_CRM_INIT_NEED]: rekeyLocalTwentyOnStack,
  [BITWARDEN_LOCAL_CA_NEED]: replaceLocalVaultCaOnStack,
};

function broadcastLifecycle(snapshot: AssistantStackLifecycleSnapshot): void {
  noticeStartup(snapshot);
  broadcast('assistant-stack:lifecycle', snapshot);
}

export function registerAssistantStackHandlers(): void {
  // Before the run hosts open, so the renderer hears each change first.
  onAssistantStackLifecycle(broadcastLifecycle);
  followEngineUpgradeStage();
  setAssistantStackReadyCallback((ready) => broadcast('assistant-stack:ready', ready));
  onCallbackStateChange(() => broadcast('stack-host:capabilities-changed', getStackCapabilities()));

  handle('assistant-stack:get-status', async () => getAssistantStackStatus());

  handle('stack-host:capabilities', async () => getStackCapabilities());

  handle('stack-host:own-model', async () => readStackOwnModel());

  handle('assistant-stack:get-lifecycle', async () => getAssistantStackLifecycle());

  handleResult('assistant-stack:ensure-running', async () => ensureAssistantStackRunningAndResume());

  handle('assistant-stack:ensure-running-background', async () => {
    ensureAssistantStackRunningInBackground();
    return { started: true };
  });

  handleResult('assistant-stack:ensure-and-apply-llm', async () => ensureAssistantStackAndApplyLlm());

  handle('assistant-stack:get-upgrade-result', async () => readStackUpgradeResult());
  handle('assistant-stack:dismiss-upgrade-result', async () => clearStackUpgradeResult());
  handle('assistant-stack:get-engine-notice', async () => getEngineNotice());
  handle('assistant-stack:skip-engine-upgrade', async () => getEngineOsUpgrade().skip());
  handle('assistant-stack:reconnect-now', async () => reconnectStackHostNow());
  // The needs-you entries Boundary can do itself. They run under the add-on lock, since they
  // run add-on scripts or restart add-on services as add-on changes do.
  handleResult('assistant-stack:resolve-upgrade-need', async (_event, id) => {
    const resolve = UPGRADE_NEED_ACTIONS[id];
    if (!resolve) return { success: false, error: `${APP_NAME} can’t do “${id}” for you.` };
    const outcome = await runExclusive(resolve);
    if ('reason' in outcome) return { success: false, error: outcome.message };
    return { success: true, result: removeStackUpgradeNeed(id) };
  });

  handle('assistant-stack:get-web-search-mode', async () => getWebSearchModeState());
  handleResult('assistant-stack:set-web-search-mode', async (_event, mode) =>
    setWebSearchModeRunning(mode)
  );
}
