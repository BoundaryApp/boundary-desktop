/**
 * The restore area: originals of files a `host_run` call is about to change, kept under
 * `userData/host-bridge/restore/<entryId>/` so Undo can put them back byte for byte.
 *
 * Layout: `<root>/<entryId>/manifest.json` (the `KeptOriginal[]`) and `<root>/<entryId>/<index>`
 * for each stored file, link or tree. A file on the same APFS volume as the root is cloned with
 * `/bin/cp -c` (libuv 1.52 returns ENOSYS for COPYFILE_FICLONE_FORCE, so Node can't do it) and
 * costs nothing against the caps. Anything else is a counted copy.
 */
import { execFile } from 'node:child_process';
import { constants as fsConstants, promises as fsp, type Stats } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../../fsAtomic';
import type { PredictedWrite, WriteOp } from './hostRunPredict';
import { volumeOf as defaultVolumeOf } from './volumes';

export const COPY_CAP_PER_CALL = 1024 ** 3;
export const COPY_CAP_TOTAL = 10 * 1024 ** 3;

export interface KeptOriginal {
  path: string;
  op: WriteOp;
  existed: boolean;
  /** Absolute path of the stored original; null when nothing is stored. */
  stored: string | null;
  /** `meta`: a `modify` of a folder (`chmod`, `touch`), which keeps only its mode and times. */
  method: 'clone' | 'copy' | 'none' | 'meta';
  /** Permission bits of the original; null for a symlink or when nothing is stored. */
  mode: number | null;
  bytes: number;
  isDir: boolean;
  /** A `meta` item's access and modification times. */
  atimeMs?: number;
  mtimeMs?: number;
  /**
   * The real path of the item's parent folder when its original was kept, or when the call ended if
   * the folder didn't exist yet; null while it doesn't exist. Undo refuses to write through a parent
   * that resolves anywhere else now.
   */
  parentReal?: string | null;
}

export type KeepResult =
  | { ok: true; kept: KeptOriginal[]; copiedBytes: number }
  | { ok: false; reason: 'network-volume' | 'over-copy-cap' | 'restore-full' | 'original-unreadable' };

export interface RestoreAreaDeps {
  volumeOf?: typeof defaultVolumeOf;
  now?: () => number;
  /** Runs `/bin/cp` with these arguments (no shell); rejects on a non-zero exit. */
  cp?: (args: string[]) => Promise<void>;
  /** Lets tests give a folder inside a tree another `dev`. */
  lstat?: (p: string) => Promise<Stats>;
  copyCapPerCall?: number;
  copyCapTotal?: number;
}

const MANIFEST = 'manifest.json';
/**
 * The start-up sweep leaves entry folders changed this recently: a keep that just finished may not
 * have its ledger entry yet, and another Boundary process may be mid-keep.
 */
const SWEEP_GRACE_MS = 5 * 60 * 1000;

function runCp(args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile('/bin/cp', args, (err) => (err ? reject(err) : resolve()));
  });
}

/** Removes what is at `p` without following a link there; a folder goes with everything in it. */
export async function removeTree(p: string): Promise<void> {
  let st: Stats;
  try {
    st = await fsp.lstat(p);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    if ((st.mode & 0o700) !== 0o700) await fsp.chmod(p, (st.mode & 0o7777) | 0o700);
    for (const name of await fsp.readdir(p)) await removeTree(path.join(p, name));
  }
  await fsp.rm(p, { recursive: true, force: true });
}

class Refusal extends Error {
  constructor(readonly reason: Exclude<KeepResult, { ok: true }>['reason']) {
    super(reason);
  }
}

function isUnreadable(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM';
}

interface Planned {
  write: PredictedWrite;
  stat: Stats | null;
  bytes: number;
  clone: boolean;
}

interface TreeScan {
  bytes: number;
  /** Folders inside the tree on another device than the tree's root. */
  foreignDirs: string[];
}

export class RestoreArea {
  private readonly volumeOf: typeof defaultVolumeOf;
  private readonly lstat: (p: string) => Promise<Stats>;
  private readonly cp: (args: string[]) => Promise<void>;
  private readonly capPerCall: number;
  private readonly capTotal: number;
  private readonly now: () => number;

