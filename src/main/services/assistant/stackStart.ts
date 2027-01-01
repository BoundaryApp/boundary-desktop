/**
 * Bringing the stack up: attaching to a remote or live local stack, or provisioning and starting the managed one, single-flight.
 */
import { APP_NAME } from '../../../shared/buildIdentity';
import { UNFINISHED_UPDATE_NOTE } from '../../../shared/startupErrors';
import {
  ASSISTANT_STACK_DOWN_TIMEOUT_MS,
  ASSISTANT_STACK_HEALTH_INTERVAL_MS,
  ASSISTANT_STACK_BUILD_UP_TIMEOUT_MS,
  ASSISTANT_STACK_UP_TIMEOUT_MS,
  BOUNDARY_ASSISTANT_COMPOSE_PROFILES,
  BOUNDARY_ASSISTANT_PROJECT_NAME,
  DEFAULT_ASSISTANT_STACK_PORTS,
  LIVE_LOCAL_STACK_START_TIMEOUT_MS,
  LIGHTRAG_COMPOSE_PROFILE,
  LIGHTRAG_COMPOSE_SERVICES,
} from '../../../shared/assistantStackConstants';
import { boundaryComposeProfileArgs, moveTwentyFlagsToEnv } from '../addons/addonComposeState';
import { moveBuiltinSwitchesToEnv } from '../addons/builtinAddons';
import { createLifecycleSnapshot } from '../../../shared/assistantStackLifecycle';
import type { EnsureAssistantStackResult } from '../../../shared/types/assistantStack';
import { getContainerRuntime, runCli } from '../containerRuntime';
import { pollUntil } from '../../pollUntil';
import { getLlmConnection } from '../onboarding/OpenAiOnboardingStore';
import {
  applyLlmConnectionToProjectFiles,
  clearLlmKeysFromProjectEnv,
} from './applyLlmToProjectEnv';
import { STACK_INLINE_COMMENT_KEYS, stripInlineEnvComments } from './stackEnv';
import {
  ensureAddonMountSources,
  ensureAssistantDataDirs,
  ensureAssistantWorkspaceDir,
  ensureOpenCodeConfigFile,
  removeIncompleteHermesProfiles,
  resolveAssistantDataRoot,
  resolveAssistantWorkspaceRoot,
  resolveAssistantUserContentRoot,
} from './assistantPaths';
import {
  isAssistantStackSetupComplete,
  setStoredAssistantPorts,
  isN8nEnabled,
  isLightragEnabled,
  isLightragSettingUnset,
  setLightragEnabled,
  builtinSwitchesMoved,
  markBuiltinSwitchesMoved,
  twentyFlagsMoved,
  getInstalledAddons,
  markTwentyFlagsMoved,
} from './AssistantStackStore';
import { stackMode } from './localStackMode';
import { hasStackCapability } from '../stackHost/capabilities';
import { STACK_CAPABILITY_MISSING_TEXT } from '../../../shared/stackCapabilities';
import {
  clearHermesBootstrapForce,
  ensureSovereignProjectProvisioned,
  finishStackUpgrade,
  isHostSetupComplete,
  markHostSetupComplete,
  markImagesBuilt,
  needsHermesBootstrapForce,
  needsImageBuild,
  pendingStackUpgrade,
  writeStackUpgradeResult,
} from './provisionSovereignStack';
import { runPendingLocalUpgrade } from './stackUpgradeHooks';
import { tryResolveAssistantRoot } from './resolveAssistantRoot';
import {
  getStackEndpoints,
  onStackLinkChange,
  recheckCallbacks,
  selectStackHost,
  stackFilesAt,
  type StackLinkState,
} from '../stackHost/activeStack';
import { isRemoteStackLocation } from '../stackHost/stackHostLocation';
import { listStoredHermesProjects } from './hermes/hermesProjectStore';
import { ensureHermesWorkerKey } from './hermesWorkerKey';
import { runSovereignSetup } from './runSovereignSetup';
import { pinsToKeep, settlePendingAddonUpdate, syncStackImagePins } from './stackImagePins';
import { persistDebugLog } from '../../persistDebugLog';
import { notifyHermesReplaced, runBeforeStackUp } from './hermesLifecycle';
import { upWithStaleNetworkRetry } from './staleNetworkRetry';
import { isAddressPoolsExhausted, listUnusedNetworkProjects, withUnusedNetworkProjects } from './addressPools';
import { isTransientPullError, withPullRetry } from './pullRetry';
import { ensureHermesWebuiSyncToInsights } from './hermes/hermesWebuiSync';
import { recordAppliedCodingAliases, recordHermesCodingRoots } from './coding/codingGrantStore';
import { currentCodingPathAliases, currentCodingRoots } from './coding/codingMounts';
import { startFolderContainersInBackground } from './coding/folderContainersRuntime';
import {
  ensureProjectMountPoints,
  removeProjectMountPoint,
  rewriteHermesProjectsOverlay,
} from './hermes/hermesProjectsOverlay';
import { ContainerRuntimeUnavailableError } from '../containerRuntime/types';
import { holdFolderRemounts, recordMountedProjectFolders } from './hermes/projectMountState';
import { errorIdentity, errorName, errorText } from '../../../shared/utils/errorText';
import {
  beginStartRun,
  currentOrSeededServices,
  currentStartTimer,
  emitProgress,
  emitStage,
  errorSnapshot,
  finishStartTimer,
  getAssistantStackLifecycle,
  isFirstRunStart,
  readySnapshot,
  seedReadyServices,
  seedInstalledServices,
  setLifecycle,
} from './stackLifecycle';
import {
  buildAssistantStackStatus,
  findLiveForeignProjects,
  httpGetOk,
  isAssistantStackReady,
  pinHostPortsInProjectEnv,
  pinTerminalBackendInProjectEnv,
  prepareHermesHome,
  resolveAssistantPorts,
  runBoundaryCompose,
  runBoundaryComposeWithProgress,
  startKindBeforeUp,
  stopBoundaryContainersForUpgrade,
  waitUntilAssistantHealthy,
} from './stackCompose';
import { projectEnvAt, stackCommandsAt } from './stackAccess';
import { trackStackBringUp } from './stackStartActivity';

