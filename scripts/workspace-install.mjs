/**
 * Whether this checkout has its own install. A worktree under `.claude/worktrees/` without one
 * still runs: Node walks up to the root checkout's `node_modules`, so `@boundary/circles` loads
 * from the root checkout's `packages/circles`. Tests then mock the worktree's Circles modules
 * while the code under test imports the root's, the mocks miss, and dozens of unrelated tests
 * fail (`Circles host is not configured`, `Cannot find package '@boundary/circles/shared'`).
 */
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The workspace packages whose links must point into this checkout.
 * @type {readonly string[]}
 */
export const workspacePackages = ['@boundary/circles'];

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
