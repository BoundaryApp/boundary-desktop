import fs from 'node:fs';
import path from 'node:path';
import type { CodingGrantRefuseReason } from '../../../../shared/types/codingFolders';
import { canonicalPath, isPathUnder, samePath } from '../../hostPaths';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { fitsStackList, stackPathForHost } from '../stackPaths';

/**
 * Pure rules for coding grants (ADR 0028 §4–§6): which folders may be granted, how grants
 * become `CODING_EXTRA_ROOTS`, and which secrets get an empty read-only shadow.
 */

/** macOS system trees. A grant at or under any of these is refused (ADR 0028 §5). */
const SYSTEM_FOLDERS = [
  '/System',
  '/Library',
  '/Applications',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/var',
  '/private',
  '/dev',
  '/cores',
];

/** The same for Windows, where the installation can sit on any drive. */
function windowsSystemFolders(env: NodeJS.ProcessEnv = process.env): string[] {
  const named = [env.SystemRoot, env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], env.ProgramData];
  return [
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
    ...named.filter((folder): folder is string => Boolean(folder)),
  ];
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

export interface CodingGrantRuleOptions {
  home: string;
  /** Boundary's own trees: userData and the stack home. */
  boundaryDataPaths: readonly string[];
  /** Defaults to the platform's own system folders. */
  systemFolders?: readonly string[];
  /** Override for tests; defaults to this computer's. */
  platform?: NodeJS.Platform;
  /** Override for tests; defaults to a directory check on disk. */
  isDirectory?: (candidate: string) => boolean;
  /** Override for tests; defaults to `fs.realpathSync` when the path exists. */
  realpath?: (candidate: string) => string;
}

/** Whether the path is a directory on disk, and whether that directory has a `.git`. */
export function folderFacts(hostPath: string): { isDirectory: boolean; isGit: boolean } {
  let isDirectory: boolean;
  try {
    isDirectory = fs.statSync(hostPath).isDirectory();
  } catch {
    isDirectory = false;
  }
  return { isDirectory, isGit: isDirectory && fs.existsSync(path.join(hostPath, '.git')) };
}

function defaultIsDirectory(candidate: string): boolean {
  return folderFacts(candidate).isDirectory;
}

/**
 * `isPathUnder` for the refusals. Windows ignores case in paths, so `c:\windows` has to be refused
 * as `C:\Windows` is.
 */
function isUnder(child: string, parent: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return isPathUnder(child, parent);
  const from = path.win32.resolve(parent).toLowerCase();
  const to = path.win32.resolve(child).toLowerCase();
  return to === from || to.startsWith(from.endsWith('\\') ? from : `${from}\\`);
}

function refuseResolved(
  resolved: string,
  options: CodingGrantRuleOptions,
  platform: NodeJS.Platform
): CodingGrantRefuseReason | null {
  const paths = pathFor(platform);
  // Every drive on Windows, not only the current one.
  if (resolved === paths.parse(resolved).root) return 'root';
  if (isUnder(options.home, resolved, platform)) {
    return isUnder(resolved, options.home, platform) ? 'home' : 'home-ancestor';
  }
  const windows = platform === 'win32';
  const userSystem = paths.join(options.home, windows ? 'AppData' : 'Library');
  const systemFolders = options.systemFolders ?? (windows ? windowsSystemFolders() : SYSTEM_FOLDERS);
  if ([userSystem, ...systemFolders].some((folder) => isUnder(resolved, folder, platform))) {
    return 'system';
  }
  for (const own of options.boundaryDataPaths) {
    if (isUnder(resolved, own, platform)) return 'boundary-data';
    if (isUnder(own, resolved, platform)) return 'contains-boundary-data';
  }
  return null;
}

/** Symlinks resolved. On Windows the native call also expands short names such as `PROGRA~1`. */
function landingPath(candidate: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return canonicalPath(candidate);
  try {
    return fs.realpathSync.native(candidate);
  } catch {
    return candidate;
  }
}

/**
 * Why a folder can't be a coding grant, or null when it can. Checks the path as given and
 * with symlinks resolved, so `/tmp/x` (really `/private/tmp/x`) is judged by where it lands.
 */
export function refuseCodingGrantReason(
  hostPath: string,
  options: CodingGrantRuleOptions
): CodingGrantRefuseReason | null {
  const platform = options.platform ?? process.platform;
  const paths = pathFor(platform);
  const trimmed = hostPath.trim();
  if (!paths.isAbsolute(trimmed)) return 'not-absolute';
  if (!fitsStackList(trimmed, platform)) return 'unsupported-characters';
  const resolved = paths.resolve(trimmed);
  const reason = refuseResolved(resolved, options, platform);
  if (reason) return reason;
  const isDirectory = options.isDirectory ?? defaultIsDirectory;
  if (!isDirectory(resolved)) return 'missing';
  const real = paths.resolve(options.realpath ? options.realpath(resolved) : landingPath(resolved, platform));
  if (real !== resolved) {
    const realReason = refuseResolved(real, options, platform);
    if (realReason) return realReason;
  }
  return null;
}