/** Single-flight for ensure so background + setup step share one bring-up. */
let ensureRunningPromise: Promise<EnsureAssistantStackResult> | null = null;

/**
 * A stack on another computer couldn't be opened or didn't answer. The start-up screen offers
 * the stack location for it (lifecycle `errorKind: 'remote'`).
 */
export class RemoteStackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteStackError';
  }
}

/** How long a remote stack's Hermes gets to answer once the SSH host is open. */
const REMOTE_STACK_HEALTH_TIMEOUT_MS = 60_000;

/**
 * Opens the SSH host the stored location names and waits for its Hermes to answer through the
 * forwarded port (remote stack plan, phase 4d). Boundary doesn't install, upgrade or start a
 * remote stack yet: a stack that isn't at the pin, or isn't running, is reported for the user to
 * deal with on that computer. Throws with the message the start-up screen shows.
 */
async function attachToRemoteStack(): Promise<void> {
  emitStage('provision', 'Connecting to the agent stack on another computer…');
  const selected = await selectStackHost();
  if (selected.kind === 'error') {
    persistDebugLog('assistant-stack', 'remote stack not opened', {
      reason: selected.selection?.reason ?? 'invalid_location',
      hostError: selected.selection?.hostError ?? null,
      found: selected.selection?.found ?? null,
    });
    throw new RemoteStackError(selected.message);
  }
  if (selected.kind === 'local') throw new RemoteStackError('The stack location changed while connecting. Try again.');
  const healthUrl = selected.host.endpoints.url('apiServer', '/health');
  emitStage('health', 'Waiting for Hermes on the other computer…');
  const answering = await pollUntil({
    check: () => httpGetOk(healthUrl),
    timeoutMs: REMOTE_STACK_HEALTH_TIMEOUT_MS,
    intervalMs: ASSISTANT_STACK_HEALTH_INTERVAL_MS,
  });
  if (!answering) {
    throw new RemoteStackError(
      `The agent stack on the other computer isn't answering. Start it there (make up in its folder), then try again.`
    );
  }
  persistDebugLog('assistant-stack', 'remote stack attached', { version: selected.host.status().version });
  // A probe that ran before Hermes was up found it pending; Hermes answers now.
  void recheckCallbacks();
  setLifecycle(
    readySnapshot('Connected to the agent stack on another computer.', await seedReadyServices())
  );
  followStackLink();
}

let stopFollowingLink: (() => void) | null = null;

/**
 * Shows a dropped connection on the ready snapshot (`link`) while activeStack reconnects, and
 * the remote error once reconnecting stops. Ends when the host is closed (the location changed
 * or the stack stopped), when reconnecting stops, and on the next start.
 */
