/**
 * Whether this checkout has its own install. A worktree under `.claude/worktrees/` without one
 * still runs: Node walks up to the root checkout's `node_modules`, so `@boundary/circles` loads
 * from the root checkout's `packages/circles`. Tests then mock the worktree's Circles modules
 * while the code under test imports the root's, the mocks miss, and dozens of unrelated tests
 * fail (`Circles host is not configured`, `Cannot find package '@boundary/circles/shared'`).
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The workspace packages whose links must point into this checkout.
 * @type {readonly string[]}
 */
export const workspacePackages = ['@boundary/circles', '@boundaryapp/ui'];

/**
 * The workspace links in `root/node_modules` that are missing or point outside `root`.
 * @param {string} root the checkout's top folder
 * @param {(path: string) => string} [realpath]
 * @returns {string[]}
 */
export function foreignWorkspaceLinks(root, realpath = realpathSync) {
  const here = realpath(root);
  return workspacePackages.filter((name) => {
    let target;
    try {
      target = realpath(join(root, 'node_modules', name));
    } catch {
      return true;
    }
    return !target.startsWith(`${here}/`);
  });
}

/**
 * The `link:` dependencies in `root/package.json` whose `node_modules` entry doesn't resolve.
 * Bun writes these links as relative paths, so a `node_modules` copied from another checkout
 * keeps link text that points nowhere from here. `bun install` writes them again.
 * @param {string} root the checkout's top folder
 * @param {(path: string) => string} [realpath]
 * @param {(path: string) => string} [readText]
 * @returns {string[]}
 */
export function brokenLinkDependencies(root, realpath = realpathSync, readText = (path) => readFileSync(path, 'utf8')) {
  const manifest = JSON.parse(readText(join(root, 'package.json')));
  const all = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies };
  return Object.entries(all)
    .filter(([, spec]) => typeof spec === 'string' && spec.startsWith('link:'))
    .map(([name]) => name)
    .filter((name) => {
      try {
        realpath(join(root, 'node_modules', name, 'package.json'));
        return false;
      } catch {
        return true;
      }
    });
}

/**
 * Whether `root/node_modules` is a symlink, as in a worktree set up to borrow another checkout's
 * install. `bun install` there writes through the link: it points the other checkout's workspace
 * links at this checkout's packages, and they dangle once this checkout is removed.
 * @param {string} root the checkout's top folder
 * @param {(path: string) => { isSymbolicLink(): boolean }} [lstat]
 * @returns {boolean}
 */
export function sharedNodeModules(root, lstat = lstatSync) {
  try {
    return lstat(join(root, 'node_modules')).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The workspace packages from `root/package.json`'s `workspaces` that `root/node_modules` doesn't
 * link to their folder here. A worktree installed before main added a workspace has no link for
 * it, so code that imports the package fails with `Cannot find package`. Workspace entries are
 * folders or `folder/*`.
 * @param {string} root the checkout's top folder
 * @param {(path: string) => string} [realpath]
 * @param {(path: string) => string} [readText]
 * @param {(path: string) => string[]} [listDir] the names in a folder
 * @returns {string[]}
 */
export function unlinkedWorkspaces(
  root,
  realpath = realpathSync,
  readText = (path) => readFileSync(path, 'utf8'),
  listDir = (path) => readdirSync(path)
) {
  const manifest = JSON.parse(readText(join(root, 'package.json')));
  const folders = (manifest.workspaces ?? []).flatMap((entry) => {
    if (!entry.endsWith('/*')) return [entry];
    const parent = entry.slice(0, -2);
    try {
      return listDir(join(root, parent)).map((name) => `${parent}/${name}`);
    } catch {
      return [];
    }
  });
  const unlinked = [];
  for (const folder of folders) {
    let name;
    try {
      name = JSON.parse(readText(join(root, folder, 'package.json'))).name;
    } catch {
      continue;
    }
    if (!name) continue;
    let linked;
    try {
      linked = realpath(join(root, 'node_modules', name)) === realpath(join(root, folder));
    } catch {
      linked = false;
    }
    if (!linked) unlinked.push(name);
  }
  return unlinked;
}

/**
 * The dependencies `root/package.json` pins to an exact version that `root/node_modules` holds at
 * another version or not at all, each as `name (installed x, wants y)`. A worktree installed before
 * main bumped a pin keeps the old version until `bun install` runs. Optional dependencies are
 * skipped, since a platform may leave them out.
 * @param {string} root the checkout's top folder
 * @param {(path: string) => string} [readText]
 * @returns {string[]}
 */
export function staleExactDependencies(root, readText = (path) => readFileSync(path, 'utf8')) {
  const manifest = JSON.parse(readText(join(root, 'package.json')));
  const all = { ...manifest.dependencies, ...manifest.devDependencies };
  return Object.entries(all)
    .filter(([, spec]) => typeof spec === 'string' && /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(spec))
    .flatMap(([name, wants]) => {
      let installed;
      try {
        installed = JSON.parse(readText(join(root, 'node_modules', name, 'package.json'))).version;
      } catch {
        installed = 'none';
      }
      return installed === wants ? [] : [`${name} (installed ${installed}, wants ${wants})`];
    });
}