export function codingGrantRefuseMessage(reason: CodingGrantRefuseReason): string {
  switch (reason) {
    case 'not-absolute':
      return 'Choose a folder by its full path.';
    case 'unsupported-characters':
      return 'Folder paths with a colon or a line break can’t be shared with the coding agent. Rename the folder and try again.';
    case 'root':
      return 'The whole disk can’t be shared with the coding agent. Choose a project folder.';
    case 'home':
      return 'Your home folder is too broad. Choose a folder inside it.';
    case 'home-ancestor':
      return 'That folder contains your home folder. Choose a folder inside your home folder.';
    case 'system':
      return 'System and Library folders can’t be shared with the coding agent.';
    case 'boundary-data':
      return `That folder holds ${APP_NAME}’s own data, which stays out of the agents’ reach.`;
    case 'contains-boundary-data':
      return `That folder contains ${APP_NAME}’s own data. Choose a folder that doesn’t.`;
    case 'missing':
      return 'That folder doesn’t exist.';
  }
}

/**
 * Grant paths as mount roots: resolved, deduplicated, and without any path that sits inside
 * another root, since the parent's bind already covers it.
 */
export function codingRootsFromPaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths.map((item) => path.resolve(item)))];
  const roots = unique.filter(
    (candidate) => !unique.some((other) => other !== candidate && isPathUnder(candidate, other))
  );
  return roots.sort((left, right) => left.localeCompare(right));
}

/**
 * `CODING_EXTRA_ROOTS` as the stack reads it. The leading colon matters: the base compose
 * file appends the value straight onto `HERMES_WRITE_SAFE_ROOT`.
 */
export function serializeCodingExtraRoots(
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform
): string {
  return roots.length > 0 ? `:${roots.map((root) => stackPathForHost(root, platform)).join(':')}` : '';
}

const ENV_FILE = /^\.env(\..+)?$/;
const ENV_TEMPLATE = /\.(example|sample|template)$/;

/** Top-level `.env` and `.env.*` files in a folder, minus templates (ADR 0028 §6). */
export function envShadowTargets(
  folder: string,
  readdir: (dir: string) => fs.Dirent[] = (dir) => fs.readdirSync(dir, { withFileTypes: true }),
  platform: NodeJS.Platform = process.platform
): string[] {
  let entries: fs.Dirent[];
  try {
    entries = readdir(folder);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && ENV_FILE.test(entry.name) && !ENV_TEMPLATE.test(entry.name))
    .map((entry) => pathFor(platform).join(folder, entry.name))
    .filter((target) => fitsStackList(target, platform))
    .sort((left, right) => left.localeCompare(right));
}

/** Folders the stack's `make doctor` skips when it looks for stack checkouts. */
const CHECKOUT_SCAN_SKIP = new Set(['node_modules', '.git', 'worktrees']);
/** `make doctor` finds `data/hermes` within four levels, so a checkout at most two below. */
const CHECKOUT_SCAN_DEPTH = 2;

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isDir(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The `data/` folder of every sovereign-agent-stack checkout at or below a mounted folder: a
 * folder holding `docker-compose.yml` and `data/hermes`, found the way the stack's
 * `make doctor` looks (CR 0040 stack reply). That folder holds Hermes's `state.db`, each
 * profile's `.env` and `SOUL.md`, so Boundary mounts an empty read-only folder over it.
 */
export function stackCheckoutDataDirs(
  folder: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const paths = pathFor(platform);
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const data = paths.join(dir, 'data');
    const isCheckout =
      isFile(paths.join(dir, 'docker-compose.yml')) && isDir(paths.join(data, 'hermes'));
    if (isCheckout) found.push(data);
    if (depth >= CHECKOUT_SCAN_DEPTH) return;
    for (const entry of entries) {
      if (!entry.isDirectory() || CHECKOUT_SCAN_SKIP.has(entry.name)) continue;
      if (isCheckout && entry.name === 'data') continue;
      walk(paths.join(dir, entry.name), depth + 1);
    }
  };
  walk(paths.resolve(folder), 0);
  return found.filter((target) => fitsStackList(target, platform)).sort((a, b) => a.localeCompare(b));
}

/**
 * Where each checkout `data/` folder under a bind lands in the container. A bind of `hostPath`
 * at `containerPath` shows `<hostPath>/x/data` at `<containerPath>/x/data`.
 */
export function stackDataMaskTargets(
  hostPath: string,
  containerPath: string,
  dataDirs: readonly string[]
): string[] {
  const host = path.resolve(hostPath);
  return dataDirs
    .filter((dir) => isPathUnder(dir, host) && !samePath(dir, host))
    .map((dir) =>
      path.posix.join(containerPath, ...path.relative(host, path.resolve(dir)).split(path.sep))
    );
}

/** Characters the alias format uses as separators, plus a quote that would break `.env`. */
const ALIAS_UNSAFE = /[;=\n\r']/;

/**
 * `CODING_PATH_ALIASES` (stack change request 0003 R2): one `/opt/projects/<slug>=<host path>`
 * pair per host-folder project still bound in the library, so `opencode-mcp` accepts the path
 * Hermes already has. A project bound at its own path needs none (ADR 0080 §6). An alias grants
 * nothing. Paths containing a separator can't be expressed and are left out.
 */
export function codingPathAliases(
  projects: ReadonlyArray<{ kind: string; hostPath: string; containerPath: string }>
): string {
  return projects
    .filter((project) => project.kind === 'host-folder' && project.containerPath && project.hostPath)
    .map((project) => ({
      alias: project.containerPath.replace(/\/+$/, ''),
      host: stackPathForHost(path.resolve(project.hostPath)),
    }))
    .filter(({ alias, host }) => alias !== host && !ALIAS_UNSAFE.test(alias) && !ALIAS_UNSAFE.test(host))
    .map(({ alias, host }) => `${alias}=${host}`)
    .sort((left, right) => left.localeCompare(right))
    .join(';');
}