function followStackLink(): void {
  stopFollowingLink?.();
  const stop = onStackLinkChange((state: StackLinkState | null) => {
    const current = getAssistantStackLifecycle();
    if (state?.state === 'reconnecting') {
      if (current.phase !== 'ready') return;
      const { host, since, attempts, reason } = state;
      setLifecycle({ ...current, link: { state: 'reconnecting', host, since, attempts, reason } });
      return;
    }
    if (current.phase === 'ready' && current.link) {
      const { link: _gap, ...rest } = current;
      setLifecycle(rest);
    }
    if (state?.state === 'open') return;
    end();
    if (state?.state === 'stopped' && current.phase === 'ready') {
      setLifecycle(errorSnapshot(state.message, { errorKind: 'remote' }));
    }
  });
  const end = () => {
    stop();
    if (stopFollowingLink === end) stopFollowingLink = null;
  };
  stopFollowingLink = end;
}

/**
 * When local-stack mode is on and Hermes already answers on default ports,
 * attach without compose up / down (developer `make up` stack).
 * Requires {@link StackMode.attachLive}: a local root plus BOUNDARY_LOCAL_STACK=1.
 *
 * If Hermes isn't answering yet but the checkout's own Compose project has running
 * containers (a `make up` still starting, or one whose Hermes is down), wait for it rather
 * than starting `boundary-assistant` beside it: both bind the same host ports. Throws when
 * that stack doesn't become healthy in time.
 */
async function tryAttachToLiveLocalStack(): Promise<boolean> {
  if (!stackMode().attachLive) {
    return false;
  }
  const defaults = { ...DEFAULT_ASSISTANT_STACK_PORTS };
  const healthUrl = getStackEndpoints().portUrl(defaults.apiServer, '/health');
  if (!(await httpGetOk(healthUrl))) {
    const { root, projects } = await findLiveForeignProjects();
    if (projects.length === 0) {
      return false;
    }
    const names = projects.join(', ');
    emitStage(
      'health',
      `Waiting for the running local stack (Compose project ${names}) to finish starting…`
    );
    try {
      await waitUntilAssistantHealthy(defaults, LIVE_LOCAL_STACK_START_TIMEOUT_MS);
    } catch {
      throw new Error(
        `Compose project ${names} in ${root} is running, but Hermes did not answer on ` +
          `${healthUrl} within ${LIVE_LOCAL_STACK_START_TIMEOUT_MS / 60_000} minutes. ` +
          `${APP_NAME} will not start a second copy beside it, since both use the same ports. ` +
          `Fix that stack's Hermes, or stop it (make down in ${root}) and relaunch.`
      );
    }
  }
  setStoredAssistantPorts(defaults, 'default-ports');
  emitProgress('Attached to live local assistant stack on default ports.');
  setLifecycle(
    readySnapshot('Attached to live local assistant stack.', await seedReadyServices())
  );
  return true;
}

/**
 * Bring up the Boundary-managed assistant stack under BOUNDARY_ASSISTANT_COMPOSE_PROFILES, plus the
 * profiles of installed add-ons.
 * First launch: download pinned sovereign-agent-stack, run upstream setup.sh, then compose up.
 * Concurrent callers share one in-flight promise (background early-start + setup step).
 */
export async function ensureAssistantStackRunning(): Promise<EnsureAssistantStackResult> {
  if (ensureRunningPromise) {
    return ensureRunningPromise;
  }
  ensureRunningPromise = trackStackBringUp(ensureAssistantStackRunningImpl()).finally(() => {
    ensureRunningPromise = null;
  });
  return ensureRunningPromise;
}

/**
 * Fire-and-forget ensure for onboarding overlap (after capability). Errors surface via lifecycle.
 */
export function ensureAssistantStackRunningInBackground(): void {
  void ensureAssistantStackRunning();
}

