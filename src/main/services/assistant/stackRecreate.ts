/**
 * Recreating stack services to apply a change: the web search mode, project and coding mounts, and the add-ons' MCP servers.
 */
import {
  ASSISTANT_STACK_HEALTH_INTERVAL_MS,
  ASSISTANT_STACK_HERMES_BOOT_TIMEOUT_MS,
  ASSISTANT_STACK_UP_TIMEOUT_MS,
} from '../../../shared/assistantStackConstants';
import { isWebSearchMode, type WebSearchModeState } from '../../../shared/webSearchMode';
import { WEB_SEARCH_MODE_ENV, findWebSearchModeOverrides } from './webSearchModeOverrides';
import { boundaryComposeProfileArgs } from '../addons/addonComposeState';
import type { AssistantStackPorts } from '../../../shared/types/assistantStack';
import { getStoredAssistantPorts, getWebSearchMode, setWebSearchMode } from './AssistantStackStore';
import { isLocalAssistantStackMode, stackMode } from './localStackMode';
import { tryResolveAssistantRoot } from './resolveAssistantRoot';
import { getStackEndpoints, stackFilesAt } from '../stackHost/activeStack';
import { hasStackCapability } from '../stackHost/capabilities';
import { persistDebugLog } from '../../persistDebugLog';
import { notifyHermesReplaced, type HermesReplacedReason } from './hermesLifecycle';
import {
  getAppliedCodingAliases,
  recordAppliedCodingAliases,
  recordHermesCodingRoots,
} from './coding/codingGrantStore';
import { currentCodingPathAliases, currentCodingRoots } from './coding/codingMounts';
import { CODING_TOOLS_KEEPALIVE_S } from './hermesAgentMcpServers';
import { localTerminalService } from './hermes/hermesContextRoots';
import { errorText } from '../../../shared/utils/errorText';
import { emitProgress } from './stackLifecycle';
import { httpAnswers, isAssistantStackReady, runBoundaryCompose, waitUntilAssistantHealthy } from './stackCompose';
import { pollUntil } from '../../pollUntil';
import { getAssistantStackAccess, runLiveLocalStackCompose } from './stackAccess';
import { isStackComingUp, whenStackStartSettled } from './stackStartActivity';
import type { IpcResult } from '../../../shared/ipc/result';

const STILL_STARTING = 'The assistant is still starting. Try again once it’s ready.';

/** Settings → Agent browser: the web search mode, and Hermes `.env` lines that override it. */
export async function getWebSearchModeState(): Promise<WebSearchModeState> {
  const { root } = tryResolveAssistantRoot();
  const overrides = root
    ? await findWebSearchModeOverrides(stackFilesAt(root))
    : [];
  return {
    mode: getWebSearchMode(),
    canChange: !stackMode().attachLive,
    overrides,
  };
}

/**
 * Replace a running hermes: `run` its compose commands, announce the replacement, then wait for
 * health. The start path and the settings restart don't use this: start announces after the
 * health wait, and the settings restart restarts rather than recreates.
 *
 * Once it succeeds, the coding folders the new hermes got are recorded, which ends their wait for
 * a restart (`isHermesPending`). Project folders are the caller's to record: only a caller that
 * wrote the overlay knows which ones it mounts.
 */
async function replaceHermes(options: {
  reason: HermesReplacedReason;
  run: () => Promise<unknown>;
  /** Called after the announcement, before the health wait. */
  onHealthWait?: () => void;
  /** Runs once hermes is healthy; a throw here fails the replace too. */
  afterHealthy?: (ports: AssistantStackPorts) => Promise<void>;
}): Promise<IpcResult> {
  // Read before the run, so a folder granted during the health wait stays pending. A local
  // checkout and a stack on another computer don't get Boundary's coding folders.
  const codingRoots =
    !isLocalAssistantStackMode() && hasStackCapability('hostFolders') ? currentCodingRoots() : null;
  try {
    await options.run();
    // hermes is replaced once compose returns, whether or not it gets healthy.
    notifyHermesReplaced(options.reason);
    options.onHealthWait?.();
    const ports = getStoredAssistantPorts();
    await waitUntilAssistantHealthy(ports, ASSISTANT_STACK_HERMES_BOOT_TIMEOUT_MS);
    await options.afterHealthy?.(ports);
    if (codingRoots) recordHermesCodingRoots(codingRoots);
    return { success: true };
  } catch (error) {
    return { success: false, error: errorText(error) };
  }
}

