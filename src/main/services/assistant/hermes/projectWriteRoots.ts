import { PROJECTS_CONTAINER_ROOT } from '../../../../shared/assistantStackConstants';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { errorName } from '../../../../shared/utils/errorText';
import { readOnlySharedFolderRoots } from '@boundary/circles/main';
import { persistDebugLog } from '../../../persistDebugLog';
import { canonicalPath, isPathUnder } from '../../hostPaths';
import { hasStackCapability } from '../../stackHost/capabilities';

/**
 * Folder projects Hermes's `write_file` and `patch` may write in (ADR 0080, change request 0056
 * R3). Hermes refuses a path that isn't on `HERMES_WRITE_SAFE_ROOT`, even where its shell can
 * write; the stack appends `HERMES_EXTRA_WRITE_ROOTS` to that list and reads it nowhere else.
 */

type WriteRootProject = Pick<HermesProjectRecord, 'kind' | 'hostPath' | 'containerPath'>;

const isUnder = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(`${parent}/`);

/**
 * The container path of each folder project bound outside `/opt/projects`, which is a write root
 * already. Sorted, without duplicates or paths inside another listed one, so an unchanged project
 * list gives an unchanged value. Leaves out a path with a colon or line break, which would split
 * the list, and a project in one of `readOnlyFolders` (host paths).
 *
 * A project that is also a coding root stays listed: turning coding off doesn't recreate hermes,
 * so its list can't depend on coding.
 */
export function projectWriteRoots(
  projects: readonly WriteRootProject[],
  readOnlyFolders: readonly string[] = []
): string[] {
  const readOnly = readOnlyFolders.map(canonicalPath);
  const paths = projects
    .filter((project) => project.kind === 'host-folder')
    .filter((project) => !readOnly.some((folder) => isPathUnder(canonicalPath(project.hostPath), folder)))
    .map((project) => project.containerPath.replace(/\/+$/, ''))
    .filter((target) => target && !/[:\n\r]/.test(target) && !isUnder(target, PROJECTS_CONTAINER_ROOT));
  const unique = [...new Set(paths)];
  return unique
    .filter((target) => !unique.some((other) => other !== target && isUnder(target, other)))
    .sort();
}

/**
 * {@link projectWriteRoots} for this stack. Empty on a host that can't bind this computer's
 * folders. A viewer's copy of a shared folder is read-only (ADR 0049 §8), so it is left out; when
 * the shared folders can't be read, every project is, since any of them could be one.
 */
export async function currentProjectWriteRoots(
  projects: readonly WriteRootProject[]
): Promise<string[]> {
  if (!hasStackCapability('hostFolders')) return [];
  if (!projects.some((project) => project.kind === 'host-folder')) return [];
  try {
    return projectWriteRoots(projects, await readOnlySharedFolderRoots());
  } catch (error) {
    persistDebugLog('projects', 'write roots left out: shared folders not read', { error: errorName(error) });
    return [];
  }
}