async function ensureAssistantStackRunningImpl(): Promise<EnsureAssistantStackResult> {
  beginStartRun(!isHostSetupComplete());
  stopFollowingLink?.();
  // Set once this start holds the folder remount queue; released when the start ends.
  let releaseRemounts: (() => void) | null = null;
  // Boundary's own install (safe to run setup.sh and write its files), not a local checkout.
  const managed = stackMode().kind === 'managed';
  // Installing, upgrading and first-run setup are Boundary's only on a host it provisions.
  const provision = managed && hasStackCapability('provision');
  try {
    setLifecycle(
      createLifecycleSnapshot('starting', {
        message: 'Preparing assistant stack…',
        stage: 'provision',
        services: await seedInstalledServices({ state: 'pending', phase: 'waiting', statusText: 'Waiting…', progress: 0 }),
      })
    );

    if (isRemoteStackLocation()) {
      await attachToRemoteStack();
      return { success: true, status: buildAssistantStackStatus({ ready: true }) };
    }

    if (await tryAttachToLiveLocalStack()) {
      const status = buildAssistantStackStatus({ ready: true });
      return { success: true, status };
    }

    if (provision) {
      emitStage('provision', `Provisioning ${APP_NAME}-managed agent stack…`);
      await ensureSovereignProjectProvisioned({
        onProgress: emitProgress,
        beforeReplace: stopBoundaryContainersForUpgrade,
      });
    }

    const { root, error: rootError } = tryResolveAssistantRoot();
    if (!root) {
      // Without provisioning, a missing stack is one to install on its host.
      const error = provision || !managed ? rootError : STACK_CAPABILITY_MISSING_TEXT.provision;
      setLifecycle(errorSnapshot(error));
      return {
        success: false,
        status: buildAssistantStackStatus({ ready: false, lastError: error }),
        error,
      };
    }

    const dataRoot = resolveAssistantDataRoot(root);
    const workspaceRoot = resolveAssistantWorkspaceRoot();
    await ensureAssistantWorkspaceDir(workspaceRoot);

    if (managed) await settleInterruptedAddonUpdate(root);
    if (!isHostSetupComplete() && provision) await runFirstHostSetup(root, workspaceRoot, managed);

    // Earlier Boundary versions wrote the real key into .env. The proxy now gets it through
    // its admin API, so a proxy created from an old .env must be recreated to drop it.
    const proxyHasStaleKey = managed && (await clearLlmKeysFromProjectEnv(stackFilesAt(root), projectEnvAt(root)));

    // Host folders in the overlay the coming `up` reads; null when there's no overlay.
    let overlayHostPaths: string[] | null = null;
    let overlayChanged = false;
    if (managed) {
      // Wait out any queued remount, then keep remounts off until `up` is done with the overlay.
      releaseRemounts = await holdFolderRemounts();
      const overlay = await writeProjectMountOverlay(root);
      overlayHostPaths = overlay.hostPaths;
      overlayChanged = overlay.changed;
      if (await ensureHermesWorkerKey(root)) {
        emitProgress('Created a new SSH key for the tool worker.');
      }
    }

    const openCodeConfigFile = await prepareDataDirs(root, dataRoot);
    const { ports, isolationMode } = await chooseAndStorePorts(root, managed);
    await migrateStackEnv(root, managed, { openCodeConfigFile, workspaceRoot });
    refreshProjectIndexesInBackground();

    if (await isAssistantStackReady()) {
      return await finishOnHealthyStack(root, { proxyHasStaleKey, openCodeConfigFile, workspaceRoot, overlayChanged });
    }

    const startMessage =
      isolationMode === 'offset-ports'
        ? `Starting assistant services on offset ports (API ${ports.apiServer})…`
        : `Starting assistant services (${BOUNDARY_ASSISTANT_COMPOSE_PROFILES.join(', ')})…`;

    await prepareForUp(dataRoot, managed);

    const buildDue = managed && needsImageBuild();

    currentStartTimer()?.setKind(await startKindBeforeUp());
    currentStartTimer()?.reach('prepared');
    emitStage('compose', startMessage);
    // Read before `up`, so a folder granted during the health wait still waits for a restart.
    const codingRoots = currentCodingRoots();
    const composePaths = { openCodeConfigFile, workspaceRoot };
    const unfinishedUpdate = buildDue && !(await buildLocalImages(composePaths));
    try {
      await composeUp({ ...composePaths, buildDue, retryPulls: !unfinishedUpdate });
      emitStage('health', 'Waiting for Hermes health check…');
      await waitUntilAssistantHealthy(ports);
    } catch (error) {
      if (!unfinishedUpdate) throw error;
      throw new Error(`${UNFINISHED_UPDATE_NOTE}\n\n${errorText(error)}`, { cause: error });
    }
    await recordStartedStack({ overlayHostPaths, codingRoots });

    const baseServices = await currentOrSeededServices();
    setLifecycle(readySnapshot('Assistant stack is ready.', baseServices));

    const status = buildAssistantStackStatus({ ready: true });
    return { success: true, status };
  } catch (error) {
    return failStart(error);
  } finally {
    releaseRemounts?.();
  }
}

/**
 * Puts the earlier add-on image back when an update was cut off after writing the new one. A
 * failure is logged and the start goes on: `up` then tries the new image.
 */
async function settleInterruptedAddonUpdate(root: string): Promise<void> {
  try {
    if (await settlePendingAddonUpdate(root, stackFilesAt(root), projectEnvAt(root))) {
      persistDebugLog('assistant-stack', 'interrupted add-on update put back');
    }
  } catch (error) {
    persistDebugLog('assistant-stack', 'interrupted add-on update not put back', { error: errorText(error).slice(0, 300) });
  }
}