/**
 * Save who answers Hermes's web searches and page reads, and recreate hermes so it reads the
 * new value; chats pause while it restarts. While the stack is down the setting is only saved:
 * the next start passes it. A failed recreate puts the setting back.
 */
export async function setWebSearchModeRunning(
  mode: unknown
): Promise<IpcResult> {
  if (!isWebSearchMode(mode)) {
    return { success: false, error: `Unknown web search mode: ${String(mode)}` };
  }
  if (stackMode().attachLive) {
    return {
      success: false,
      error: `The local stack’s .env decides the web search mode (${WEB_SEARCH_MODE_ENV}).`,
    };
  }
  const previous = getWebSearchMode();
  if (mode === previous) return { success: true };
  setWebSearchMode(mode);
  if (await isAssistantStackReady()) {
    const result = await replaceHermes({
      reason: 'web-search',
      // The changed compose env makes `up` recreate hermes; nothing else reads the value.
      run: async () =>
        runBoundaryCompose([...(await boundaryComposeProfileArgs()), 'up', '-d', '--no-deps', 'hermes'], {
          timeout: 180_000,
        }),
    });
    if (!result.success) {
      setWebSearchMode(previous);
      persistDebugLog('assistant-stack', 'web search mode failed', { mode, error: result.error });
      return {
        success: false,
        error: `Couldn’t restart Hermes with the new setting. ${result.error}`,
      };
    }
  }
  persistDebugLog('assistant-stack', 'web search mode set', { mode });
  return { success: true };
}

export interface ProjectMountRecreateOptions {
  /**
   * Also recreate the coding agent, for a folder the coding agent gets in the same change,
   * and wait for it to answer before returning.
   */
  codingAgent?: boolean;
  /** Called when the containers are up and the health wait starts. */
  onHealthWait?: () => void;
}

/**
 * Recreate Hermes (and WebUI and hermes-worker) so generated host-folder bind mounts take
 * effect. In local-stack mode, `up` the checkout's hermes and terminal service instead, so
 * the context-root binds in its override file apply. Surfaces a short connecting progress
 * message via the lifecycle callback.
 */
export async function recreateHermesForProjectMounts(
  options: ProjectMountRecreateOptions = {}
): Promise<IpcResult> {
  const aliases = currentCodingPathAliases();
  const aliasesChanged = aliases !== (getAppliedCodingAliases() ?? '');
  // Local stacks manage coding mounts themselves.
  const codingAgent = Boolean(options.codingAgent) && !isLocalAssistantStackMode();
  return replaceHermes({
    reason: 'project-mounts',
    run: async () => {
      emitProgress('Connecting folder…');
      if (isLocalAssistantStackMode()) {
        // Match sibling `make up`: cwd .env supplies COMPOSE_PROFILES. Extra
        // --profile flags reconcile mail/signal/automation and look like a freeze.
        // Context-root binds sit on the checkout's terminal service, so `up` that too.
        const { root } = tryResolveAssistantRoot();
        const terminal = root ? await localTerminalService(stackFilesAt(root)) : 'hermes';
        await runLiveLocalStackCompose(
          ['up', '-d', '--no-deps', 'hermes', ...(terminal === 'hermes' ? [] : [terminal])],
          { timeout: 120_000 }
        );
      } else {
        await runBoundaryCompose(
          [
            ...(await boundaryComposeProfileArgs()),
            'up',
            '-d',
            '--no-deps',
            '--force-recreate',
            'hermes',
            'hermes-webui',
            // Writes and shell commands for project folders run here under ssh.
            'hermes-worker',
            // Project aliases changed (a project added, removed or moved): opencode-mcp reads
            // CODING_PATH_ALIASES at start. Otherwise leave it, so coding tasks keep running.
            // A new coding folder needs both coding services for its mount.
            ...(codingAgent ? ['opencode', 'opencode-mcp'] : aliasesChanged ? ['opencode-mcp'] : []),
          ],
          // Compose starts hermes-webui only once hermes is healthy, so this covers Hermes's whole
          // boot. A Hermes that never gets healthy ends compose sooner, by its healthcheck.
          { timeout: ASSISTANT_STACK_UP_TIMEOUT_MS }
        );
      }
    },
    onHealthWait: options.onHealthWait,
    afterHealthy: async (ports) => {
      if (codingAgent) await waitUntilCodingAgentUp(ports);
      if (!isLocalAssistantStackMode() && (aliasesChanged || codingAgent)) recordAppliedCodingAliases(aliases);
    },
  });
}

