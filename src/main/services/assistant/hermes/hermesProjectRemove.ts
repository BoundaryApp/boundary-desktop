import path from 'node:path';
import { shell } from 'electron';
import type {
  HermesProjectRecord,
  HermesProjectRemoveInspect,
  HermesProjectRemovePayload,
  HermesProjectRemoveResult,
} from '../../../../shared/types/hermesProjectTypes';
import { getStackFiles } from '../../stackHost/activeStack';
import { getProjectEnv } from '../AssistantStackService';
import { hasStackCapability } from '../../stackHost/capabilities';
import { deleteNeedsTypedName, gitFacts, walkFolder } from '../coding/codingFolderActions';
import { folderFacts } from '../coding/codingGrantRules';
import { readStackEnv } from '../stackEnv';
import { auditCodingChange, codingFoldersBusy } from '../coding/codingGrants';
import {
  collectContextExtraRoots,
  listedExtraSourcePaths,
  persistContextExtraRoots,
} from './hermesContextRoots';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { removeProjectMountPoint } from './hermesProjectsOverlay';
import { listResult, projectTurnRunning, syncOverlayAndRecreate } from './hermesProjects';
import {
  getActiveHermesProjectId,
  getStoredHermesProject,
  removeStoredHermesProject,
  setActiveHermesProjectId,
  upsertStoredHermesProject,
} from './hermesProjectStore';
import { splitColonPaths } from './projectSourcesModel';
import { samePath } from '../../hostPaths';
import { errorIdentity, errorText } from '../../../../shared/utils/errorText';
import { TRASH } from '../../../thisHost';
import { persistDebugLog } from '../../../persistDebugLog';

/** Removing a project (ADR 0067). */

const TURN_RUNNING_REFUSAL =
  'A reply in this project is still running. Remove it when the reply finishes.';

/** A remote host's folders are on the other machine, out of reach of the Trash (§8). */
export const REMOTE_HOST_REFUSAL =
  'Removing a project isn’t available while your agent runs on another computer.';

interface ProjectRemoveDeps {
  trash: (hostPath: string) => Promise<void>;
}

const defaultDeps: ProjectRemoveDeps = {
  trash: (hostPath) => shell.trashItem(hostPath),
};

let deps: ProjectRemoveDeps = defaultDeps;

export function setProjectRemoveDepsForTests(next: Partial<ProjectRemoveDeps> | null): void {
  deps = next ? { ...defaultDeps, ...next } : defaultDeps;
}

/** Why the project can't be removed now, or null. */
function refusalFor(project: HermesProjectRecord): string | null {
  if (!hasStackCapability('hostFolders')) return REMOTE_HOST_REFUSAL;
  if (projectTurnRunning(project.id)) return TURN_RUNNING_REFUSAL;
  return null;
}

/** Whether removing a Boundary-made project asks for its typed name (§3). */
async function madeProjectTypedName(project: HermesProjectRecord) {
  const git = await gitFacts(project.hostPath);
  return { git, requiresTypedName: deleteNeedsTypedName({ createdByBoundary: true, ...git }) };
}

function log(message: string, project: HermesProjectRecord, error?: unknown): void {
  persistDebugLog('projects', `remove: ${message}`, { projectId: project.id, ...errorIdentity(error) });
}

function fail(error: string, extra: Partial<HermesProjectRemoveResult> = {}): HermesProjectRemoveResult {
  return { ...listResult(), success: false, error, ...extra };
}

/**
 * Clear the gateway's active project when it was this one, then delete its database row.
 * Neither failure fails the removal. A library row whose folder is gone drops out of
 * `projects.list` (§2.5); a folder project's row outside the library outlives its folder
 * (ADR 0080), so `projects.delete` is what removes it, and a row left by a failed delete is
 * one no record matches, which the list merge leaves out.
 */
async function forgetOnGateway(project: HermesProjectRecord, wasActive: boolean): Promise<void> {
  let gateway: ReturnType<typeof getHermesGatewaySession>;
  try {
    gateway = getHermesGatewaySession();
    await gateway.ensureConnected();
  } catch (error) {
    log('gateway not reachable, projects.delete skipped', project, error);
    return;
  }
  if (wasActive) {
    try {
      await gateway.setActiveProject(null);
    } catch (error) {
      log('projects.set_active failed', project, error);
    }
  }
  const id = project.hermesProjectId;
  if (id && !id.startsWith('fs:')) {
    try {
      await gateway.deleteProject(id);
    } catch (error) {
      log('projects.delete failed', project, error);
    }
  }
}

/**
 * Forget folder projects and drop their binds, all in one Hermes restart. A failed restart puts
 * every record back.
 */