/**
 * First run on a host Boundary provisions: the stack's setup.sh, then the terminal backend, image
 * pins and the connected model written into the project `.env`.
 */
async function runFirstHostSetup(root: string, workspaceRoot: string, managed: boolean): Promise<void> {
  const runtime = await getContainerRuntime();
  const setupEnv: NodeJS.ProcessEnv = {
    ...runtime.env,
    ...(process.env.BOUNDARY_EMULATE_NO_DOCKER === '1'
      ? { BOUNDARY_EMULATE_NO_DOCKER: '1' }
      : {}),
  };
  emitStage(
    'hostSetup',
    'Running sovereign-agent-stack setup.sh (secrets, data/, profiles)…'
  );
  persistDebugLog('assistant-stack', 'about to runSovereignSetup', {
    root,
    hostSetupComplete: false,
    managed,
  });
  await runSovereignSetup({
    projectRoot: root,
    workspaceRoot,
    onProgress: emitProgress,
    env: setupEnv,
    runScript: stackCommandsAt(root).runScript,
  });
  await pinTerminalBackendInProjectEnv(stackFilesAt(root), projectEnvAt(root));
  const kept = await pinsToKeep(stackFilesAt(root), root);
  if (await syncStackImagePins(stackFilesAt(root), projectEnvAt(root), kept)) {
    emitProgress('Moved the agent stack’s image pins to this version.');
  }
  if (kept.size > 0) persistDebugLog('assistant-stack', 'newer add-on versions kept', { keys: [...kept.keys()] });
  // After the pin sync (stackUpgradeHooks.ts says why), before setup counts as done, so a hook
  // that fails runs again with setup.sh on the next start.
  const commands = stackCommandsAt(root);
  await runPendingLocalUpgrade({
    pending: pendingStackUpgrade,
    hasUpgradeScript: () => stackFilesAt(root).exists('stack', 'scripts/upgrade.sh'),
    runScript: commands.runScript,
    scriptEnv: () => commands.scriptEnv([]),
    keptPins: new Set(kept.keys()),
    finish: finishStackUpgrade,
    saveResult: writeStackUpgradeResult,
    log: (message, details) => persistDebugLog('assistant-stack', message, details),
    onProgress: emitProgress,
  });
  await markHostSetupComplete();
  const llmForEnv = await getLlmConnection();
  if (llmForEnv?.endpointUrl && llmForEnv.apiKey && llmForEnv.modelId) {
    emitProgress(`Writing ${APP_NAME} LLM settings into project .env…`);
    await applyLlmConnectionToProjectFiles(stackFilesAt(root), projectEnvAt(root), llmForEnv);
  }
}

/**
 * Writes the project mount overlay the coming `up` reads, and its mount points. Returns the host
 * folders it mounts. A file written by an older Boundary may restate mounts this stack no longer
 * has, so it is always rewritten.
 */
async function writeProjectMountOverlay(root: string): Promise<{ hostPaths: string[]; changed: boolean }> {
  const projects = listStoredHermesProjects();
  const { changed } = await rewriteHermesProjectsOverlay(projects);
  const files = stackFilesAt(root);
  await ensureProjectMountPoints(projects, files);
  // A moved project's empty library placeholder would be listed again as a project (ADR 0080 §8).
  for (const project of projects) {
    if (project.legacyContainerPath) await removeProjectMountPoint(project.legacyContainerPath, project.id, files);
  }
  return {
    hostPaths: projects.filter((project) => project.kind === 'host-folder').map((project) => project.hostPath),
    changed,
  };
}

/**
 * Rewrite stale generated project indexes while the stack starts, as the stack's own
 * `scripts/up.sh` does before its start. Not awaited: a stale index never holds up a start.
 * Imported on use, since hermesProjectSources reaches back into AssistantStackService.
 */
function refreshProjectIndexesInBackground(): void {
  void import('./hermes/hermesProjectSources')
    .then(({ refreshStaleProjectIndexes }) => refreshStaleProjectIndexes())
    .then((counts) => persistDebugLog('assistant-stack', 'project indexes on start', counts))
    .catch((error: unknown) =>
      persistDebugLog('assistant-stack', 'project index refresh failed', { error: errorName(error) })
    );
}

/** The data folders, add-on mount sources and OpenCode config. Returns the config file. */
async function prepareDataDirs(root: string, dataRoot: string): Promise<string> {
  emitProgress(`Preparing ${APP_NAME} assistant data directory…`);
  await ensureAssistantDataDirs(dataRoot);
  await ensureAddonMountSources(resolveAssistantUserContentRoot(root));
  await ensureHermesWebuiSyncToInsights(stackFilesAt(root));
  return ensureOpenCodeConfigFile(root, dataRoot);
}

