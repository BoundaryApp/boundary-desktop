import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { BOUNDARY_HERMES_TERMINAL_BACKEND, PROJECTS_CONTAINER_ROOT } from '../../../../shared/assistantStackConstants';
import { slugify, uniqueSlug } from '../../../../shared/utils/slug';
import { resolveAssistantStackHome } from '../assistantPaths';
import { getStackFiles } from '../../stackHost/activeStack';
import type { StackFiles } from '../../stackHost/types';
import { collectContextExtraRoots } from './hermesContextRoots';
import { stackPathForHost } from '../stackPaths';
import {
  currentCodingMounts,
  currentStackDataMasks,
  ensureCodingShadowSource,
  ensureStackDataMaskSource,
  type CodingMounts,
  type StackDataMasks,
} from '../coding/codingMounts';
import { stackDataMaskTargets } from '../coding/codingGrantRules';
import type { FolderContainerPaths } from '../coding/folderContainers';
import { hasStackCapability } from '../../stackHost/capabilities';
import { errorIdentity } from '../../../../shared/utils/errorText';
import {
  ensureIntegrationKeysDir,
  INTEGRATION_KEYS_CONTAINER_DIR,
} from '../../integrationKeys/integrationKeysFile';
import { persistDebugLog } from '../../../persistDebugLog';

const HERMES_PROJECTS_OVERLAY_FILENAME = 'docker-compose.projects.yml';

export function resolveHermesProjectsOverlayPath(): string {
  return path.join(resolveAssistantStackHome(), HERMES_PROJECTS_OVERLAY_FILENAME);
}

export function slugifyProjectName(name: string): string {
  return slugify(name, { max: 48, fallback: 'project' });
}

export function containerPathForSlug(slug: string): string {
  return `${PROJECTS_CONTAINER_ROOT}/${slug}`;
}

/**
 * A library folder: an immediate, non-hidden child of `/opt/projects`, where Hermes's project
 * library lists it.
 */
export function isLibraryContainerPath(containerPath: string): boolean {
  const normalized = path.posix.normalize(containerPath.replace(/\\/g, '/'));
  if (!normalized.startsWith(`${PROJECTS_CONTAINER_ROOT}/`)) return false;
  const rest = normalized.slice(PROJECTS_CONTAINER_ROOT.length + 1);
  return Boolean(rest) && !rest.includes('/') && !rest.startsWith('.');
}

/**
 * Container paths a folder project can't be bound at: the folders the stack's services mount
 * (`/opt`, `/bootstrap`, `/app`, `/data` in its docker-compose.yml), the homes of the worker's
 * and the WebUI's users, and the Linux system tree. A bind there, or at a folder holding one of
 * them, would cover the container's own files. Only a Linux host has such paths.
 */
const RESERVED_CONTAINER_ROOTS = [
  '/opt',
  '/bootstrap',
  '/app',
  '/data',
  '/usr',
  '/etc',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/tmp',
  '/var',
  '/root',
  '/srv',
  '/boot',
  '/home/hermes',
  '/home/hermeswebui',
];

/**
 * Where a folder project appears in the containers (ADR 0080 §1): its own path, so the agent's
 * paths are the user's, or `/opt/projects/<slug>` when that path is one the containers use.
 */
export function folderProjectContainerPath(
  hostPath: string,
  slug: string,
  platform: NodeJS.Platform = process.platform
): string {
  const target = stackPathForHost(hostPath, platform).replace(/\/+$/, '') || '/';
  const reserved =
    target === '/' ||
    RESERVED_CONTAINER_ROOTS.some(
      (root) => target === root || target.startsWith(`${root}/`) || root.startsWith(`${target}/`)
    );
  return reserved ? containerPathForSlug(slug) : target;
}

