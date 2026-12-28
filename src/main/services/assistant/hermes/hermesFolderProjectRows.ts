import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { errorIdentity, errorText } from '../../../../shared/utils/errorText';
import type { GatewayProjectInfo } from './hermesProjectsMerge';
import { isLibraryContainerPath } from './hermesProjectsOverlay';
import { listStoredHermesProjects, replaceStoredHermesProjects } from './hermesProjectStore';
import { persistDebugLog } from '../../../persistDebugLog';
import { createFailureStreakLog } from '../../../failureStreakLog';

/** The gateway calls a folder project's Hermes row needs. */
export interface FolderProjectRowGateway {
  createProject(project: { name: string; slug: string; path: string }): Promise<string>;
  addProjectFolder(id: string, path: string): Promise<void>;
  removeProjectFolder(id: string, path: string): Promise<void>;
  renameProject(id: string, name: string): Promise<void>;
}

/** Hermes's refusal when another row already has the folder as its primary path. */
const ALREADY_BELONGS = /folder already belongs to project '[^']*' \((p_[0-9a-f]+)\)/;
const NO_SUCH_PROJECT = /no such project/;

function isRealId(id: string | null | undefined): id is string {
  return Boolean(id) && !id!.startsWith('fs:');
}

/** Every project list tries a failed row again, so a failure is logged once until the row works. */
const rowFailures = createFailureStreakLog('projects');

function logStepFailed(message: string, project: HermesProjectRecord, error: unknown): void {
  persistDebugLog('projects', message, { projectId: project.id, ...errorIdentity(error) });
}

/**
 * Take an existing row for the project. The row can carry an older name (it was made for this
 * folder earlier, or under another name), and the merge takes a row's name over the record's,
 * so the row gets the record's name. A failed rename is logged; the row is still adopted.
 */
async function adoptRow(
  gateway: FolderProjectRowGateway,
  project: HermesProjectRecord,
  id: string,
  rowName?: string
): Promise<string> {
  if (rowName !== project.name) {
    await gateway.renameProject(id, project.name).catch((error) => logStepFailed('project row rename failed', project, error));
  }
  return id;
}

/** The id of a new row for the project's folder, or of the row Hermes says already has it. */
async function createRow(gateway: FolderProjectRowGateway, project: HermesProjectRecord): Promise<string> {
  try {
    return await gateway.createProject({ name: project.name, slug: project.slug, path: project.containerPath });
  } catch (error) {
    const match = ALREADY_BELONGS.exec(errorText(error));
    if (match) return adoptRow(gateway, project, match[1]);
    throw error;
  }
}

/**
 * Point one folder project's row at its folder. Returns the row id when it is new to the
 * record, or null when the record's id stands.
 */
async function ensureRow(
  gateway: FolderProjectRowGateway,
  project: HermesProjectRecord,
  listed: readonly GatewayProjectInfo[],
  previousPath: string | undefined
): Promise<string | null> {
  const target = project.containerPath;
  const id = project.hermesProjectId;
  const row = isRealId(id) ? listed.find((item) => item.id === id) : undefined;
  if (row) {
    if (row.primaryPath === target) return null;
    // `is_primary` makes the new folder primary (projects_db.add_folder).
    await gateway.addProjectFolder(row.id, target);
    if (row.primaryPath) await gateway.removeProjectFolder(row.id, row.primaryPath);
    return null;
  }
  const byPath = listed.find((item) => item.primaryPath === target);
  if (byPath) return adoptRow(gateway, project, byPath.id, byPath.name);
  if (isRealId(id)) {
    // projects.list hides a library row whose folder is gone, so a moved project's row can be
    // missing from the list and still exist.
    try {
      await gateway.addProjectFolder(id, target);
      // The folder it had before: the legacy library path after the move (§8), or the one
      // Change folder just left, which `legacyContainerPath` no longer names.
      const old = new Set([project.legacyContainerPath, previousPath]);
      for (const folder of old) {
        if (!folder || folder === target) continue;
        await gateway
          .removeProjectFolder(id, folder)
          .catch((error) => logStepFailed('project row folder remove failed', project, error));
      }
      return null;
    } catch (error) {
      if (!NO_SUCH_PROJECT.test(errorText(error))) throw error;
    }
  }
  return createRow(gateway, project);
}

/**
 * Store a row id on the project as it is now. A project removed while its row was being made
 * stays removed, and one whose folder changed meanwhile keeps its own id: the row was for the
 * old folder. Order in the store is kept.
 */
function recordRowId(project: HermesProjectRecord, id: string): void {
  const all = listStoredHermesProjects();
  const current = all.find((item) => item.id === project.id);
  if (!current || current.containerPath !== project.containerPath) return;
  replaceStoredHermesProjects(
    all.map((item) => (item.id === project.id ? { ...item, hermesProjectId: id, updatedAt: new Date().toISOString() } : item))
  );
}

/**
 * Give each folder project outside the library a Hermes row whose primary folder is its
 * `containerPath` (ADR 0080 §3, §8): `projects.create` for one without a row, `add_folder` and
 * `remove_folder` for one whose row still names its old folder. `projects.list` can't discover
 * these, since only immediate children of `/opt/projects` resolve by `fs:` id. Makes no calls
 * when every row already points at its folder. One project's failure is logged and the rest
 * still run; the next list tries it again. `previousPaths` maps a record id to the container
 * path it had before Change folder, for a row `projects.list` hides.
 */
export async function ensureFolderProjectRows(
  gateway: FolderProjectRowGateway,
  listed: readonly GatewayProjectInfo[],
  projects: readonly HermesProjectRecord[] = listStoredHermesProjects(),
  previousPaths: ReadonlyMap<string, string> = new Map()
): Promise<{ changed: boolean }> {
  let changed = false;
  for (const project of projects) {
    if (project.kind !== 'host-folder' || isLibraryContainerPath(project.containerPath)) continue;
    const row = isRealId(project.hermesProjectId)
      ? listed.find((item) => item.id === project.hermesProjectId)
      : undefined;
    if (row?.primaryPath === project.containerPath) continue;
    try {
      const id = await ensureRow(gateway, project, listed, previousPaths.get(project.id));
      changed = true;
      rowFailures.succeeded(project.id);
      if (id && id !== project.hermesProjectId) recordRowId(project, id);
    } catch (error) {
      rowFailures.failed(project.id, 'project row failed', { projectId: project.id, ...errorIdentity(error) });
    }
  }
  return { changed };
}