/** Picks the host ports (the stored ones after setup), stores them, and pins them in `.env`. */
async function chooseAndStorePorts(
  root: string,
  managed: boolean
): Promise<Awaited<ReturnType<typeof resolveAssistantPorts>>> {
  const chosen = await resolveAssistantPorts({ preferStored: isAssistantStackSetupComplete() });
  setStoredAssistantPorts(chosen.ports, chosen.isolationMode, chosen.portOffset);
  if (managed) await pinHostPortsInProjectEnv(stackFilesAt(root), chosen.ports);
  return chosen;
}

/** The one-time `.env` moves and cleanups, each a no-op once done. */
async function migrateStackEnv(
  root: string,
  managed: boolean,
  paths: { openCodeConfigFile: string; workspaceRoot: string }
): Promise<void> {
  if (isLightragSettingUnset()) await removeLightragLeftovers(paths);
  if (managed) await moveBuiltinSwitches(root);
  if (managed) await moveTwentyFlags(root);
  if (managed) await stripStackEnvInlineComments(root);
}

/**
 * The stack already answers: recreate the proxy if it still has a key from an old `.env`, then
 * report ready without running `up`.
 */
async function finishOnHealthyStack(
  root: string,
  options: { proxyHasStaleKey: boolean; openCodeConfigFile: string; workspaceRoot: string; overlayChanged: boolean }
): Promise<EnsureAssistantStackResult> {
  if (options.proxyHasStaleKey) {
    emitProgress('Recreating the model proxy without the key in its environment…');
    await runBoundaryCompose(
      [...(await boundaryComposeProfileArgs()), 'up', '-d', '--no-deps', 'llm-proxy'],
      { timeout: 120_000, openCodeConfigFile: options.openCodeConfigFile, workspaceRoot: options.workspaceRoot }
    );
  }
  emitProgress('Assistant stack already healthy.');
  // Re-assert WebUI → state.db projection for already-running stacks.
  await ensureHermesWebuiSyncToInsights(stackFilesAt(root));
  setLifecycle(readySnapshot('Assistant stack already healthy.', await seedReadyServices()));
  startFolderContainersInBackground();
  if (options.overlayChanged) {
    // The running containers still have the old project binds, for instance after folder
    // projects moved to their own path (ADR 0080 §8). Queued behind the start's hold on
    // remounts; imported on use, since hermesProjects reaches back into AssistantStackService.
    persistDebugLog('assistant-stack', 'project overlay changed on a running stack; recreating Hermes');
    void import('./hermes/hermesProjects')
      .then(({ syncOverlayAndRecreate }) => syncOverlayAndRecreate({ mountLabel: 'project folders' }))
      .then((result) => {
        // Not its error text, which can quote compose output and folder paths.
        if (!result.success) persistDebugLog('assistant-stack', 'project remount failed');
      })
      .catch((error: unknown) => persistDebugLog('assistant-stack', 'project remount failed', errorIdentity(error)));
  }
  return { success: true, status: buildAssistantStackStatus({ ready: true }) };
}

/** The steps that must run right before `up`. */
async function prepareForUp(dataRoot: string, managed: boolean): Promise<void> {
  // Add-ons whose compose files bind-mount host folders create them here; a rejection fails
  // the start with its message instead of Podman's missing-bind-source error.
  await runBeforeStackUp();

  await prepareHermesHome(dataRoot);

  // Stub profile dirs (e.g. only memories/) make hermes-api-bootstrap skip
  // --clone and then exit 1 on set_yaml_list. Clean again immediately before up, on
  // Boundary's own install only, as prepareHermesHome does.
  if (managed) await removeIncompleteHermesProfiles(dataRoot);
}

interface ComposePaths {
  openCodeConfigFile: string;
  workspaceRoot: string;
}

/**
 * After a pin change, rebuilds the stack's local images once (stack CHANGELOG upgrade steps).
 * Unchanged images come from the build cache, but BuildKit still asks the registry about their
 * base images. Its own step, not `up --build`, so a finished build is recorded even when the
 * start then fails, and the next start doesn't need the internet for it again.
 *
 * Resolves false when the registry can't be reached. `up` then runs the images already here and
 * the build stays owed; an image that is missing makes `up` fail with the registry's error.
 */