export function displayHostPath(hostPath: string): string {
  const home = os.homedir();
  if (hostPath === home) return '~';
  if (hostPath.startsWith(`${home}/`) || hostPath.startsWith(`${home}\\`)) {
    return `~${hostPath.slice(home.length)}`;
  }
  return hostPath;
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

interface Bind {
  source: string;
  target: string;
  readOnly: boolean;
}

function bind(source: string, target: string, readOnly = false): Bind {
  return { source, target, readOnly };
}

/**
 * One line per container path (ADR 0080 §5): compose refuses two binds at one target, which a
 * folder project at its own path that is also a coding or context root would make. The first
 * bind keeps its place; it becomes read-write when any bind at that target is.
 */
function bindLines(binds: readonly Bind[]): string[] {
  const byTarget = new Map<string, Bind>();
  for (const item of binds) {
    const seen = byTarget.get(item.target);
    if (!seen) byTarget.set(item.target, { ...item });
    else if (seen.readOnly && !item.readOnly) Object.assign(seen, item);
  }
  // Quote the whole bind: `"a b":/x` is not valid YAML, `"a b:/x"` is.
  return [...byTarget.values()].map((item) =>
    yamlQuote(`${item.source}:${item.target}${item.readOnly ? ':ro' : ''}`)
  );
}

function volumeLine(hostToContainer: string): string {
  return `      - ${hostToContainer}`;
}

/** Context roots as identity binds: resolved, deduplicated, never `/` or home. */
function extraBindPaths(extraRoots: readonly string[]): string[] {
  const home = os.homedir();
  const seen = new Set<string>();
  for (const raw of extraRoots) {
    const resolved = path.resolve(raw);
    if (resolved === path.resolve('/') || resolved === home) continue;
    seen.add(resolved);
  }
  return [...seen];
}

/**
 * One empty read-only folder over each stack checkout's `data/` that a service's binds show
 * (CR 0040 stack reply). Each bind is `[hostPath, containerPath]`; a target two binds share is
 * listed once, since compose refuses a duplicate mount point.
 */
function stackDataMaskLines(
  binds: ReadonlyArray<readonly [string, string]>,
  masks: StackDataMasks | null
): string[] {
  if (!masks || masks.dataDirs.length === 0) return [];
  const targets = new Set(
    binds.flatMap(([host, container]) => stackDataMaskTargets(host, container, masks.dataDirs))
  );
  return [...targets].map((target) => yamlQuote(`${masks.source}:${target}:ro`));
}

/** `opencode-mcp` with the two folders and variables of change request 0071 R1 and R2. */
function folderServersService(dirs: Pick<FolderContainerPaths, 'serversDir' | 'leasesDir'>): string {
  return `  opencode-mcp:
    environment:
      CODING_SERVERS_FILE: /coding-folders/servers/servers.json
      CODING_LEASES_DIR: /coding-folders/leases
    volumes:
${[bind(dirs.serversDir, '/coding-folders/servers', true), bind(dirs.leasesDir, '/coding-folders/leases')]
  .flatMap((item) => bindLines([item]))
  .map(volumeLine)
  .join('\n')}
`;
}

/**
 * Build the compose overlay that adds one bind per host-folder project, at its
 * `containerPath` (its own path, ADR 0080 §1), plus identity :ro context roots. Compose merges
 * `volumes` by container path, so this only lists additions; the base and Boundary overlays
 * keep every other mount. Empty projects live under the existing data/projects bind.
 *
 * Writes and shell commands run in hermes-worker (the ssh backend), so it gets the project
 * binds read-write and the context roots. hermes gets read-only copies for projects.list /
 * projects.tree. hermes-webui gets the project binds. A path bound more than once in one
 * service gets one bind (§5).
 *
 * Coding grants (ADR 0028 §4) add identity read-write binds on `opencode` and the terminal
 * service, each with an empty read-only file over its top-level `.env` files (§6). Every
 * service that shows a stack checkout through any of these binds gets an empty read-only
 * folder over that checkout's `data/` (§6).
 *
 * `keysDir` is the integration keys folder (ADR 0082 §4), bound read-only on the worker only.
 *
 * With `folderServers`, each granted folder has its own container (ADR 0028 §14): `opencode` gets
 * none of them, and `opencode-mcp` gets the servers file's folder and the lease folder. Set it only
 * for a stack whose `/health` reports `folder_servers`, since the file replaces the coding roots.
 */
export function buildHermesProjectsOverlayYaml(
  projects: readonly HermesProjectRecord[],
  extraRoots: readonly string[] = [],
  coding: CodingMounts | null = null,
  masks: StackDataMasks | null = null,
  keysDir: string | null = null,
  folderServers: Pick<FolderContainerPaths, 'serversDir' | 'leasesDir'> | null = null
): string {
  const hostFolders = projects.filter((p) => p.kind === 'host-folder');
  const projectBinds = hostFolders.map((p) => bind(p.hostPath, p.containerPath));
  const extraPaths = extraBindPaths(extraRoots);
  const extraBinds = extraPaths.map((resolved) => bind(resolved, stackPathForHost(resolved), true));
  const codingRoots = coding?.roots ?? [];
  const rootBinds = codingRoots.map((root) => bind(root, stackPathForHost(root)));
  const shadowBinds = (coding?.shadows ?? []).map((target) =>
    bind(coding?.shadowSource ?? '', stackPathForHost(target), true)
  );
  const codingBinds = [...rootBinds, ...shadowBinds];
  // The agent saw a project folder's `.env` files at /opt/projects/<slug> before the folder
  // moved to its own path (ADR 0080), where a coding grant's shadows would now land too. The
  // worker keeps them visible inside project folders; opencode still gets every shadow.
  const projectTargets = hostFolders.map((p) => p.containerPath.replace(/\/+$/, ''));
  const workerShadowBinds = shadowBinds.filter(
    (item) => !projectTargets.some((root) => item.target.startsWith(`${root}/`))
  );

  const projectPairs = hostFolders.map((p) => [p.hostPath, p.containerPath] as const);
  // The same folder inside the containers: its host path, or /mnt/<drive>/... on Windows.
  const identity = (paths: readonly string[]) =>
    paths.map((item) => [item, stackPathForHost(item)] as const);
  const projectMasks = stackDataMaskLines(projectPairs, masks);
  const codingMasks = stackDataMaskLines(identity(codingRoots), masks);
  const workerMasks = stackDataMaskLines(
    [...projectPairs, ...identity(extraPaths), ...identity(codingRoots)],
    masks
  );

  const service = (name: string, binds: string[]): string =>
    binds.length ? `  ${name}:\n    volumes:\n${binds.map(volumeLine).join('\n')}\n` : '';
  const services =
    service('hermes', [...bindLines(projectBinds.map((b) => ({ ...b, readOnly: true }))), ...projectMasks]) +
    service('hermes-worker', [
      ...bindLines([...projectBinds, ...extraBinds, ...rootBinds, ...workerShadowBinds]),
      ...workerMasks,
      ...(keysDir ? [yamlQuote(`${keysDir}:${INTEGRATION_KEYS_CONTAINER_DIR}:ro`)] : []),
    ]) +
    service('hermes-webui', [...bindLines(projectBinds), ...projectMasks]) +
    (folderServers
      ? folderServersService(folderServers)
      : service('opencode', [...bindLines(codingBinds), ...codingMasks]));

  return `# Generated by Boundary — do not edit by hand.
# Host-folder project binds, identity :ro context roots and identity coding roots, merged
# into each service's mounts by container path (terminal backend: ${BOUNDARY_HERMES_TERMINAL_BACKEND}).
# Do not prefix /opt/projects.
${services ? `services:\n${services}` : 'services: {}\n'}`;
}

/**
 * Create projects/<slug> in the user content folder for each host-folder project. With the ssh backend, hermes
 * mounts /opt/projects read-only, and Docker can't create a nested bind's mount point
 * inside a read-only mount, so the directory has to exist on the host first.
 */
export async function ensureProjectMountPoints(
  projects: readonly HermesProjectRecord[],
  files: StackFiles = getStackFiles()
): Promise<void> {
  for (const p of projects) {
    if (p.kind !== 'host-folder' || !isLibraryContainerPath(p.containerPath)) continue;
    await files.mkdir('userContent', `projects/${path.posix.basename(p.containerPath)}`);
  }
}

/** Files Finder and macOS write into any folder the user opens; they don't make it hold anything. */
function isFinderFile(name: string): boolean {
  return name === '.DS_Store' || name === '.localized' || name.startsWith('._');
}

/**
 * Delete a library path's empty placeholder `projects/<slug>`; leave one that has anything in
 * it (ADR 0067 §2.4). A placeholder left behind is listed by the stack and comes back as a
 * Boundary-made project, so Finder's own files don't count. Does nothing for a path outside
 * the library. Failures are logged, never thrown.
 */
export async function removeProjectMountPoint(
  containerPath: string,
  projectId: string,
  files: StackFiles = getStackFiles()
): Promise<void> {
  if (!isLibraryContainerPath(containerPath)) return;
  const rel = `projects/${path.posix.basename(containerPath)}`;
  try {
    const entries = await files.list('userContent', rel);
    if (entries === null) return;
    if (entries.some((name) => !isFinderFile(name))) {
      persistDebugLog('projects', 'project placeholder left: not empty', { projectId });
      return;
    }
    await files.remove('userContent', rel);
  } catch (error) {
    persistDebugLog('projects', 'project placeholder remove failed', { projectId, ...errorIdentity(error) });
  }
}

export async function writeHermesProjectsOverlay(
  projects: readonly HermesProjectRecord[],
  extraRoots?: readonly string[],
  coding: CodingMounts = currentCodingMounts(projects)
): Promise<string> {
  const overlayPath = resolveHermesProjectsOverlayPath();
  fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
  // A host that can't bind this machine's folders gets an overlay with no binds.
  if (!hasStackCapability('hostFolders')) {
    fs.writeFileSync(overlayPath, buildHermesProjectsOverlayYaml([], [], null), 'utf8');
    return overlayPath;
  }
  const extras = extraRoots ?? (await collectContextExtraRoots({ projects }));
  if (coding.shadows.length > 0) {
    ensureCodingShadowSource(coding.shadowSource);
  }
  const masks = currentStackDataMasks([
    ...projects.filter((p) => p.kind === 'host-folder').map((p) => p.hostPath),
    ...extraBindPaths(extras),
    ...coding.roots,
  ]);
  if (masks.dataDirs.length > 0) {
    ensureStackDataMaskSource(masks.source);
  }
  const yaml = buildHermesProjectsOverlayYaml(projects, extras, coding, masks, ensureIntegrationKeysDir());
  fs.writeFileSync(overlayPath, yaml, 'utf8');
  return overlayPath;
}

/**
 * {@link writeHermesProjectsOverlay}, saying whether the file's content changed. A stack that is
 * already running when Boundary starts never sees a new overlay until its services are
 * recreated, which the caller does when this is true (ADR 0080 §8).
 */
export async function rewriteHermesProjectsOverlay(
  projects: readonly HermesProjectRecord[]
): Promise<{ changed: boolean }> {
  const overlayPath = resolveHermesProjectsOverlayPath();
  const read = (): string | null => (fs.existsSync(overlayPath) ? fs.readFileSync(overlayPath, 'utf8') : null);
  const before = read();
  await writeHermesProjectsOverlay(projects);
  return { changed: read() !== before };
}

export function hermesProjectsOverlayExists(): boolean {
  return fs.existsSync(resolveHermesProjectsOverlayPath());
}

/** Unique slug among existing projects (append -2, -3, …). */
export function uniqueProjectSlug(
  baseName: string,
  existing: readonly HermesProjectRecord[],
  excludeId?: string
): string {
  return uniqueSlug(
    slugifyProjectName(baseName),
    existing.filter((p) => p.id !== excludeId).map((p) => p.slug)
  );
}

export function defaultProjectNameFromHostPath(hostPath: string): string {
  const base = path.basename(hostPath).trim();
  return base || 'Project';
}
