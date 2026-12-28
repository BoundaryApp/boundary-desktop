import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { shell } from 'electron';
import type {
  HermesCompletePathPayload,
  HermesCompletePathResult,
} from '../../../../shared/types/hermesChat';
import type {
  HermesProjectChangeFolderPayload,
  HermesProjectCreateEmptyPayload,
  HermesProjectCreateHostPayload,
  HermesProjectPatchPayload,
  HermesProjectRecord,
  HermesProjectResult,
  HermesProjectSelectPayload,
  HermesProjectsListResult,
} from '../../../../shared/types/hermesProjectTypes';
import type {
  ChatInferenceProvider,
  ProjectInferencePin,
} from '../../../../shared/types/inference';
import type { FirstRunFolder } from '../../../../shared/types/setupProgress';
import { getSlotLlmConnection } from '../../onboarding/OpenAiOnboardingStore';
import { keepChainFallbacks } from '../../inference/appInferenceChoice';
import { isVisibleChatProvider } from '../../../../shared/inferenceDisplay';
import { getProjectEnv, recreateHermesForProjectMounts } from '../AssistantStackService';
import { resolveAssistantUserContentRoot } from '../assistantPaths';
import { resolveActiveAssistantRoot } from '../resolveAssistantRoot';
import { isLocalAssistantStackMode } from '../localStackMode';
import { THIS_HOST } from '../../../thisHost';
import { conversationProjectId } from './hermesChatProjects';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { listRunningTurns } from './hermesRunningTurns';
import {
  getActiveHermesProjectId,
  getStoredHermesProject,
  listStoredHermesProjects,
  removeStoredHermesProject,
  replaceStoredHermesProjects,
  setActiveHermesProjectId,
  upsertStoredHermesProject,
} from './hermesProjectStore';
import {
  containerPathForSlug,
  defaultProjectNameFromHostPath,
  ensureProjectMountPoints,
  folderProjectContainerPath,
  isLibraryContainerPath,
  removeProjectMountPoint,
  uniqueProjectSlug,
  writeHermesProjectsOverlay,
} from './hermesProjectsOverlay';
import { ensureFolderProjectRows } from './hermesFolderProjectRows';
import { syncProjectsFromGateway, type HermesProjectsListPayload } from './hermesProjectsMerge';
import {
  areProjectFoldersMounted,
  enqueueFolderRemount,
  isFolderRemountBusy,
  recordMountedProjectFolders,
} from './projectMountState';
import { createProjectCreateRuns, type ProjectCreateRuns } from './projectCreateRuns';
import type { ProjectCreateRunDeps, ProjectCreateRunInput } from './projectCreateRunKind';
import { getRunJournal } from '../../runs/runJournal';
import { stackLocationScope } from '../stackLocationScope';
import { getAssistantStackLifecycle, onAssistantStackLifecycle } from '../stackLifecycle';
import { broadcast } from '../../windows';
import { persistDebugLog } from '../../../persistDebugLog';
import { samePath } from '../../hostPaths';
import {
  codingFoldersBusy,
  finishProjectFolderGrant,
  isCodingMounted,
  projectFolderCodingRefusal,
  scheduleCodingRemount,
} from '../coding/codingGrants';
import { persistFolderStackEnv } from '../coding/codingMounts';
import { pickPaths } from '../../openDialog';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { stackCapabilityRefusal } from '../../stackHost/capabilities';
import { hostFolderProject } from './hostFolderProject';
import { errorIdentity, errorText } from '../../../../shared/utils/errorText';
import type { IpcOutcome, IpcResult } from '../../../../shared/ipc/result';

let connecting = false;

function formatMountError(hostPath: string, raw: string): string {
  if (/file sharing|shared paths|virtiofs|permission denied|not allowed/i.test(raw)) {
    return (
      `Could not share ${hostPath} with the container runtime. ` +
      `Add this folder to Docker/Podman file sharing (or grant Full Disk Access), then try again. ` +
      `Files were not copied.`
    );
  }
  return raw;
}

/**
 * Boundary mounts host folders through its generated overlay, which a developer checkout's
 * compose files never read, so in local-stack mode a folder project would report success
 * without being mounted. Null when Boundary runs its own stack.
 */
function localStackHostFolderError(): string | null {
  const refusal = stackCapabilityRefusal('hostFolders');
  if (refusal) return refusal;
  if (!isLocalAssistantStackMode()) return null;
  return (
    `${APP_NAME} is running against a local agent stack, which doesn’t read ${APP_NAME}’s project ` +
    `folder mounts, so a folder from ${THIS_HOST} can’t be added as a project. Create an empty ` +
    `project instead, or switch back to ${APP_NAME}’s own agent stack.`
  );
}