async function buildLocalImages(paths: ComposePaths): Promise<boolean> {
  emitProgress('Building the agent stack’s local images for this version…');
  try {
    await withPullRetry(
      async () =>
        runBoundaryComposeWithProgress([...(await boundaryComposeProfileArgs()), 'build'], {
          ...paths,
          timeout: ASSISTANT_STACK_BUILD_UP_TIMEOUT_MS,
        }),
      reportPullRetry
    );
  } catch (error) {
    if (!isTransientPullError(error)) throw error;
    persistDebugLog('assistant-stack', 'image build put off: registry not reachable', {
      error: errorText(error).slice(-300),
    });
    emitProgress('Couldn’t reach the internet to finish updating. Starting with the versions already here…');
    return false;
  }
  await markImagesBuilt();
  return true;
}

/**
 * `compose up -d` with progress. Retried once on a stale network, and with `retryPulls` up to
 * twice when an image download drops (pullRetry.ts). When the engine has no network addresses
 * left, the error names the projects holding unused networks (addressPools.ts).
 */
async function composeUp(
  options: ComposePaths & {
    /** A first install or pin change, whose `up` also pulls every new image. */
    buildDue: boolean;
    retryPulls: boolean;
  }
): Promise<void> {
  const { buildDue, retryPulls, openCodeConfigFile, workspaceRoot } = options;
  // An upgrade hook asked for `reload_hermes`: both bootstraps run in full on this `up`
  // (docker-compose.yml passes HERMES_BOOTSTRAP_FORCE to each), and hermes is new after a pin
  // move, so its overlays apply.
  const forceBootstrap = needsHermesBootstrapForce();
  const up = async (extraArgs: string[]) =>
    runBoundaryComposeWithProgress(
      [...(await boundaryComposeProfileArgs()), 'up', '-d', ...extraArgs],
      {
        timeout: buildDue ? ASSISTANT_STACK_BUILD_UP_TIMEOUT_MS : ASSISTANT_STACK_UP_TIMEOUT_MS,
        openCodeConfigFile,
        workspaceRoot,
        ...(forceBootstrap ? { env: { HERMES_BOOTSTRAP_FORCE: '1' } } : {}),
      }
    );
  try {
    await upWithRetries(up, retryPulls);
  } catch (error) {
    if (!isAddressPoolsExhausted(error)) throw error;
    const projects = await listUnusedNetworkProjects(
      await getContainerRuntime(),
      runCli,
      BOUNDARY_ASSISTANT_PROJECT_NAME
    );
    persistDebugLog('assistant-stack', 'address pools exhausted', { unusedNetworkProjects: projects });
    throw withUnusedNetworkProjects(error, projects);
  }
}

/** `up`, retried once on a stale network and, with `retryPulls`, when an image download drops. */
async function upWithRetries(up: (extraArgs: string[]) => Promise<unknown>, retryPulls: boolean): Promise<void> {
  const run = () =>
    upWithStaleNetworkRetry(up, () => {
      persistDebugLog('assistant-stack', 'stale network: recreating containers', {});
      emitProgress('Reconnecting containers to the stack’s network…');
    });
  await (retryPulls ? withPullRetry(run, reportPullRetry) : run());
}

function reportPullRetry(error: unknown, attempt: number, delayMs: number): void {
  persistDebugLog('assistant-stack', 'image download interrupted: retrying', {
    attempt,
    delayMs,
    error: errorText(error).slice(-300),
  });
  emitProgress(`Download interrupted. Trying again in ${Math.round(delayMs / 1000)} seconds…`);
}

/** After a healthy `up`: tell Hermes listeners, and record what the containers now hold. */
async function recordStartedStack(options: {
  overlayHostPaths: string[] | null;
  /** The coding roots `up` was given. */
  codingRoots: readonly string[];
}): Promise<void> {
  // After the health wait, unlike the recreates: the 'start' listener runs `vault.sh up-hook`
  // first, which asks the running gateway to reload its plugins.
  notifyHermesReplaced('start');
  // `up` recreates hermes and opencode-mcp whenever their coding variables changed.
  recordHermesCodingRoots(options.codingRoots);
  if (options.overlayHostPaths) recordMountedProjectFolders(options.overlayHostPaths);
  recordAppliedCodingAliases(currentCodingPathAliases());
  startFolderContainersInBackground();
  await clearHermesBootstrapForce();
  finishStartTimer();
}

