import { persistDebugLog } from '../../persistDebugLog';
import { onBeforeStackUp } from '../assistant/hermesLifecycle';
import { dropAgentMcpEnv, syncAgentMcpServers } from '../assistant/AssistantStackService';
import { listStoreEnvRefs } from '../assistant/hermesAgentMcpServers';
import { isLocalAssistantStackMode } from '../assistant/localStackMode';
import { VIKUNJA_ENTRY } from './addonCatalog';
import { checkAddonFit } from './addonFitCheck';
import { installAtOfferedVersion } from './addonUpdateRuntime';
import { forgetAddonVersionHere } from './addonVersionRuntime';
import { runExclusive } from './addonLock';
import { getAddonRuns } from './addonRuns';
import { addPendingChange, removePendingChanges } from './pendingRestart';
import { createVikunjaService, type VikunjaService } from './vikunjaAddon';
import { prepareVikunjaBeforeUp } from './vikunjaPrepare';
import type { VikunjaInstanceDeps } from './vikunjaInstances';
import { getStackFiles } from '../stackHost/activeStack';
import type { VikunjaInstallerDeps } from './vikunjaInstaller';
import { runOnStack, runPlainOnStack, stackPaths } from './stackScripts';
import { errorName } from '../../../shared/utils/errorText';

// Todo lists' service and installer on the live stack (stackScripts.ts runs the scripts).

/** Codes and outcomes only: no URL, token or list name. */
const log = (message: string, data: Record<string, unknown>) => persistDebugLog('addons', `vikunja ${message}`, data);

/** The restart bar's line when agents' profiles changed after Todo lists turned on. */
const AGENT_TODOS_PENDING = 'Agents get Todo lists after the assistant restarts.';
const AGENT_TODOS_GONE = 'Agents stop trying Todo lists after the assistant restarts.';
const AGENT_STORES_CHANGED = 'Agents see your list store changes after the assistant restarts.';

/**
 * The profile `.env` key the stack's old `todos` entry reads its token from (stack v0.3.20 and
 * older, and v0.3.21 until `todo.sh migrate` stores instance `main`). With list stores each
 * `todos-<slug>` reads its own `TODOS_<SLUG>_KEY`; those names come from the agent's copied
 * entries (listStoreEnvRefs).
 */
const TODOS_TOKEN_ENV = 'TODOS_KEY';

let shared: VikunjaService | null = null;

export function getVikunjaService(): VikunjaService {
  shared ??= createVikunjaService({
    paths: stackPaths,
    plain: (args, options) => runPlainOnStack('addon.sh', args, options),
    run: runOnStack,
    log,
  });
  return shared;
}

export function createDefaultVikunjaInstallerDeps(): VikunjaInstallerDeps {
  return {
    service: getVikunjaService(),
    run: runOnStack,
    paths: stackPaths,
    checkFit: async () => (await checkAddonFit(VIKUNJA_ENTRY)).fit,
    isLocalStack: isLocalAssistantStackMode,
    exclusive: runExclusive,
    runs: getAddonRuns(),
    log,
    afterEnable: async () => {
      try {
        const { changed } = await syncAgentMcpServers();
        log('agents synced', { changed });
        if (changed) {
          removePendingChanges((text) => text === AGENT_TODOS_GONE);
          addPendingChange(AGENT_TODOS_PENDING);
        }
      } catch (error) {
        log('agents not synced', { error: errorName(error) });
      }
    },
    plain: (args, options) => runPlainOnStack('addon.sh', args, options),
    afterChange: syncAfterStoreChange,
    forgetVersion: () => forgetAddonVersionHere('vikunja'),
    atOfferedVersion: (work) => installAtOfferedVersion('vikunja', work),
    afterDisable: async () => {
      try {
        const { changed } = await dropAgentMcpEnv([TODOS_TOKEN_ENV], listStoreEnvRefs);
        log('agents token dropped', { changed });
        if (changed) {
          removePendingChanges((text) => text === AGENT_TODOS_PENDING);
          addPendingChange(AGENT_TODOS_GONE);
        }
      } catch (error) {
        log('agents token not dropped', { error: errorName(error) });
      }
    },
  };
}

/** Connect and disconnect of list stores (CR 0051 R1) on the live stack. */
export function getVikunjaInstanceDeps(): VikunjaInstanceDeps {
  return {
    run: (script, args, options) => runOnStack(script, args, options),
    plain: (args, options) => runPlainOnStack('addon.sh', args, options),
    files: getStackFiles,
    enable: () => getVikunjaService().enable(),
    exclusive: runExclusive,
    log,
    afterChange: syncAfterStoreChange,
  };
}

/** After a list store came or went, or this Mac's server turned off with remote stores kept. */
async function syncAfterStoreChange(): Promise<void> {
  try {
    const { changed } = await syncAgentMcpServers();
    log('agents synced', { changed });
    if (changed) addPendingChange(AGENT_STORES_CHANGED);
  } catch (error) {
    log('agents not synced', { error: errorName(error) });
  }
}

/** `todo.sh ensure` creates the bundled server's database role and proxy folder, and migrates. */
const ENSURE_TIMEOUT_MS = 120_000;

/** Runs `todo.sh ensure` before each `up` (vikunjaPrepare.ts). Call once at startup; returns the unsubscribe function. */
export function registerVikunjaStackHooks(): () => void {
  return onBeforeStackUp(() =>
    prepareVikunjaBeforeUp({
      files: getStackFiles,
      run: (args) => runPlainOnStack('todo.sh', args, { timeoutMs: ENSURE_TIMEOUT_MS }),
      log,
    })
  );
}