function resolveDataRoot(): string {
  return resolveAssistantUserContentRoot(resolveActiveAssistantRoot());
}

/** The overlay from the stored projects. Only remount jobs call this, one at a time. */
async function writeStoredProjectsOverlay(extraRoots?: readonly string[]): Promise<void> {
  const projects = listStoredHermesProjects();
  await writeHermesProjectsOverlay(projects, extraRoots);
  // Only Boundary's own stack uses the generated overlay. In local-stack mode the data
  // root is the developer checkout, so leave it alone.
  if (!isLocalAssistantStackMode()) {
    await ensureProjectMountPoints(projects);
    // Project aliases follow the project list (change request 0003 R2).
    await persistFolderStackEnv(getProjectEnv());
  }
}

export interface ProjectRemountOptions {
  mountLabel?: string;
  /**
   * Store or `.env` changes to make when this remount's turn starts. Returns the context
   * roots for the overlay, or nothing to collect them from the stack `.env` and sources.
   */
  prepare?: () => readonly string[] | void | Promise<readonly string[] | void>;
  /** Undo `prepare` when the recreate fails, so the failing bind isn't kept (G09-7). */
  rollback?: () => void | Promise<void>;
  /** Recreate the coding agent too, for a folder that gets coding in the same change. */
  codingAgent?: boolean;
  /** Called when the containers are up and the health wait starts. */
  onHealthWait?: () => void;
}

async function undoProjectRemount(options: ProjectRemountOptions | undefined): Promise<void> {
  if (!options?.rollback) return;
  await options.rollback();
  try {
    await writeStoredProjectsOverlay();
  } catch {
    /* the next remount writes it again */
  }
}

async function remountProjectsNow(
  options: ProjectRemountOptions | undefined
): Promise<IpcResult> {
  let extraRoots: readonly string[] | undefined;
  try {
    extraRoots = (await options?.prepare?.()) || undefined;
    await writeStoredProjectsOverlay(extraRoots);
  } catch (error) {
    await undoProjectRemount(options);
    return { success: false, error: errorText(error) };
  }
  const projects = listStoredHermesProjects();
  const label =
    options?.mountLabel ??
    projects.find((p) => p.kind === 'host-folder')?.hostPath ??
    'the selected folder';
  connecting = true;
  try {
    const result = await recreateHermesForProjectMounts({
      codingAgent: options?.codingAgent,
      onHealthWait: options?.onHealthWait,
    });
    if (!result.success) {
      await undoProjectRemount(options);
      return {
        success: false,
        error: formatMountError(
          label,
          result.error ?? 'Failed to reconnect Hermes with the new folder mount.'
        ),
      };
    }
    // A local stack never gets the overlay, so its host folders aren't mounted.
    if (!isLocalAssistantStackMode()) {
      recordMountedProjectFolders(
        projects.filter((project) => project.kind === 'host-folder').map((project) => project.hostPath)
      );
    }
    return { success: true };
  } finally {
    connecting = false;
  }
}

/** Write the overlay and recreate Hermes, in the folder remount queue. */
export function syncOverlayAndRecreate(
  options?: ProjectRemountOptions
): Promise<IpcResult> {
  return enqueueFolderRemount(() => remountProjectsNow(options));
}

/** Rewrite the overlay with no recreate, after any remount that is already queued. */
function scheduleOverlayWrite(): Promise<IpcResult> {
  return enqueueFolderRemount(async () => {
    await writeHermesProjectsOverlay(listStoredHermesProjects());
    return { success: true };
  });
}

/**
 * Activate a project on the gateway without inventing a DB row via projects.create.
 * Library folders use fs: ids (or materialized UUIDs); set_active materializes lazily.
 * Sessions are not touched: each chat's turn sets its own folder (ADR 0024 §2).
 */