/** A start that threw: log it, mark unfinished cards failed, and return the error. */
function failStart(error: unknown): EnsureAssistantStackResult {
  const message = errorText(error);
  const errorKind =
    error instanceof RemoteStackError
      ? ('remote' as const)
      : error instanceof ContainerRuntimeUnavailableError
        ? ('engine' as const)
        : undefined;
  persistDebugLog('assistant-stack', 'start-up failed', {
    stage: getAssistantStackLifecycle().stage,
    firstRun: isFirstRunStart(),
    errorKind: errorKind ?? null,
    error: message.slice(0, 500),
  });
  setLifecycle(
    errorSnapshot(message, {
      errorKind,
      services: getAssistantStackLifecycle().services.map((s) =>
        s.state === 'done' ? s : { ...s, state: 'error' as const, phase: 'failed' as const, statusText: 'Failed' }
      ),
    })
  );
  return {
    success: false,
    status: buildAssistantStackStatus({ ready: false, lastError: message }),
    error: message,
  };
}

/**
 * Boundary's old n8n and LightRAG switches, carried into the managed stack's `.env` once, where
 * `addon.sh` and the bootstraps read them. A failure is logged and tried on the next start.
 */
async function moveBuiltinSwitches(root: string): Promise<void> {
  try {
    const written = await moveBuiltinSwitchesToEnv(stackFilesAt(root), root, {
      stored: () => ({ n8n: isN8nEnabled(), lightrag: isLightragEnabled() }),
      moved: builtinSwitchesMoved,
      markMoved: markBuiltinSwitchesMoved,
    });
    if (Object.keys(written).length > 0) persistDebugLog('assistant-stack', 'built-in add-on flags written', written);
  } catch (error) {
    persistDebugLog('assistant-stack', 'built-in add-on flags not written', {
      error: errorName(error),
    });
  }
}

/**
 * Twenty's flags, carried into the managed stack's `.env` once from Boundary's installed list,
 * which decided them on each compose call before. A failure is logged and tried on the next start.
 */
async function moveTwentyFlags(root: string): Promise<void> {
  try {
    const written = await moveTwentyFlagsToEnv(stackFilesAt(root), root, {
      installed: (r) => getInstalledAddons(r).includes('twenty'),
      moved: twentyFlagsMoved,
      markMoved: markTwentyFlagsMoved,
    });
    if (Object.keys(written).length > 0) persistDebugLog('assistant-stack', 'twenty flags written', written);
  } catch (error) {
    persistDebugLog('assistant-stack', 'twenty flags not written', {
      error: errorName(error),
    });
  }
}

/**
 * Drops the trailing comments a `.env` made from the stack's pre-v0.3.17 example still carries on
 * five keys (`STACK_INLINE_COMMENT_KEYS`), the step the stack's own v0.3.17 upgrade hook takes.
 * Leaves the file alone when no such line is left. A failure is logged and tried on the next start.
 */
async function stripStackEnvInlineComments(root: string): Promise<void> {
  try {
    const files = stackFilesAt(root);
    const contents = await files.readText('stack', '.env');
    if (contents === null) return;
    const next = stripInlineEnvComments(contents, STACK_INLINE_COMMENT_KEYS);
    if (next === contents) return;
    await files.writeText('stack', '.env', next);
    const keys = STACK_INLINE_COMMENT_KEYS.filter(
      (key) => stripInlineEnvComments(contents, [key]) !== contents
    );
    persistDebugLog('assistant-stack', '.env inline comments removed', { keys });
  } catch (error) {
    persistDebugLog('assistant-stack', '.env inline comments not removed', {
      error: errorName(error),
    });
  }
}

/** `rm -sf` of the `rag` services. Naming the profile lets Compose find them while it is off. */
async function lightragRemoveArgs(): Promise<string[]> {
  return [
    ...(await boundaryComposeProfileArgs()),
    '--profile',
    LIGHTRAG_COMPOSE_PROFILE,
    'rm',
    '-sf',
    ...LIGHTRAG_COMPOSE_SERVICES,
  ];
}

/**
 * Boundaries before the LightRAG switch always started `rag`, and `up` and `stop` without the
 * profile leave its containers running. On the first start with no setting, remove them and
 * record LightRAG as off. A failed removal is logged and tried again on the next start.
 */
async function removeLightragLeftovers(options: {
  openCodeConfigFile: string;
  workspaceRoot: string;
}): Promise<void> {
  try {
    await runBoundaryCompose(await lightragRemoveArgs(), {
      timeout: ASSISTANT_STACK_DOWN_TIMEOUT_MS,
      ...options,
    });
    setLightragEnabled(false);
    persistDebugLog('assistant-stack', 'lightrag leftovers removed', {});
  } catch (error) {
    const message = errorText(error);
    persistDebugLog('assistant-stack', 'lightrag leftovers removal failed', { error: message });
  }
}

export const startTestHooks = {
  getEnsureRunningPromise: (): Promise<EnsureAssistantStackResult> | null => ensureRunningPromise,
  reset(): void {
    ensureRunningPromise = null;
  },
};
