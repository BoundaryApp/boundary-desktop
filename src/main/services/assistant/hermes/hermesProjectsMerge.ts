import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { containerPathForSlug, isLibraryContainerPath } from './hermesProjectsOverlay';

/** Gateway project row from `projects.list` (subset we care about). */
export interface GatewayProjectInfo {
  id: string;
  slug: string;
  name: string;
  primaryPath?: string | null;
  archived?: boolean;
}

export interface HermesProjectsListPayload {
  projects: GatewayProjectInfo[];
  activeId: string | null;
}

export { isLibraryContainerPath };

export function slugFromLibraryContainerPath(containerPath: string): string | null {
  if (!isLibraryContainerPath(containerPath)) return null;
  return path.posix.basename(containerPath.replace(/\\/g, '/'));
}

export function hostPathForLibrarySlug(dataRoot: string, slug: string): string {
  return path.join(dataRoot, 'projects', slug);
}

/**
 * The name to show for a library project. Hermes calls one it finds on disk, and the row its first
 * `set_active` makes, by the folder's name (stack `projects_library.py`), so that name never
 * replaces the one the user gave. Any other name was set in Hermes and stands.
 */
function libraryProjectName(gatewayName: string, slug: string, storedName: string): string {
  return gatewayName && gatewayName !== slug ? gatewayName : storedName;
}

function findStoredMatch(
  stored: readonly HermesProjectRecord[],
  gateway: GatewayProjectInfo
): HermesProjectRecord | undefined {
  const byHermesId = stored.find((p) => p.hermesProjectId && p.hermesProjectId === gateway.id);
  if (byHermesId) return byHermesId;

  // A row outside the library is a folder project's own row (ADR 0080 §3): only its path names it.
  if (gateway.primaryPath && !isLibraryContainerPath(gateway.primaryPath)) {
    return stored.find((p) => p.kind === 'host-folder' && p.containerPath === gateway.primaryPath);
  }

  const containerPath =
    gateway.primaryPath && isLibraryContainerPath(gateway.primaryPath)
      ? path.posix.normalize(gateway.primaryPath.replace(/\\/g, '/'))
      : containerPathForSlug(gateway.slug);
  // A record that has left the library is never matched by a library path or slug.
  const inLibrary = stored.filter((p) => isLibraryContainerPath(p.containerPath));
  return (
    inLibrary.find((p) => p.containerPath === containerPath) ??
    inLibrary.find((p) => p.slug === gateway.slug)
  );
}

/**
 * Merge gateway `projects.list` (FS library source of truth) into Boundary store records.
 * Preserves Boundary UUIDs when rematching by hermesProjectId / containerPath / slug.
 */