/**
 * From compose's return until Hermes has connected to the new `opencode-mcp`: its next keepalive,
 * then retries after about 1 s and 2 s while the new container starts listening.
 */
const CODING_TOOLS_RECONNECT_MS = (CODING_TOOLS_KEEPALIVE_S + 3) * 1_000;

/**
 * Recreate the coding agent so new coding mounts and CODING_EXTRA_ROOTS take effect
 * (ADR 0028 §4). Hermes and its WebUI keep running under the ssh backend, so chats don't
 * drop; Hermes's own edits in new folders start at its next restart. Resolves once Hermes has had
 * time to reach the new coding tools, because the access card asks for the task again right away.
 */
export async function recreateCodingAgentForMounts(
  onProgress?: (message: string) => void
): Promise<IpcResult> {
  try {
    onProgress?.('Restarting the coding agent…');
    await runBoundaryCompose(
      [
        ...(await boundaryComposeProfileArgs()),
        'up',
        '-d',
        '--no-deps',
        '--force-recreate',
        'opencode',
        'opencode-mcp',
        // Runs Hermes's shell and file tools, and so holds the coding mounts.
        'hermes-worker',
      ],
      { timeout: 180_000 }
    );
    await Promise.all([
      waitUntilCodingAgentUp(getStoredAssistantPorts()),
      new Promise((resolve) => setTimeout(resolve, CODING_TOOLS_RECONNECT_MS)),
    ]);
    // opencode-mcp just started with the current aliases too.
    recordAppliedCodingAliases(currentCodingPathAliases());
    return { success: true };
  } catch (error) {
    const message = errorText(error);
    return { success: false, error: message };
  }
}

/** OpenCode answers HTTP (any status, since it wants basic auth) once it is listening. */
export async function waitUntilCodingAgentUp(
  ports: AssistantStackPorts,
  timeoutMs = 120_000
): Promise<void> {
  const url = getStackEndpoints().portUrl(ports.opencode, '/');
  const up = await pollUntil({ check: () => httpAnswers(url), timeoutMs, intervalMs: ASSISTANT_STACK_HEALTH_INTERVAL_MS });
  if (!up) throw new Error(`The coding agent did not come back at ${url} within ${timeoutMs}ms`);
}

/** True when the coding agent's container can open the folder (ADR 0028 §7). */
export async function isCodingRootVisible(hostPath: string): Promise<boolean> {
  try {
    // Through sh, so it works whether or not the image ships a standalone `test` binary.
    await runBoundaryCompose(['exec', '-T', 'opencode', 'sh', '-c', 'test -d "$1"', 'sh', hostPath], {
      timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Make Hermes pick up the MCP servers of the installed add-ons, as the stack's
 * `make hermes-reload` does: force both profile bootstraps, then recreate hermes. The add-on
 * flags come from the stack's `.env`. Chats pause while hermes restarts.
 *
 * Refused while the stack is coming up: `compose up` runs the same bootstraps, which write the
 * same profile settings. Once it is up, the reload waits for the start's model settings step,
 * since add-on work that resumes at the first ready can get here before it ends.
 */
export async function reloadHermesForAddons(): Promise<IpcResult> {
  if (isStackComingUp()) {
    persistDebugLog('assistant-stack', 'add-on reload refused during a start', {});
    return { success: false, error: STILL_STARTING };
  }
  await whenStackStartSettled();
  return replaceHermes({
    reason: 'addon-reload',
    run: async () => {
      const { compose } = getAssistantStackAccess();
      // Local mode follows the checkout's .env profiles and LightRAG flag, as `make hermes-reload`
      // does. Boundary's own compose env carries the LightRAG flag.
      const profileArgs = isLocalAssistantStackMode() ? [] : await boundaryComposeProfileArgs();
      await compose(
        [...profileArgs, 'run', '--rm', '-e', 'HERMES_BOOTSTRAP_FORCE=1', 'hermes-api-bootstrap'],
        { timeout: 300_000 }
      );
      await compose(
        [
          ...profileArgs,
          'run',
          '--rm',
          '--no-deps',
          '-e',
          'HERMES_BOOTSTRAP_FORCE=1',
          'hermes-browser-bootstrap',
        ],
        { timeout: 300_000 }
      );
      await compose([...profileArgs, 'up', '-d', '--no-deps', '--force-recreate', 'hermes'], {
        timeout: 180_000,
      });
    },
  });
}
