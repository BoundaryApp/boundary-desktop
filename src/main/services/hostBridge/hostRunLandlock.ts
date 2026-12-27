import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { isPathUnder, samePath } from '../hostPaths';
import type { PredictedWrite } from './hostRunPredict';

/**
 * The Landlock rules one `host_run` call runs under on Linux (ADR 0077 §1; the mapping from the
 * Seatbelt profile is in the host-access build log, 2026-12-08). The bootstrap in
 * `hostRunLandlockBoot.ts` applies them with a seccomp filter, then runs the command.
 *
 * Landlock only allows: every right is denied unless a rule grants it on a folder above the path
 * (or on the file itself), and a right on a folder holds for everything under it. So:
 * - Open reads with a deny list become a walk. Each folder above a denied path gets list rights
 *   only, and each of its entries that isn't denied, or above a denied path, gets read and exec.
 *   Listing is hierarchical too, so the names inside a denied folder stay visible; contents don't.
 * - Exec is denied the same way for the scratch folder and the programs in `denyExec`.
 * - Writes: the scratch folder, `/dev/null` and `/dev/zero`, and the predicted writes
 *   (`planLinuxWrites`). Creating, removing or renaming is checked on the parent folder and
 *   would hold for everything under it, so only the writes that can be limited run.
 */

export type LandlockRight =
  | 'execute'
  | 'write_file'
  | 'read_file'
  | 'read_dir'
  | 'remove_dir'
  | 'remove_file'
  | 'make_char'
  | 'make_dir'
  | 'make_reg'
  | 'make_sock'
  | 'make_fifo'
  | 'make_block'
  | 'make_sym'
  | 'refer'
  | 'truncate';

export interface LandlockRule {
  path: string;
  rights: LandlockRight[];
}

/** What the bootstrap reads. `change` allows the metadata calls (`chmod`, `touch`) seccomp otherwise denies. */
export interface LandlockPlan {
  version: 1;
  rules: LandlockRule[];
  change: boolean;
}

export interface LandlockFs {
  /** Entry names, or null when the folder can't be listed. */
  readdir(p: string): Promise<string[] | null>;
  /** Null when the path doesn't exist. */
  lstat(p: string): Promise<{ isDir: boolean; isSymlink: boolean } | null>;
  /** The resolved path, or null when it doesn't exist. */
  realpath(p: string): Promise<string | null>;
}

export const realLandlockFs: LandlockFs = {
  readdir: (p) => fsp.readdir(p).catch((): null => null),
  lstat: async (p) => {
    try {
      const st = await fsp.lstat(p);
      return { isDir: st.isDirectory(), isSymlink: st.isSymbolicLink() };
    } catch {
      return null;
    }
  },
  realpath: (p) => fsp.realpath(p).catch((): null => null),
};

const READ: LandlockRight[] = ['read_file', 'read_dir'];
const READ_EXEC: LandlockRight[] = ['read_file', 'read_dir', 'execute'];
const FILE_WRITE: LandlockRight[] = ['write_file', 'truncate'];
/** Every right but exec: the scratch folder and a folder a call replaces whole. */
export const TREE_WRITE: LandlockRight[] = [
  'write_file',
  'read_file',
  'read_dir',
  'remove_dir',
  'remove_file',
  'make_char',
  'make_dir',
  'make_reg',
  'make_sock',
  'make_fifo',
  'make_block',
  'make_sym',
  'refer',
  'truncate',
];
const DEV_WRITABLE = ['/dev/null', '/dev/zero'];

function within(p: string, root: string): boolean {
  return isPathUnder(p, root);
}

function strictlyAbove(dir: string, p: string): boolean {
  return !samePath(p, dir) && within(p, dir);
}

/** Real paths of those that exist, with the given ones kept as well so a link can't stand in for them. */
async function resolveAll(paths: readonly string[], fs: LandlockFs): Promise<string[]> {
  const out = new Set<string>();
  for (const entry of paths) {
    const abs = path.resolve(entry);
    out.add(abs);
    const real = await fs.realpath(abs);
    if (real) out.add(real);
  }
  return [...out];
}

/**
 * Read and exec rules for everything except `noRead` (no read, no exec) and `noExec` (read only).
 * The walk starts at `/` and goes down only into folders above a path in either list.
 */
export async function readRules(
  input: { noRead: readonly string[]; noExec: readonly string[] },
  fs: LandlockFs
): Promise<LandlockRule[]> {
  const noRead = await resolveAll(input.noRead, fs);
  const noExec = await resolveAll(input.noExec, fs);
  const rules: LandlockRule[] = [];
  if (noRead.includes('/')) return rules;

  const walk = async (dir: string): Promise<void> => {
    rules.push({ path: dir, rights: ['read_dir'] });
    const names = await fs.readdir(dir);
    if (!names) return;
    for (const name of [...names].sort()) {
      const child = path.join(dir, name);
      if (noRead.includes(child)) continue;
      const stat = await fs.lstat(child);
      // A link gets no rule: what it points to is governed by its own path's rules.
      if (!stat || stat.isSymlink) continue;
      const above = noRead.some((p) => strictlyAbove(child, p)) || noExec.some((p) => strictlyAbove(child, p));
      if (above && stat.isDir) {
        await walk(child);
        continue;
      }
      const rights = noExec.includes(child) ? READ : READ_EXEC;
      rules.push({ path: child, rights: stat.isDir ? rights : rights.filter((r) => r !== 'read_dir') });
    }
  };
  await walk('/');
  return rules;
}

