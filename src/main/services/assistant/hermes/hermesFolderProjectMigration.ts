import { folderProjectContainerPath, isLibraryContainerPath } from './hermesProjectsOverlay';
import { listStoredHermesProjects, replaceStoredHermesProjects } from './hermesProjectStore';
import { persistDebugLog } from '../../../persistDebugLog';

/**
 * Move each folder project bound at `/opt/projects/<slug>` to its own path (ADR 0080 §8). Runs
 * before the stack starts, so the first `up` mounts the new binds; the old path is kept as
 * `legacyContainerPath` so paths the agent wrote earlier still resolve (§9). An `fs:` id
 * named the library folder and goes; the project's row is made or re-pointed once the gateway
 * is up (`ensureFolderProjectRows`). A path the containers use keeps its library bind.
 */
export function moveFolderProjectsOutOfLibrary(platform: NodeJS.Platform = process.platform): boolean {
  const projects = listStoredHermesProjects();
  let moved = 0;
  const next = projects.map((project) => {
    if (project.kind !== 'host-folder' || !isLibraryContainerPath(project.containerPath)) return project;
    const containerPath = folderProjectContainerPath(project.hostPath, project.slug, platform);
    if (containerPath === project.containerPath) return project;
    moved += 1;
    return {
      ...project,
      containerPath,
      legacyContainerPath: project.containerPath,
      hermesProjectId: project.hermesProjectId?.startsWith('fs:') ? null : project.hermesProjectId,
    };
  });
  if (moved > 0) {
    replaceStoredHermesProjects(next);
    persistDebugLog('projects', 'folder projects moved to their own path', { moved });
  }
  return true;
}