async function activateOnGateway(
  project: HermesProjectRecord
): Promise<{ hermesProjectId?: string | null; rpcAvailable: boolean }> {
  try {
    const gateway = getHermesGatewaySession();
    await gateway.ensureConnected();
    // A folder project at its own path has no `fs:` id; until its row exists there is nothing
    // to activate (ADR 0080 §3).
    const activateId =
      project.hermesProjectId ??
      (isLibraryContainerPath(project.containerPath) ? `fs:${project.containerPath}` : null);
    if (activateId) {
      await gateway.setActiveProject(activateId);
    }
    // Refresh id after possible materialize (fs: → UUID).
    try {
      const listed = await gateway.listProjects();
      const match =
        listed.projects.find((p) => p.id === activateId) ??
        listed.projects.find((p) => p.primaryPath === project.containerPath) ??
        (isLibraryContainerPath(project.containerPath)
          ? listed.projects.find((p) => p.slug === project.slug)
          : undefined);
      return {
        hermesProjectId: match?.id ?? activateId,
        rpcAvailable: true,
      };
    } catch {
      return { hermesProjectId: activateId, rpcAvailable: true };
    }
  } catch {
    return { rpcAvailable: false };
  }
}

/**
 * Give a folder project outside the library its Hermes row, or point the row at its folder
 * (ADR 0080 §3). Returns the stored record, which then carries the row's id. An unreachable
 * gateway is logged; the next project list tries again.
 */
async function ensureRowOnGateway(
  project: HermesProjectRecord,
  previousPath?: string
): Promise<HermesProjectRecord> {
  if (project.kind !== 'host-folder' || isLibraryContainerPath(project.containerPath)) return project;
  try {
    const gateway = getHermesGatewaySession();
    await gateway.ensureConnected();
    const listed = await gateway.listProjects();
    const previousPaths = new Map(previousPath ? [[project.id, previousPath]] : []);
    await ensureFolderProjectRows(gateway, listed.projects, [project], previousPaths);
  } catch (error) {
    persistDebugLog('projects', 'project row failed: gateway not reachable', { projectId: project.id, ...errorIdentity(error) });
  }
  return getStoredHermesProject(project.id) ?? project;
}

/**
 * Activate the project on the gateway, and store the gateway's id when it differs from the
 * record's (an `fs:` id materializes to a UUID on first activate).
 */
async function activateAndRecord(
  project: HermesProjectRecord
): Promise<{ hermesProjectId?: string | null; rpcAvailable: boolean }> {
  const rpc = await activateOnGateway(project);
  if (rpc.hermesProjectId && rpc.hermesProjectId !== project.hermesProjectId) {
    project.hermesProjectId = rpc.hermesProjectId;
    project.updatedAt = new Date().toISOString();
    upsertStoredHermesProject(project);
  }
  return rpc;
}

/**
 * Projects are folders bound from this computer, so a stack host without `hostFolders` (an SSH
 * host) has none to show. The store keeps this computer's projects for when the stack comes
 * back here, and the renderer shows the capability's sentence where the list would be.
 */
function projectsUnavailable(): boolean {
  return stackCapabilityRefusal('hostFolders') !== null;
}

export function listResult(extra?: Partial<HermesProjectsListResult>): HermesProjectsListResult {
  if (projectsUnavailable()) {
    return { success: true, projects: [], activeId: null, connecting: false };
  }
  return {
    success: true,
    projects: listStoredHermesProjects(),
    activeId: getActiveHermesProjectId(),
    connecting,
    rpcAvailable: extra?.rpcAvailable,
    ...extra,
  };
}

/** Same records, ignoring order: a merge that changes nothing writes nothing. */
function sameProjects(
  left: readonly HermesProjectRecord[],
  right: readonly HermesProjectRecord[]
): boolean {
  const key = (rows: readonly HermesProjectRecord[]) =>
    JSON.stringify([...rows].sort((a, b) => a.id.localeCompare(b.id)));
  return key(left) === key(right);
}

export async function listHermesProjects(): Promise<HermesProjectsListResult> {
  // No stack folder here to place library projects in, and nothing to merge them into.
  if (projectsUnavailable()) return listResult();
  const previousActiveId = getActiveHermesProjectId();
  const dataRoot = resolveDataRoot();

  let listed: HermesProjectsListPayload;
  try {
    const gateway = getHermesGatewaySession();
    await gateway.ensureConnected();
    listed = await gateway.listProjects();
    // Folder projects at their own path aren't in the library; give them rows first (ADR 0080 §3, §8).
    if ((await ensureFolderProjectRows(gateway, listed.projects)).changed) {
      listed = await gateway.listProjects();
    }
  } catch {
    // Offline / gateway down: keep store as-is (including host-folder mounts).
    return listResult({ rpcAvailable: false });
  }
  const stored = listStoredHermesProjects();
  const synced = syncProjectsFromGateway({
    stored,
    previousActiveId,
    gateway: {
      projects: listed.projects,
      activeId: listed.activeId,
    },
    dataRoot,
  });
  if (!sameProjects(stored, synced.projects)) {
    replaceStoredHermesProjects(synced.projects);
    // A failed write is the next remount's to retry; it says nothing about the gateway.
    void scheduleOverlayWrite();
  }
  if (synced.activeId !== previousActiveId) setActiveHermesProjectId(synced.activeId);
  return listResult({ rpcAvailable: true });
}