export type LinuxWritePlan =
  | { ok: true; rules: LandlockRule[]; precreate: string[] }
  | { ok: false; path: string };

/**
 * The rules for a call's predicted writes, or the first write Landlock can't limit to its own
 * path. `modify` of a file and `create` of a file (made empty by Boundary just before the run)
 * get write rights on that file alone. A `create-dir` gets make-folder on the nearest existing
 * folder, which can only add empty folders anywhere under it. A `delete-tree` gets every right
 * under the folder (its originals are all kept) and remove-folder on its parent, which can also
 * remove any empty folder under that parent. Anything that needs remove or rename rights on a
 * folder whose other contents aren't kept can't be limited: a single `delete`, a temp file
 * renamed over the target (`sed -i`), a hard link or `ln -f`, and writes inside a folder the same
 * call creates.
 *
 * Also refused: a symlink `create`, because make-symlink on a folder holds for everything under
 * it, so the call could add a link at a start-up path (`~/.bash_profile`, a systemd user unit)
 * that runs unsandboxed at the next login. And a call whose make-folder and remove-folder rights
 * overlap, because together they allow renaming any folder there, which Undo doesn't cover.
 *
 * A write inside `denyPaths` is refused too. Seatbelt's deny wins over an allow; in Landlock a
 * path is denied only by having no rule, so a write rule there would open it.
 */
export async function planLinuxWrites(
  writes: readonly PredictedWrite[],
  fs: LandlockFs,
  denyPaths: readonly string[] = []
): Promise<LinuxWritePlan> {
  const denied = await resolveAll(denyPaths, fs);
  const rules: LandlockRule[] = [];
  const precreate: string[] = [];
  const makeDirs: { path: string; write: string }[] = [];
  const removeDirs: { path: string; write: string }[] = [];
  const newDirs = writes.filter((w) => w.op === 'create-dir').map((w) => w.path);
  const nearestExisting = async (p: string): Promise<string> => {
    let cur = path.dirname(p);
    while (cur !== path.dirname(cur) && !(await fs.lstat(cur))) cur = path.dirname(cur);
    return cur;
  };
  for (const write of writes) {
    const refuse: LinuxWritePlan = { ok: false, path: write.path };
    if (write.tempPattern || write.link === 'hard') return refuse;
    if (denied.some((p) => within(write.path, p))) return refuse;
    if (write.op !== 'create-dir' && newDirs.some((dir) => strictlyAbove(dir, write.path))) return refuse;
    const stat = await fs.lstat(write.path);
    switch (write.op) {
      case 'delete':
        return refuse;
      case 'modify':
        // `ln -sf` over an existing path removes it first.
        if (write.link) return refuse;
        // A folder's `modify` is its mode or times; the metadata calls are allowed in a change.
        if (stat?.isDir) break;
        rules.push({ path: write.path, rights: FILE_WRITE });
        break;
      case 'create':
        if (write.link) return refuse;
        // The predictor saw nothing there; if something is there now it isn't this call's to replace.
        if (stat) return refuse;
        precreate.push(write.path);
        rules.push({ path: write.path, rights: FILE_WRITE });
        break;
      case 'create-dir':
        if (stat?.isDir) break;
        if (stat) return refuse;
        {
          const parent = await nearestExisting(write.path);
          rules.push({ path: parent, rights: ['make_dir'] });
          makeDirs.push({ path: parent, write: write.path });
        }
        break;
      case 'delete-tree':
        if (!stat?.isDir) return refuse;
        rules.push({ path: write.path, rights: TREE_WRITE });
        rules.push({ path: path.dirname(write.path), rights: ['remove_dir'] });
        removeDirs.push({ path: path.dirname(write.path), write: write.path });
        break;
    }
  }
  for (const made of makeDirs) {
    const clash = removeDirs.find((removed) => within(made.path, removed.path) || within(removed.path, made.path));
    if (clash) return { ok: false, path: made.write };
  }
  const seen = new Set<string>();
  const unique = rules.filter((rule) => {
    const key = `${rule.path}\0${rule.rights.join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ok: true, rules: unique, precreate };
}

export interface LandlockPlanInput {
  scratchDir: string;
  /**
   * The folder scratch folders are made in. Other calls' scratch folders in it get no rule, so a
   * call can't read or run what another call left there; its own is granted by its write rule.
   */
  scratchRoot?: string;
  /** Neither readable nor writable. */
  denyPaths: readonly string[];
  /** Programs that may not run, by absolute path. */
  denyExec: readonly string[];
  /** Write rules from `planLinuxWrites`; none for a read. */
  writeRules?: readonly LandlockRule[];
  /** A change call, which may also `chmod` and `touch`. */
  change: boolean;
}

export async function buildLandlockPlan(input: LandlockPlanInput, fs: LandlockFs = realLandlockFs): Promise<LandlockPlan> {
  const scratch = path.resolve(input.scratchDir);
  const noRead = input.scratchRoot ? [...input.denyPaths, path.resolve(input.scratchRoot)] : input.denyPaths;
  const rules = await readRules({ noRead, noExec: [scratch, ...input.denyExec] }, fs);
  rules.push({ path: scratch, rights: TREE_WRITE });
  for (const dev of DEV_WRITABLE) rules.push({ path: dev, rights: ['write_file', 'read_file'] });
  rules.push(...(input.writeRules ?? []));
  return { version: 1, rules, change: input.change };
}