function mergeGatewayProjectsIntoStore(options: {
  stored: readonly HermesProjectRecord[];
  gateway: HermesProjectsListPayload;
  dataRoot: string;
  now?: string;
}): HermesProjectRecord[] {
  const now = options.now ?? new Date().toISOString();
  const { stored, gateway, dataRoot } = options;

  const matchedStoredIds = new Set<string>();
  const merged: HermesProjectRecord[] = [];

  // While a moved project keeps its legacy path, old paths there name that project (ADR 0080 §9),
  // so its leftover library folder is not a project of its own. Once Change folder clears it, a
  // placeholder with files left in it is listed as an Empty project like one Remove leaves
  // (ADR 0067 §2.4), so those files aren't hidden.
  const legacyPaths = new Set(stored.flatMap((p) => (p.legacyContainerPath ? [p.legacyContainerPath] : [])));

  for (const gp of gateway.projects) {
    if (gp.archived) continue;

    const outside = gp.primaryPath && !isLibraryContainerPath(gp.primaryPath) ? gp.primaryPath : null;
    if (outside) {
      // A folder project's own row: keep the record's paths; a row no record has stays out.
      const existing = findStoredMatch(stored, gp);
      if (!existing || matchedStoredIds.has(existing.id)) continue;
      matchedStoredIds.add(existing.id);
      const name = gp.name || existing.name;
      merged.push({
        ...existing,
        name,
        hermesProjectId: gp.id,
        updatedAt: name !== existing.name ? now : existing.updatedAt,
      });
      continue;
    }

    const primary =
      gp.primaryPath && isLibraryContainerPath(gp.primaryPath)
        ? path.posix.normalize(gp.primaryPath.replace(/\\/g, '/'))
        : null;
    const slug = primary ? (slugFromLibraryContainerPath(primary) ?? gp.slug) : gp.slug;
    const containerPath = primary ?? containerPathForSlug(slug);
    const existing = findStoredMatch(stored, { ...gp, slug, primaryPath: containerPath });
    // A moved project's old library folder, still listed: it is that project's, not a new one.
    if (legacyPaths.has(containerPath) && (!existing || existing.hermesProjectId !== gp.id)) continue;

    if (existing) {
      matchedStoredIds.add(existing.id);
      const libraryHostRoot = path.join(dataRoot, 'projects');
      const relToLibrary = path.relative(libraryHostRoot, existing.hostPath);
      const isUnderLibrary =
        relToLibrary === '' ||
        (!relToLibrary.startsWith('..') && !path.isAbsolute(relToLibrary));
      const isHostOutsideLibrary = existing.kind === 'host-folder' && !isUnderLibrary;
      const name = libraryProjectName(gp.name, slug, existing.name);
      // Moved to its own path, its row not yet re-pointed (ADR 0080 §8): the record's path stands.
      const movedOut = existing.kind === 'host-folder' && !isLibraryContainerPath(existing.containerPath);
      const hostPath = isHostOutsideLibrary
        ? existing.hostPath
        : hostPathForLibrarySlug(dataRoot, slug);
      // updatedAt orders the picker by last use, so only a change the user sees moves it.
      const seenChange =
        name !== existing.name ||
        slug !== existing.slug ||
        (!movedOut && containerPath !== existing.containerPath) ||
        hostPath !== existing.hostPath;
      merged.push({
        ...existing,
        name,
        slug,
        containerPath: movedOut ? existing.containerPath : containerPath,
        hermesProjectId: gp.id,
        hostPath,
        kind: isHostOutsideLibrary ? 'host-folder' : 'empty',
        updatedAt: seenChange ? now : existing.updatedAt,
      });
    } else if (isLibraryContainerPath(containerPath)) {
      merged.push({
        id: randomUUID(),
        name: gp.name || slug,
        hostPath: hostPathForLibrarySlug(dataRoot, slug),
        containerPath,
        slug,
        hermesProjectId: gp.id,
        kind: 'empty',
        inference: { mode: 'inherit' },
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  // Keep unmatched host-folder rows (out-of-tree) when gateway omitted them or
  // when we need offline resilience for mounts Boundary still owns.
  for (const row of stored) {
    if (matchedStoredIds.has(row.id)) continue;
    if (row.kind === 'host-folder') {
      merged.push(row);
    }
    // Drop stale library/empty rows not present on gateway.
  }

  return merged;
}

/**
 * Resolve active Boundary project id after a merge.
 * Prefer previous store active when still present; else map gateway active_id.
 */
export function resolveActiveProjectId(options: {
  previousActiveId: string | null;
  projects: readonly HermesProjectRecord[];
  gatewayActiveId: string | null;
}): string | null {
  const { previousActiveId, projects, gatewayActiveId } = options;
  // Explicit none persists across gateway sync — do not auto-pick projects[0].
  if (previousActiveId === null) {
    return null;
  }
  if (projects.some((p) => p.id === previousActiveId)) {
    return previousActiveId;
  }
  if (gatewayActiveId) {
    const byHermes = projects.find((p) => p.hermesProjectId === gatewayActiveId);
    if (byHermes) return byHermes.id;
  }
  return null;
}

/** Full merge used by listHermesProjects when gateway responds. */
export function syncProjectsFromGateway(options: {
  stored: readonly HermesProjectRecord[];
  previousActiveId: string | null;
  gateway: HermesProjectsListPayload;
  dataRoot: string;
  now?: string;
}): {
  projects: HermesProjectRecord[];
  activeId: string | null;
} {
  const projects = mergeGatewayProjectsIntoStore(options);
  const activeId = resolveActiveProjectId({
    previousActiveId: options.previousActiveId,
    projects,
    gatewayActiveId: options.gateway.activeId,
  });
  return { projects, activeId };
}