export async function pickHermesProjectFolder(): Promise<
  IpcResult<{ hostPath?: string; canceled?: boolean }>
> {
  const picked = await pickPaths(null, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Choose project folder',
    message: `Select a folder on ${THIS_HOST} for the assistant to work in`,
  });
  if (!picked) return { success: false, canceled: true };
  return { success: true, hostPath: picked[0] };
}

function hostFolderRecord(
  hostPath: string,
  name?: string,
  inference?: ProjectInferencePin,
  coding = false,
  id: string = randomUUID()
): HermesProjectRecord {
  const projectName = (name?.trim() || defaultProjectNameFromHostPath(hostPath)).trim();
  const slug = uniqueProjectSlug(projectName, listStoredHermesProjects());
  const now = new Date().toISOString();
  const containerPath = folderProjectContainerPath(hostPath, slug);
  return {
    id,
    name: projectName,
    hostPath,
    containerPath,
    slug,
    kind: 'host-folder',
    // The library discovers a folder bound under /opt/projects; one at its own path gets a row
    // once it is mounted (ADR 0080 §3).
    hermesProjectId: isLibraryContainerPath(containerPath) ? `fs:${containerPath}` : null,
    inference: inference ?? { mode: 'inherit' },
    ...(coding ? { codingEnabled: true } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

/** Resolves after `ms`, or rejects when `signal` aborts. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The remount of a folder create: the record (a stored one keeps its slug), the active project,
 * the overlay and the recreate, in the remount queue. A failed recreate takes the record out and
 * puts `previousActiveId` back only while the active project is still this one, unless quit has
 * suspended the create host.
 */
async function mountFolderProject(
  input: ProjectCreateRunInput,
  hooks: { onTurn(): void; onHealthWait(): void; suspended(): boolean }
): Promise<IpcOutcome<{ slug: string }>> {
  // The record is made when the remount's turn starts, so its slug sees projects saved by
  // remounts queued ahead of it.
  let project: HermesProjectRecord | null = null;
  const mount = await syncOverlayAndRecreate({
    mountLabel: input.hostPath,
    codingAgent: input.codingAgent,
    prepare: () => {
      hooks.onTurn();
      project =
        getStoredHermesProject(input.projectId) ??
        hostFolderRecord(input.hostPath, input.name, input.inference, input.coding, input.projectId);
      upsertStoredHermesProject(project);
      setActiveHermesProjectId(project.id);
    },
    onHealthWait: hooks.onHealthWait,
    rollback: () => {
      // A recreate the quit's stack stop broke: the run resumes, and the next launch's hold-back drops the record.
      if (!project || hooks.suspended()) return;
      removeStoredHermesProject(project.id);
      if (getActiveHermesProjectId() === project.id) setActiveHermesProjectId(input.previousActiveId);
    },
  });
  const stored: HermesProjectRecord | null = project;
  if (!mount.success || !stored) {
    const error = mount.error ?? 'failed';
    if (input.coding && stored && !hooks.suspended()) await finishProjectFolderGrant(stored, error);
    return { success: false, error };
  }
  return { success: true, slug: stored.slug };
}

/** `rpcAvailable` of the last gateway activation, by project id, for the create call that waits on it. */
const openRpc = new Map<string, boolean | undefined>();

const projectCreateDeps: Omit<ProjectCreateRunDeps, 'report' | 'suspended'> = {
  codingBusy: async () => (await codingFoldersBusy()).busy,
  queueBusy: isFolderRemountBusy,
  sleep: abortableSleep,
  mount: mountFolderProject,
  checkCoding: async (projectId) => {
    const project = getStoredHermesProject(projectId);
    return project ? finishProjectFolderGrant(project) : null;
  },
  open: async (projectId) => {
    try {
      const project = getStoredHermesProject(projectId);
      if (!project) return;
      const withRow = await ensureRowOnGateway(project);
      const rpc = await activateAndRecord(withRow);
      openRpc.set(projectId, rpc.rpcAvailable);
    } catch (error) {
      persistDebugLog('projects', 'open failed', { projectId, error: errorText(error) });
    }
  },
};

/**
 * Takes a create's record out of the store when its mount never finished, and puts the active
 * project back if the record was the active one. A record already gone is left alone.
 */
function dropProjectCreateRecord(projectId: string, previousActiveId: string | null): void {
  if (!getStoredHermesProject(projectId)) return;
  removeStoredHermesProject(projectId);
  if (getActiveHermesProjectId() === projectId) setActiveHermesProjectId(previousActiveId);
}

let projectCreateRuns: ProjectCreateRuns | null = null;

/** The app's folder project create host (ADR 0085): the shared journal, scoped to the stack location. */
export function getProjectCreateRuns(): ProjectCreateRuns {
  projectCreateRuns ??= createProjectCreateRuns({
    store: getRunJournal(),
    deps: projectCreateDeps,
    dropRecord: dropProjectCreateRecord,
    scope: () => `projects:${stackLocationScope()}`,
    stackReady: () => getAssistantStackLifecycle().phase === 'ready',
    onStackChange: onAssistantStackLifecycle,
    enqueueRemount: enqueueFolderRemount,
    emit: (event) => broadcast('hermes-projects:create-progress', event),
    log: (message, data) => persistDebugLog('projects', message, data),
  });
  return projectCreateRuns;
}

/** Test-only: the next call builds a new host over the current journal. */
export function resetProjectCreateRunsForTests(): void {
  projectCreateRuns = null;
  openRpc.clear();
}

export async function createHostFolderHermesProject(
  payload: HermesProjectCreateHostPayload
): Promise<HermesProjectResult> {
  const localStackError = localStackHostFolderError();
  if (localStackError) return { success: false, error: localStackError };

  const hostPath = path.resolve(payload.hostPath);
  if (!fs.existsSync(hostPath) || !fs.statSync(hostPath).isDirectory()) {
    return { success: false, error: `Folder not found: ${hostPath}` };
  }

  const coding = Boolean(payload.coding) && !isLocalAssistantStackMode();
  if (coding) {
    const refusal = projectFolderCodingRefusal(hostPath);
    if (refusal) return { success: false, error: refusal };
  }
  // The coding agent restarts only when no granted folder's mount already holds this one,
  // and only that restart stops a running coding task.
  const codingAgent = coding && !isCodingMounted(hostPath);
  if (codingAgent && !payload.whenCodingBusy) {
    const busy = await codingFoldersBusy();
    if (busy.busy) {
      return { ...listResult(), success: false, error: 'A coding task is running.', codingBusy: busy };
    }
  }

  const input: ProjectCreateRunInput = {
    projectId: randomUUID(),
    hostPath,
    ...(payload.name !== undefined ? { name: payload.name } : {}),
    ...(payload.inference ? { inference: payload.inference } : {}),
    coding,
    codingAgent,
    ...(payload.whenCodingBusy ? { whenCodingBusy: payload.whenCodingBusy } : {}),
    previousActiveId: getActiveHermesProjectId(),
    ...(payload.runId ? { requestId: payload.runId } : {}),
  };
  const outcome = await getProjectCreateRuns().create(input);
  if ('error' in outcome) {
    openRpc.delete(input.projectId);
    return { ...listResult(), success: false, error: outcome.error, ...(outcome.gaveUp ? { gaveUp: true } : {}) };
  }

  // A second create of the same folder joins the first run, so the project is the first one's.
  const project = getStoredHermesProject(outcome.projectId);
  const rpcAvailable = openRpc.get(outcome.projectId);
  openRpc.delete(outcome.projectId);
  if (!project) return { ...listResult(), success: false, error: 'The project was removed before it opened.' };
  return {
    ...listResult({ rpcAvailable }),
    project,
    activeId: project.id,
    ...(outcome.codingError ? { codingError: outcome.codingError } : {}),
  };
}

export async function createEmptyHermesProject(
  payload: HermesProjectCreateEmptyPayload
): Promise<HermesProjectResult> {
  const hostFoldersRefusal = stackCapabilityRefusal('hostFolders');
  if (hostFoldersRefusal) return { success: false, error: hostFoldersRefusal };
  const name = payload.name.trim();
  if (!name) {
    return { success: false, error: 'Name is required.' };
  }

  const dataRoot = resolveDataRoot();
  const existing = listStoredHermesProjects();
  const slug = uniqueProjectSlug(name, existing);
  const hostPath = path.join(dataRoot, 'projects', slug);
  await fs.promises.mkdir(hostPath, { recursive: true });

  const now = new Date().toISOString();
  const containerPath = containerPathForSlug(slug);
  const project: HermesProjectRecord = {
    id: randomUUID(),
    name,
    hostPath,
    containerPath,
    slug,
    kind: 'empty',
    hermesProjectId: `fs:${containerPath}`,
    inference: payload.inference ?? { mode: 'inherit' },
    createdAt: now,
    updatedAt: now,
  };

  upsertStoredHermesProject(project);
  setActiveHermesProjectId(project.id);

  // Empty projects live under the existing data/projects bind, which the overlay doesn't
  // list, so neither the overlay nor the containers change.

  // Do not projects.create — library mkdir is enough; set_active materializes.
  const rpc = await activateAndRecord(project);
  return { ...listResult({ rpcAvailable: rpc.rpcAvailable }), project, activeId: project.id };
}

/**
 * Save the setup flow's folder picks as projects before the stack is up, so the first
 * `compose up` mounts them (first-run spec, decision 4). Gateway registration waits for
 * {@link applyFirstRunHermesProjects}. A folder that is already a project is reused.
 */
export function stageHostFolderHermesProjects(
  hostPaths: readonly string[]
): HermesProjectRecord[] {
  return hostPaths.map((raw) => {
    const hostPath = path.resolve(raw);
    const existing = listStoredHermesProjects().find(
      (project) => project.kind === 'host-folder' && samePath(project.hostPath, hostPath)
    );
    if (existing) return existing;
    const project = hostFolderRecord(hostPath);
    upsertStoredHermesProject(project);
    return project;
  });
}

/**
 * Create the Folders step's projects once the stack is ready: at most one recreate (none when
 * the first `up` already mounted the folders), each project registered with the gateway, and
 * the first pick selected.
 */
export async function applyFirstRunHermesProjects(
  folders: readonly FirstRunFolder[]
): Promise<IpcResult<{ activeId: string | null }>> {
  const hostPaths = folders.flatMap((folder) =>
    folder.kind === 'host-folder' ? [folder.hostPath] : []
  );
  const localStackError = hostPaths.length > 0 ? localStackHostFolderError() : null;
  if (localStackError) {
    return { success: false, error: localStackError, activeId: getActiveHermesProjectId() };
  }
  const staged = stageHostFolderHermesProjects(hostPaths);
  if (hostPaths.length > 0 && !areProjectFoldersMounted(hostPaths)) {
    // A pick the recreate fails to mount comes out of the store, or every later `up`
    // would try to mount it again. Picks the running container has already stay.
    const unmounted = staged.filter((project) => !areProjectFoldersMounted([project.hostPath]));
    const mount = await syncOverlayAndRecreate({
      mountLabel: hostPaths.join(', '),
      rollback: () => {
        for (const project of unmounted) removeStoredHermesProject(project.id);
      },
    });
    if (!mount.success) {
      return { success: false, error: mount.error, activeId: getActiveHermesProjectId() };
    }
  }

  const ordered: HermesProjectRecord[] = [];
  let stagedIndex = 0;
  for (const folder of folders) {
    if (folder.kind === 'host-folder') {
      ordered.push(staged[stagedIndex++]);
      continue;
    }
    const created = await createEmptyHermesProject({ name: folder.name });
    if (!created.success || !created.project) {
      return {
        success: false,
        error: created.error ?? `Could not create ${folder.name}.`,
        activeId: getActiveHermesProjectId(),
      };
    }
    ordered.push(created.project);
  }
  if (ordered.length === 0) return { success: true, activeId: getActiveHermesProjectId() };

  // The first pick goes last, so it ends up as the gateway's active project too.
  for (const project of [...ordered.slice(1), ordered[0]]) {
    await activateAndRecord(project);
  }
  setActiveHermesProjectId(ordered[0].id);
  return { success: true, activeId: ordered[0].id };
}

export async function selectHermesProject(
  payload: HermesProjectSelectPayload
): Promise<HermesProjectResult> {
  // The rail's project only: no chat's folder changes here (ADR 0024 §3).
  const { projectId } = payload;
  setActiveHermesProjectId(projectId);

  if (!projectId) {
    try {
      const gateway = getHermesGatewaySession();
      await gateway.setActiveProject(null);
    } catch {
      /* optional */
    }
    return listResult();
  }

  const project = getStoredHermesProject(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  // Bump recency so the picker lists last-used first.
  project.updatedAt = new Date().toISOString();
  upsertStoredHermesProject(project);

  const rpc = await activateAndRecord(project);
  return { ...listResult({ rpcAvailable: rpc.rpcAvailable }), project, activeId: project.id };
}

/** The pin's privacy settings, carried wherever the pin is rebuilt. */
function privacyFields(
  pin: ProjectInferencePin
): Pick<ProjectInferencePin, 'privacyLocalOnly' | 'allowConfidentialLevelB'> {
  return {
    ...(pin.privacyLocalOnly !== undefined ? { privacyLocalOnly: pin.privacyLocalOnly } : {}),
    ...(pin.allowConfidentialLevelB !== undefined ? { allowConfidentialLevelB: pin.allowConfidentialLevelB } : {}),
  };
}

async function normalizeProjectInference(
  pin: ProjectInferencePin
): Promise<{ ok: true; inference: ProjectInferencePin } | { ok: false; error: string }> {
  if (pin.mode === 'inherit') {
    return {
      ok: true,
      inference: {
        mode: 'inherit',
        ...privacyFields(pin),
      },
    };
  }
  if (!isVisibleChatProvider(pin.mode)) {
    return { ok: false, error: 'Invalid inference mode.' };
  }
  const connection = await getSlotLlmConnection(pin.mode);
  if (!connection) {
    return { ok: false, error: 'That provider is not connected.' };
  }
  const modelId = (pin.modelId?.trim() || connection.modelId).trim();
  if (!modelId) {
    return { ok: false, error: 'Model is required when pinning a provider.' };
  }
  const kept = await keepChainFallbacks({ slot: pin.mode, modelId }, pin.fallbacks ?? []);
  if (kept.ok === false) return { ok: false, error: kept.error };
  return {
    ok: true,
    inference: {
      mode: pin.mode,
      modelId,
      ...privacyFields(pin),
      ...(kept.fallbacks.length ? { fallbacks: kept.fallbacks } : {}),
    },
  };
}

/** True while a reply runs in one of the project's chats. */
export function projectTurnRunning(projectId: string): boolean {
  return listRunningTurns().some((turn) =>
    turn.sessionIds.some((id) => conversationProjectId(id) === projectId)
  );
}

/**
 * Patch project inference pin. Does not remount or restart Hermes.
 */
export async function patchHermesProject(
  payload: HermesProjectPatchPayload
): Promise<HermesProjectResult> {
  const project = getStoredHermesProject(payload.projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }
  const wasPrivate = project.inference?.privacyLocalOnly === true;
  // A pin change doesn't carry the setting, so leaving it out keeps it.
  const privacyLocalOnly = payload.inference.privacyLocalOnly ?? project.inference?.privacyLocalOnly;
  if (privacyLocalOnly === true && !wasPrivate && projectTurnRunning(project.id)) {
    return {
      ...listResult(),
      success: false,
      error: 'A reply in this project is still running. Turn on Private when it finishes.',
      project,
    };
  }
  // Allow level B belongs to a private project: leaving it out keeps it, and Private off clears it.
  const allowConfidentialLevelB =
    privacyLocalOnly === true
      ? (payload.inference.allowConfidentialLevelB ?? project.inference?.allowConfidentialLevelB)
      : undefined;
  const normalized = await normalizeProjectInference({
    ...payload.inference,
    privacyLocalOnly,
    allowConfidentialLevelB,
  });
  // `=== false`, not `!`: without strictNullChecks only the literal compare narrows.
  if (normalized.ok === false) {
    return { ...listResult(), success: false, error: normalized.error, project };
  }
  project.inference = normalized.inference;
  project.updatedAt = new Date().toISOString();
  upsertStoredHermesProject(project);
  return { ...listResult(), project };
}

/** Reset pins that named a disconnected visible provider to inherit. */
export function clearProjectInferenceForProvider(
  provider: ChatInferenceProvider
): void {
  const projects = listStoredHermesProjects();
  let changed = false;
  const next = projects.map((project) => {
    if (project.inference?.mode !== provider) return project;
    changed = true;
    return {
      ...project,
      inference: {
        mode: 'inherit' as const,
        ...privacyFields(project.inference),
      },
      updatedAt: new Date().toISOString(),
    };
  });
  if (changed) {
    replaceStoredHermesProjects(next);
  }
}

/** Point project pins for a provider at its newly saved model (see retargetSessionInferenceModel). */
export function retargetProjectInferenceModel(
  provider: ChatInferenceProvider,
  modelId: string
): void {
  const projects = listStoredHermesProjects();
  let changed = false;
  const next = projects.map((project) => {
    if (project.inference?.mode !== provider || project.inference.modelId === modelId) {
      return project;
    }
    changed = true;
    return {
      ...project,
      inference: { ...project.inference, modelId },
      updatedAt: new Date().toISOString(),
    };
  });
  if (changed) {
    replaceStoredHermesProjects(next);
  }
}

/**
 * A project that moved from its own path into the library is found by its `fs:` id again, and
 * its old row would stay in projects.list, since Hermes lists rows outside the library after
 * their folder is gone. Delete that row. A failure is logged and the change stands.
 */
async function deleteOwnPathRow(previous: HermesProjectRecord, project: HermesProjectRecord): Promise<void> {
  const id = previous.hermesProjectId;
  if (!id || id.startsWith('fs:')) return;
  if (isLibraryContainerPath(previous.containerPath) || !isLibraryContainerPath(project.containerPath)) return;
  try {
    await getHermesGatewaySession().deleteProject(id);
  } catch (error) {
    persistDebugLog('projects', 'change folder: projects.delete failed', { projectId: project.id, rowId: id, ...errorIdentity(error) });
  }
}

export async function changeHermesProjectFolder(
  payload: HermesProjectChangeFolderPayload
): Promise<HermesProjectResult> {
  const project = getStoredHermesProject(payload.projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }
  const localStackError = localStackHostFolderError();
  if (localStackError) return { success: false, error: localStackError };

  const hostPath = path.resolve(payload.hostPath);
  if (!fs.existsSync(hostPath) || !fs.statSync(hostPath).isDirectory()) {
    return { success: false, error: `Folder not found: ${hostPath}` };
  }

  let hadCoding = false;
  let previous: HermesProjectRecord | null = null;
  let previousActiveId: string | null = null;
  const mount = await syncOverlayAndRecreate({
    mountLabel: hostPath,
    prepare: () => {
      previous = getStoredHermesProject(project.id);
      if (!previous) throw new Error('Project not found.');
      previousActiveId = getActiveHermesProjectId();
      // Coding access was granted for the old folder; a new folder starts with it off (ADR 0028 §12).
      hadCoding = Boolean(previous.codingEnabled) && !samePath(previous.hostPath, hostPath);
      const containerPath = folderProjectContainerPath(hostPath, previous.slug);
      Object.assign(project, previous, {
        hostPath,
        containerPath,
        kind: 'host-folder',
        updatedAt: new Date().toISOString(),
      });
      // Old paths named the old folder, so they no longer map to this one (ADR 0080 §9).
      if (!samePath(previous.hostPath, hostPath)) delete project.legacyContainerPath;
      // A project moving into the library is found by its `fs:` id again.
      if (isLibraryContainerPath(containerPath) && containerPath !== previous.containerPath) {
        project.hermesProjectId = `fs:${containerPath}`;
      }
      if (hadCoding) project.codingEnabled = false;
      upsertStoredHermesProject(project);
      setActiveHermesProjectId(project.id);
    },
    rollback: () => {
      if (previous) upsertStoredHermesProject(previous);
      if (getActiveHermesProjectId() === project.id) setActiveHermesProjectId(previousActiveId);
    },
  });
  if (!mount.success) {
    return { success: false, error: mount.error };
  }
  if (hadCoding) {
    // Drop the old folder's mount from the coding agent.
    await scheduleCodingRemount();
  }
  const before: HermesProjectRecord | null = previous;
  if (before && before.containerPath !== project.containerPath) {
    // An empty placeholder left in the library would come back as a project.
    await removeProjectMountPoint(before.containerPath, before.id);
  }

  if (before) await deleteOwnPathRow(before, project);

  const withRow = await ensureRowOnGateway(project, before?.containerPath);
  const rpc = await activateAndRecord(withRow);
  return { ...listResult({ rpcAvailable: rpc.rpcAvailable }), project: withRow, activeId: withRow.id };
}

export async function revealHermesProjectInFinder(
  projectId: string
): Promise<IpcResult> {
  const { project, error: projectError } = hostFolderProject(projectId);
  if (!project) return { success: false, error: projectError };
  const error = await shell.openPath(project.hostPath);
  if (error) {
    return { success: false, error };
  }
  return { success: true };
}

export async function completeHermesPath(
  payload: HermesCompletePathPayload
): Promise<HermesCompletePathResult> {
  try {
    const gateway = getHermesGatewaySession();
    const items = await gateway.completePath({
      word: payload.word,
      cwd: payload.cwd,
      sessionId: payload.sessionId,
    });
    return { success: true, items };
  } catch (err) {
    return {
      success: false,
      items: [],
      error: errorText(err),
    };
  }
}