async function removeFolderProjects(
  projects: readonly HermesProjectRecord[],
  payload: Pick<HermesProjectRemovePayload, 'stopRunningTask'>
): Promise<HermesProjectRemoveResult> {
  const coding = projects.filter((project) => project.codingEnabled);
  if (coding.length > 0) {
    const busy = await codingFoldersBusy();
    if (busy.busy && !payload.stopRunningTask) {
      return fail('A coding task is running.', { busy });
    }
  }

  const drop = listedExtraSourcePaths(projects);
  const files = getStackFiles();
  let saved: HermesProjectRecord[] = [];
  let activeId: string | null = null;
  let previousRoots: string[] | null = null;
  const mount = await syncOverlayAndRecreate({
    mountLabel: projects.map((project) => project.hostPath).join(', '),
    // Dropping the record drops the folder from the coding mounts, so coding goes off in
    // this restart (§2.1).
    codingAgent: coding.length > 0,
    prepare: async () => {
      const stored = projects.map((project) => getStoredHermesProject(project.id));
      if (stored.some((project) => !project)) throw new Error('Project not found.');
      saved = stored.filter((project) => project !== null);
      const active = getActiveHermesProjectId();
      activeId = projects.some((project) => project.id === active) ? active : null;
      previousRoots = splitColonPaths((await readStackEnv(files, 'stack', '.env')).CONTEXT_EXTRA_ROOTS);
      for (const project of projects) removeStoredHermesProject(project.id);
      if (activeId) setActiveHermesProjectId(null);
      // A folder another project still lists keeps its mount.
      const stillListed = listedExtraSourcePaths();
      const ownOnly = drop.filter((item) => !stillListed.some((other) => samePath(other, item)));
      const roots = await collectContextExtraRoots({ drop: ownOnly, files });
      await persistContextExtraRoots(roots, getProjectEnv());
      return roots;
    },
    rollback: async () => {
      for (const project of saved) upsertStoredHermesProject(project);
      if (activeId) setActiveHermesProjectId(activeId);
      if (previousRoots) await persistContextExtraRoots(previousRoots, getProjectEnv());
    },
  });
  for (const project of coding) {
    auditCodingChange(
      'coding_revoke',
      { path: path.resolve(project.hostPath), projectId: project.id },
      'removed',
      mount.success ? undefined : (mount.error ?? 'failed')
    );
  }
  if (!mount.success) return fail(mount.error ?? 'Hermes didn’t restart.');

  for (const project of projects) {
    await removeProjectMountPoint(project.containerPath, project.id);
    if (project.legacyContainerPath) {
      await removeProjectMountPoint(project.legacyContainerPath, project.id);
    }
    await forgetOnGateway(project, activeId === project.id);
  }
  return { ...listResult(), removed: true };
}

/**
 * Move a Boundary-made project's folder to the Trash, then forget it (§3). The folder sits
 * inside the `projects` bind, so Hermes doesn't restart. A failed move changes nothing.
 */
async function removeMadeProject(
  project: HermesProjectRecord,
  payload: HermesProjectRemovePayload
): Promise<HermesProjectRemoveResult> {
  // A folder that's already gone has nothing to lose or move; the record is all that's left.
  const folderGone = !folderFacts(project.hostPath).isDirectory;
  if (folderGone) {
    log('folder already gone, forgetting the project', project);
  } else {
    // Recomputed here rather than trusted from the sheet.
    const { requiresTypedName } = await madeProjectTypedName(project);
    if (requiresTypedName && payload.confirmName?.trim() !== project.name) {
      return fail(`Type ${project.name} to confirm.`);
    }
    try {
      await deps.trash(project.hostPath);
    } catch (error) {
      return fail(
        `${project.name} couldn’t be moved to the ${TRASH}: ${
          errorText(error)
        }`
      );
    }
  }
  const wasActive = getActiveHermesProjectId() === project.id;
  removeStoredHermesProject(project.id);
  if (wasActive) setActiveHermesProjectId(null);
  await forgetOnGateway(project, wasActive);
  return { ...listResult(), removed: true, trashed: !folderGone };
}

/** Remove a project from Boundary and the stack (ADR 0067). */
export async function removeHermesProject(
  payload: HermesProjectRemovePayload
): Promise<HermesProjectRemoveResult> {
  const project = getStoredHermesProject(payload.projectId);
  if (!project) return fail('Project not found.');
  const refusal = refusalFor(project);
  if (refusal) return fail(refusal);
  if (project.kind === 'empty') return removeMadeProject(project, payload);
  return removeFolderProjects([project], payload);
}

/**
 * Remove several folder projects with one Hermes restart instead of one each. All of them go or
 * none does: any refusal, or a restart that fails, leaves every project in place.
 */
export async function removeHermesFolderProjects(
  projectIds: readonly string[]
): Promise<HermesProjectRemoveResult> {
  const projects = [...new Set(projectIds)].map((id) => getStoredHermesProject(id)).filter((project) => project !== null);
  if (projects.length === 0) return fail('Project not found.');
  for (const project of projects) {
    if (project.kind === 'empty') return fail(`${project.name} isn’t a folder project.`);
    const refusal = refusalFor(project);
    if (refusal) return fail(refusal);
  }
  return removeFolderProjects(projects, {});
}

/** What the Remove project sheet shows: the refusal, and for a Boundary-made project what would be lost. */
export async function inspectHermesProjectForRemove(
  projectId: string
): Promise<HermesProjectRemoveInspect> {
  const project = getStoredHermesProject(projectId);
  if (!project) {
    return {
      success: false,
      error: 'Project not found.',
      projectId,
      name: '',
      kind: 'host-folder',
      hostPath: '',
      requiresTypedName: false,
    };
  }
  const base = {
    success: true,
    projectId: project.id,
    name: project.name,
    kind: project.kind,
    hostPath: project.hostPath,
    refusal: refusalFor(project) ?? undefined,
  };
  if (project.kind !== 'empty') return { ...base, requiresTypedName: false };
  const [walk, typed] = await Promise.all([
    walkFolder(project.hostPath),
    madeProjectTypedName(project),
  ]);
  const { git, requiresTypedName } = typed;
  return {
    ...base,
    files: walk.files,
    bytes: walk.bytes,
    lastChanged: walk.lastChangedMs ? new Date(walk.lastChangedMs).toISOString() : null,
    truncated: walk.truncated,
    isGit: git.isGit,
    unpushed: git.unpushed,
    onlyStartCommit: git.onlyStartCommit,
    dirtyCount: git.dirtyCount,
    // Matches removeMadeProject: a folder that's already gone has nothing to confirm.
    requiresTypedName: requiresTypedName && folderFacts(project.hostPath).isDirectory,
  };
}