  constructor(private readonly root: string, deps: RestoreAreaDeps = {}) {
    this.volumeOf = deps.volumeOf ?? defaultVolumeOf;
    this.lstat = deps.lstat ?? ((p: string) => fsp.lstat(p));
    this.cp = deps.cp ?? runCp;
    this.capPerCall = deps.copyCapPerCall ?? COPY_CAP_PER_CALL;
    this.capTotal = deps.copyCapTotal ?? COPY_CAP_TOTAL;
    this.now = deps.now ?? Date.now;
  }

  private entryDir(entryId: string): string {
    if (!entryId || entryId === '.' || entryId === '..' || /[\\/\0]/.test(entryId)) {
      throw new Error(`Invalid restore entry id: ${JSON.stringify(entryId)}`);
    }
    return path.join(this.root, entryId);
  }

  /**
   * Keeps the original of every write that changes or removes something that exists. Checks every
   * write first, then stores, so a refusal writes nothing under `root`.
   */
  private async lstatOrNull(p: string): Promise<Stats | null> {
    try {
      return await this.lstat(p);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  }

  /** Sizes a tree and checks everything in it can be read. */
  private async scan(p: string, st: Stats, rootDev: number, out: TreeScan): Promise<void> {
    if (st.isSymbolicLink()) return;
    if (!st.isDirectory()) {
      await fsp.access(p, fsConstants.R_OK);
      out.bytes += st.size;
      return;
    }
    if (st.dev !== rootDev) out.foreignDirs.push(p);
    for (const name of await fsp.readdir(p)) {
      const child = path.join(p, name);
      await this.scan(child, await this.lstat(child), rootDev, out);
    }
  }

  /**
   * Keeps the original of every write that changes or removes something that exists. Checks every
   * write first, then stores, so a refusal writes nothing under `root`. Throws when the entry id
   * is in use or a path isn't absolute.
   */
  async keep(entryId: string, writes: PredictedWrite[]): Promise<KeepResult> {
    const dir = this.entryDir(entryId);
    for (const w of writes) {
      if (!path.isAbsolute(w.path)) throw new Error(`Restore path must be absolute: ${JSON.stringify(w.path)}`);
    }
    if (await this.lstatOrNull(dir)) throw new Error(`Restore entry already exists: ${entryId}`);
    const rootVolume = await this.volumeOf(this.root);

    const planned: Planned[] = [];
    let copyBytes = 0;
    try {
      for (const write of writes) {
        const stat = await this.lstatOrNull(write.path);
        // A create whose target exists now is kept like a modify. A create-dir over a folder keeps
        // nothing, and a modify of a folder keeps only its mode and times.
        const stores = stat !== null && !(stat.isDirectory() && (write.op === 'create-dir' || write.op === 'modify'));
        if (!stores) {
          planned.push({ write, stat, bytes: 0, clone: false });
          continue;
        }
        const volume = await this.volumeOf(write.path);
        if (volume.network) return { ok: false, reason: 'network-volume' };
        const scan: TreeScan = { bytes: 0, foreignDirs: [] };
        await this.scan(write.path, stat, stat.dev, scan);
        for (const sub of scan.foreignDirs) {
          if ((await this.volumeOf(sub)).network) return { ok: false, reason: 'network-volume' };
        }
        const clone =
          !stat.isSymbolicLink() &&
          scan.foreignDirs.length === 0 &&
          volume.dev === rootVolume.dev &&
          volume.fsType === 'apfs';
        if (!clone) copyBytes += scan.bytes;
        planned.push({ write, stat, bytes: scan.bytes, clone });
      }
    } catch (err) {
      if (isUnreadable(err)) return { ok: false, reason: 'original-unreadable' };
      throw err;
    }
    if (copyBytes > this.capPerCall) return { ok: false, reason: 'over-copy-cap' };
    const before = await this.copiedBytes();
    if (before + copyBytes > this.capTotal) return { ok: false, reason: 'restore-full' };

    await fsp.mkdir(this.root, { recursive: true });
    await fsp.mkdir(dir); // fails if another keep took the id meanwhile
    try {
      const kept: KeptOriginal[] = [];
      let copied = 0;
      for (const [index, plan] of planned.entries()) {
        const item = await this.store(dir, index, plan, (bytes) => {
          if (copied + bytes > this.capPerCall) throw new Refusal('over-copy-cap');
          if (before + copied + bytes > this.capTotal) throw new Refusal('restore-full');
        });
        if (item.method === 'copy') copied += item.bytes;
        item.parentReal = await realPathOrNull(path.dirname(plan.write.path));
        kept.push(item);
      }
      await writeFileAtomic(path.join(dir, MANIFEST), JSON.stringify(kept));
      return { ok: true, kept, copiedBytes: copied };
    } catch (err) {
      await removeTree(dir).catch((): void => undefined);
      if (err instanceof Refusal) return { ok: false, reason: err.reason };
      if (isUnreadable(err)) return { ok: false, reason: 'original-unreadable' };
      throw err;
    }
  }

  /** `admit` throws a Refusal when copying `bytes` more would pass a cap; it runs before any fallback copy. */
  private async store(dir: string, index: number, plan: Planned, admit: (bytes: number) => void): Promise<KeptOriginal> {
    const { write, stat } = plan;
    const none = (existed: boolean): KeptOriginal => ({
      path: write.path,
      op: write.op,
      existed,
      stored: null,
      method: 'none',
      mode: null,
      bytes: 0,
      isDir: false,
    });
    if (!stat || (write.op === 'create-dir' && stat.isDirectory())) {
      const item = none(stat !== null);
      item.isDir = write.op === 'create-dir';
      return item;
    }
    if (write.op === 'modify' && stat.isDirectory()) {
      return {
        ...none(true),
        method: 'meta',
        mode: stat.mode & 0o7777,
        isDir: true,
        atimeMs: stat.atimeMs,
        mtimeMs: stat.mtimeMs,
      };
    }

    const stored = path.join(dir, String(index));
    const isDir = stat.isDirectory();
    if (stat.isSymbolicLink()) {
      await fsp.symlink(await fsp.readlink(write.path), stored);
      return { path: write.path, op: write.op, existed: true, stored, method: 'copy', mode: null, bytes: 0, isDir: false };
    }

    const mode = stat.mode & 0o7777;
    if (plan.clone) {
      try {
        await this.cp(isDir ? ['-c', '-R', '-p', '--', write.path, stored] : ['-c', '-p', '--', write.path, stored]);
        return { path: write.path, op: write.op, existed: true, stored, method: 'clone', mode, bytes: plan.bytes, isDir };
      } catch {
        await removeTree(stored);
      }
    }
    admit(plan.bytes);
    await copyInto(write.path, stored, stat);
    return { path: write.path, op: write.op, existed: true, stored, method: 'copy', mode, bytes: plan.bytes, isDir };
  }

  /**
   * Puts one original back. Items for one entry should be restored in reverse order so a created
   * folder is looked at after the files created in it. A created folder is removed only when empty.
   * A `meta` item sets the folder's mode and times back and never removes or replaces it.
   */
  async restore(entryId: string, item: KeptOriginal): Promise<void> {
    const dir = this.entryDir(entryId);
    if (!path.isAbsolute(item.path)) throw new Error(`Restore path must be absolute: ${JSON.stringify(item.path)}`);
    if (item.stored !== null && !path.resolve(item.stored).startsWith(`${path.resolve(dir)}${path.sep}`)) {
      throw new Error('Stored original is outside its restore entry');
    }
    if (item.method === 'none') {
      if (item.existed) return;
      const current = await this.lstatOrNull(item.path);
      if (!current) return;
      if (current.isDirectory()) {
        if (item.op !== 'create-dir') return;
        try {
          await fsp.rmdir(item.path);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw err;
        }
        return;
      }
      await fsp.rm(item.path, { force: true });
      return;
    }
    if (item.method === 'meta') {
      const current = await this.lstatOrNull(item.path);
      if (!current?.isDirectory()) return;
      if (item.mode !== null) await fsp.chmod(item.path, item.mode);
      if (item.atimeMs !== undefined && item.mtimeMs !== undefined) {
        await fsp.utimes(item.path, item.atimeMs / 1000, item.mtimeMs / 1000);
      }
      return;
    }
    if (!item.stored) throw new Error('Kept original has no stored copy');
    const storedStat = await fsp.lstat(item.stored);
    await fsp.mkdir(path.dirname(item.path), { recursive: true });

    if (storedStat.isSymbolicLink()) {
      await removeTree(item.path);
      await fsp.symlink(await fsp.readlink(item.stored), item.path);
      return;
    }
    if (storedStat.isDirectory()) {
      await removeTree(item.path);
      await copyInto(item.stored, item.path, storedStat);
      if (item.mode !== null) await fsp.chmod(item.path, item.mode);
      return;
    }
    const current = await this.lstatOrNull(item.path);
    if (current?.isDirectory()) await removeTree(item.path);
    const temp = `${item.path}.boundary-restore-${process.pid}`;
    try {
      // copyFile follows a link at its destination, so nothing may be there.
      await fsp.rm(temp, { force: true });
      await fsp.copyFile(item.stored, temp, fsConstants.COPYFILE_EXCL);
      if (item.mode !== null) await fsp.chmod(temp, item.mode);
      await fsp.utimes(temp, storedStat.atime, storedStat.mtime);
      // eslint-disable-next-line no-restricted-syntax -- A restored item: copied from the restore area with its mode and times, not written from data.
      await fsp.rename(temp, item.path);
    } catch (err) {
      await fsp.rm(temp, { force: true }).catch((): void => undefined);
      throw err;
    }
  }

  /** Whether a folder is kept for the entry. */
  async hasEntry(entryId: string): Promise<boolean> {
    return (await this.lstatOrNull(this.entryDir(entryId)).catch((): null => null))?.isDirectory() === true;
  }

  async drop(entryId: string): Promise<void> {
    await removeTree(this.entryDir(entryId));
  }

  /** Entry folders not changed in the last 5 minutes, which the start-up sweep may look at. */
  async settledEntries(): Promise<string[]> {
    let names: string[];
    try {
      names = await fsp.readdir(this.root);
    } catch {
      return [];
    }
    const settled: string[] = [];
    for (const name of names) {
      const stat = await this.lstatOrNull(path.join(this.root, name)).catch((): null => null);
      if (stat && this.now() - stat.mtimeMs > SWEEP_GRACE_MS) settled.push(name);
    }
    return settled;
  }

  /**
   * Removes settled entry folders with no manifest (Boundary quit between storing and writing it).
   * Call at start-up only: a keep in progress also has no manifest yet.
   */
  async sweepOrphans(): Promise<void> {
    for (const name of await this.settledEntries()) {
      const dir = path.join(this.root, name);
      if (await fsp.access(path.join(dir, MANIFEST)).then(() => true, () => false)) continue;
      await removeTree(dir);
    }
  }

  /** The total copy cap this restore area enforces. */
  capBytes(): number {
    return this.capTotal;
  }

  /** Bytes held as copies, summed from the manifests. Clones count nothing. */
  async copiedBytes(): Promise<number> {
    let names: string[];
    try {
      names = await fsp.readdir(this.root);
    } catch {
      return 0;
    }
    let total = 0;
    for (const name of names) {
      try {
        const items = JSON.parse(await fsp.readFile(path.join(this.root, name, MANIFEST), 'utf8')) as KeptOriginal[];
        for (const item of items) if (item.method === 'copy') total += item.bytes;
      } catch {
        // No manifest (an entry being written, or removed meanwhile) holds nothing yet.
      }
    }
    return total;
  }
}

/** The real path of `p`, or null when it doesn't exist. */
export async function realPathOrNull(p: string): Promise<string | null> {
  try {
    return await fsp.realpath(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

async function copyInto(src: string, dst: string, stat: Stats): Promise<void> {
  if (stat.isDirectory()) {
    await fsp.cp(src, dst, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    await fsp.chmod(dst, stat.mode & 0o7777);
  } else {
    await fsp.copyFile(src, dst);
    await fsp.chmod(dst, stat.mode & 0o7777);
    await fsp.utimes(dst, stat.atime, stat.mtime);
  }
}
