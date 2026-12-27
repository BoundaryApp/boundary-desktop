/**
 * The change ledger (host access phase 2, ADR 0077 §3). Every `host_run` or `write_file` call
 * that changed files becomes an entry: what the call did to each path, what the call left at the
 * path (nothing, a file with its hash, a folder with a listing of what it holds, or a link), and
 * the originals kept for it in the restore area. Entries group into chat turns for the Undo line,
 * and Undo puts the originals back, newest entry first and each entry's files in reverse.
 *
 * A path that differs from what the call left is a conflict: Undo restores everything else and
 * lists it, and a later call with the path in `force` puts it back too, or deletes it when the call
 * created it. A folder the call created is removed with everything in it only when it still holds
 * exactly what the call left; forced, it is removed only when empty, so a created folder that holds
 * anything now can't be forced. Nor can a path whose folder moved after the call (`parentMoved`).
 * Each conflict says whether force is allowed (`canForce`); main refuses force where it isn't.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, promises as fsp, readFileSync, renameSync, type Stats } from 'node:fs';
import path from 'node:path';
import type {
  HostChangeEntry,
  HostChangeFile,
  HostFolderItem,
  HostTurnChanges,
  UndoConflict,
  UndoResult,
  WriteOp,
} from '../../../shared/types/hostBridge';
import { APP_NAME } from '../../../shared/buildIdentity';
import { writeFileAtomic } from '../../fsAtomic';
import { realPathOrNull, removeTree, type KeptOriginal, type RestoreArea } from './restoreArea';

const CHANGES_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Files over this size are compared by size and mtime, not read back for a hash. */
const HASH_LIMIT_BYTES = 64 * 1024 * 1024;
/** A folder holding more items than this isn't listed; Undo asks before removing it. */
const LISTING_LIMIT = 20_000;
const NOTE_PATHS = 20;

/** An entry as stored: the public fields plus what Undo needs. */
interface StoredEntry extends HostChangeEntry {
  kept: KeptOriginal[];
  /**
   * The level in effect when the originals were kept (phase 4). Undo checks a change kept at Full
   * against what Full protects, so stepping back to Standard doesn't strand it. Absent on entries
   * from before phase 4, which were all kept at Standard.
   */
  keptAt?: KeptAtLevel;
  /** Indexes into `kept` already dealt with. */
  done: number[];
  /** The subset of `done` where Undo found nothing to do (a created file already gone). */
  noop?: number[];
  /** Begun but not finished: the call is running, or Boundary quit while it ran. */
  pending?: boolean;
}

export interface HostChangesDeps {
  /** `userData/host-bridge/changes.json`. */
  file: string;
  restore: RestoreArea;
  now?: () => number;
  /** Called after a record, an Undo or an expiry changed the ledger. */
  onChange?: () => void;
  hashLimit?: number;
  /** Metadata-only log line. */
  log?: (message: string, data?: Record<string, unknown>) => void;
  /**
   * Whether Undo must not write to `p` (a real path): the deny lists and start-up items, as the
   * predictor classifies them. `tree`: the write covers everything under `p`.
   */
  /** `keptAt` is the level in effect when the change's originals were kept. */
  protectedPath?: (p: string, tree: boolean, keptAt?: KeptAtLevel) => boolean;
  /** The level in effect now, recorded on each entry as it begins. */
  levelNow?: () => KeptAtLevel;
}

export type KeptAtLevel = 'off' | 'standard' | 'full';

export type RecordInput = Omit<HostChangeEntry, 'files' | 'undoneAt'> & { kept: KeptOriginal[] };

/**
 * Files an Undo put back, told to the chat's agent on its next turn. Stored in the ledger file
 * under `notes`, by stored session id, so a quit before that turn doesn't lose it.
 */
interface RestoredNote {
  /** The first change of the turns that were undone. */
  at: string;
  paths: string[];
}

function validNote(n: unknown): n is RestoredNote {
  const x = n as Partial<RestoredNote> | null;
  return !!x && typeof x === 'object' && isString(x.at) && Array.isArray(x.paths) && x.paths.length > 0 && x.paths.every(isString);
}

type AfterState = Pick<
  HostChangeFile,
  'afterKind' | 'afterHash' | 'afterSize' | 'afterMtimeMs' | 'afterMode' | 'afterTarget' | 'afterListing'
>;

const ABSENT: AfterState = {
  afterKind: 'absent',
  afterHash: null,
  afterSize: null,
  afterMtimeMs: null,
  afterTarget: null,
  afterListing: null,
};

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function isString(v: unknown): v is string {
  return typeof v === 'string';
}

/** Whether a loaded record has the shape the ledger reads. */
function validEntry(e: unknown): e is StoredEntry {
  const x = e as Partial<StoredEntry> | null;
  return (
    !!x &&
    typeof x === 'object' &&
    isString(x.id) &&
    x.id.length > 0 &&
    isString(x.at) &&
    isString(x.command) &&
    isString(x.cwd) &&
    (x.tool === 'host_run' || x.tool === 'write_file') &&
    (x.sessionId === null || isString(x.sessionId)) &&
    (x.turnKey === null || isString(x.turnKey)) &&
    (x.undoneAt === null || isString(x.undoneAt)) &&
    Array.isArray(x.files) &&
    Array.isArray(x.kept) &&
    Array.isArray(x.done) &&
    x.files.length === x.kept.length &&
    x.files.every((f) => !!f && isString(f.path) && isString(f.op)) &&
    x.kept.every((k) => !!k && isString(k.path) && isString(k.op) && typeof k.existed === 'boolean')
  );
}

export class HostChanges {
  private stored: StoredEntry[] | null = null;
  /** Pending entries found on disk at load: their call died with the last run. */
  private readonly orphaned = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();
  private readonly notes = new Map<string, RestoredNote>();
  private readonly now: () => number;
  private readonly hashLimit: number;

  constructor(private readonly deps: HostChangesDeps) {
    this.now = deps.now ?? Date.now;
    this.hashLimit = deps.hashLimit ?? HASH_LIMIT_BYTES;
  }

  /** Oldest first. Read from disk on first use. */
  private all(): StoredEntry[] {
    if (!this.stored) this.stored = this.load();
    return this.stored;
  }

  private load(): StoredEntry[] {
    let text: string;
    try {
      text = readFileSync(this.deps.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.setAside('unreadable', false);
      return [];
    }
    let parsed: { entries?: unknown; notes?: unknown };
    try {
      parsed = JSON.parse(text) as { entries?: unknown; notes?: unknown };
    } catch {
      this.setAside('not JSON', true);
      return [];
    }
    const entries = parsed?.entries;
    if (!Array.isArray(entries)) {
      this.setAside('no entries list', true);
      return [];
    }
    const valid = entries.filter(validEntry);
    // A file from before notes were stored has no `notes`.
    const notes = parsed.notes && typeof parsed.notes === 'object' ? Object.entries(parsed.notes) : [];
    const validNotes = notes.filter(([, n]) => validNote(n)) as [string, RestoredNote][];
    const invalid = entries.length - valid.length + notes.length - validNotes.length;
    if (invalid > 0) this.setAside(`${invalid} invalid entries or notes`, false);
    for (const [sessionId, note] of validNotes) this.notes.set(sessionId, note);
    for (const e of valid) if (e.pending) this.orphaned.add(e.id);
    return valid;
  }

  /** Keeps a bad ledger file as `changes.json.bad-<time>` so nothing is lost silently. */
  private setAside(why: string, move: boolean): void {
    const aside = `${this.deps.file}.bad-${this.now()}`;
    try {
      if (move) renameSync(this.deps.file, aside);
      else copyFileSync(this.deps.file, aside);
    } catch {
      // The log line below still says it happened.
    }
    this.deps.log?.('change ledger file was invalid', { why, keptAs: path.basename(aside) });
  }

  /** Runs `fn` after every earlier mutation has finished. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch((): void => undefined);
    return next;
  }

  private async persist(): Promise<void> {
    await fsp.mkdir(path.dirname(this.deps.file), { recursive: true });
    const entries = this.all();
    await writeFileAtomic(this.deps.file, JSON.stringify({ version: 1, entries, notes: Object.fromEntries(this.notes) }));
  }

  private async hashOf(p: string): Promise<string> {
    return createHash('sha256').update(await fsp.readFile(p)).digest('hex');
  }

  /**
   * What is at `p` now, in the form kept for the after-state. Never throws: a path Boundary can't
   * read (no permission, or it changed while being read) is `unknown`, which never matches.
   */
  private async snapshot(p: string, meta = false): Promise<AfterState> {
    try {
      return await this.readState(p, meta);
    } catch {
      return { ...ABSENT, afterKind: 'unknown' };
    }
  }

  /** `meta`: a folder is read as its mode and mtime, not listed (a `modify` of a folder). */
  private async readState(p: string, meta: boolean): Promise<AfterState> {
    let stat: Stats;
    try {
      stat = await fsp.lstat(p);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return ABSENT;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      return { ...ABSENT, afterKind: 'link', afterTarget: await fsp.readlink(p) };
    }
    if (stat.isDirectory() && meta) {
      return { ...ABSENT, afterKind: 'folder', afterMode: stat.mode & 0o7777, afterMtimeMs: stat.mtimeMs };
    }
    if (stat.isDirectory()) {
      return { ...ABSENT, afterKind: 'folder', afterListing: await this.listing(p) };
    }
    return {
      ...ABSENT,
      afterKind: 'file',
      afterSize: stat.size,
      afterMtimeMs: stat.mtimeMs,
      afterHash: stat.size > this.hashLimit ? null : await this.hashOf(p),
    };
  }

  /** Everything under a folder, sorted by path; null when there are too many items to list. */
  private async listing(root: string): Promise<HostFolderItem[] | null> {
    const items: HostFolderItem[] = [];
    const walk = async (dir: string, prefix: string): Promise<boolean> => {
      for (const name of (await fsp.readdir(dir)).sort()) {
        if (items.length >= LISTING_LIMIT) return false;
        const full = path.join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = await fsp.lstat(full);
        if (stat.isSymbolicLink()) {
          items.push({ path: rel, kind: 'link', size: null, hash: null, mtimeMs: null, target: await fsp.readlink(full) });
        } else if (stat.isDirectory()) {
          items.push({ path: rel, kind: 'folder', size: null, hash: null, mtimeMs: null, target: null });
          if (!(await walk(full, rel))) return false;
        } else {
          const hash = stat.size > this.hashLimit ? null : await this.hashOf(full);
          items.push({ path: rel, kind: 'file', size: stat.size, hash, mtimeMs: hash === null ? stat.mtimeMs : null, target: null });
        }
      }
      return true;
    };
    return (await walk(root, '')) ? items : null;
  }

  /**
   * Writes the entry before the call runs, with its files pending, so a quit mid-call leaves
   * something to undo. Pending entries are hidden from `entries` and Undo refuses them until `finish`.
   */
  async begin(input: RecordInput): Promise<void> {
    const { kept, ...entry } = input;
    const files: HostChangeFile[] = kept.map((k) => ({ path: k.path, op: k.op, ...ABSENT }));
    const keptAt = this.deps.levelNow?.();
    const stored: StoredEntry = { ...entry, files, undoneAt: null, kept, done: [], pending: true, ...(keptAt ? { keptAt } : {}) };
    await this.serial(async () => {
      this.all().push(stored);
      await this.persist();
    });
  }

  /**
   * Reads the after-state from disk and makes the entry visible and undoable, under `owner`'s turn
   * when the entry has none yet. A path it can't read
   * is recorded as `unknown`, so the entry is never left pending; only a failure to write the
   * ledger file rejects, and the entry is finished in memory even then.
   */
  async finish(id: string, owner?: { sessionId: string; turnKey: string }): Promise<HostChangeEntry> {
    const entry = await this.serial(async () => {
      const found = this.all().find((e) => e.id === id);
      if (!found) throw new Error(`No change entry ${id}`);
      // A turn claimed only after the call ran (its `tool.start` arrived late).
      if (owner && found.sessionId === null) {
        found.sessionId = owner.sessionId;
        found.turnKey = owner.turnKey;
      }
      const files: HostChangeFile[] = [];
      for (const item of found.kept) {
        files.push({ path: item.path, op: item.op, ...(await this.snapshot(item.path, item.method === 'meta')) });
        // A folder the call itself created: record where it resolves now.
        if (item.parentReal == null) item.parentReal = await realPathOrNull(path.dirname(item.path)).catch((): null => null);
      }
      found.files = files;
      delete found.pending;
      this.orphaned.delete(id);
      await this.persist();
      return found;
    });
    this.deps.onChange?.();
    return publicEntry(entry);
  }

  /** Forgets a begun entry whose call failed, and drops its originals. */
  async discard(id: string): Promise<void> {
    await this.serial(async () => {
      this.stored = this.all().filter((e) => e.id !== id);
      this.orphaned.delete(id);
      await this.persist();
    });
    await this.deps.restore.drop(id).catch((): void => undefined);
  }

  /** Finishes the entries a previous run left pending, from what is on disk now. Call at start-up. */
  async recoverPending(): Promise<void> {
    this.all();
    for (const id of [...this.orphaned]) await this.finish(id).catch((): void => undefined);
  }

  /** Drops restore folders no entry refers to, so they stop counting against the cap. Start-up only. */
  async dropUnreferenced(folderIds: string[]): Promise<void> {
    const known = new Set(this.all().map((e) => e.id));
    for (const id of folderIds) if (!known.has(id)) await this.deps.restore.drop(id).catch((): void => undefined);
  }

  async record(input: RecordInput): Promise<HostChangeEntry> {
    await this.begin(input);
    return this.finish(input.id);
  }

  /** The changes of each turn of one chat, oldest first. */
  turns(sessionId: string): HostTurnChanges[] {
    const byTurn = new Map<string, StoredEntry[]>();
    for (const entry of this.all()) {
      if (entry.sessionId !== sessionId || entry.turnKey === null) continue;
      const list = byTurn.get(entry.turnKey) ?? [];
      list.push(entry);
      byTurn.set(entry.turnKey, list);
    }
    return [...byTurn].map(([turnKey, entries]) => {
      const paths = new Set(entries.flatMap((e) => e.files.filter((f) => f.op !== 'create-dir').map((f) => f.path)));
      const undone = new Set(
        entries.flatMap((e) =>
          e.kept
            .filter((k, i) => k.op !== 'create-dir' && e.done.includes(i) && !e.noop?.includes(i))
            .map((k) => k.path)
        )
      );
      const allUndone = entries.every((e) => e.undoneAt !== null);
      return {
        sessionId,
        turnKey,
        endedAt: entries.map((e) => e.at).sort().at(-1) as string,
        fileCount: paths.size,
        undoneAt: allUndone ? (entries.map((e) => e.undoneAt as string).sort().at(-1) as string) : null,
        undoneCount: undone.size > 0 ? undone.size : null,
        running: entries.some((e) => e.pending),
      };
    });
  }

  /** Every finished entry, newest first, for Recent changes. */
  entries(): HostChangeEntry[] {
    return this.all().filter((e) => !e.pending).reverse().map(publicEntry);
  }

  undoTurn(sessionId: string, turnKey: string, force: string[] = []): Promise<UndoResult> {
    return this.undo((e) => e.sessionId === sessionId && e.turnKey === turnKey, force);
  }

  undoEntry(id: string, force: string[] = []): Promise<UndoResult> {
    return this.undo((e) => e.id === id, force);
  }

  private undo(select: (e: StoredEntry) => boolean, force: string[]): Promise<UndoResult> {
    return this.serial(async () => {
      const result: UndoResult = { restored: [], conflicts: [] };
      const picked = this.all().filter(select).reverse();
      // A pending entry's call may still be running: refuse the whole Undo rather than race it.
      if (picked.some((e) => e.pending)) return { ...result, pending: true as const };
      try {
        for (const entry of picked) {
          await this.undoEntryItems(entry, force, result);
          if (entry.done.length === entry.kept.length && entry.undoneAt === null) {
            entry.undoneAt = new Date(this.now()).toISOString();
          }
          this.noteRestored(entry, result.restored);
        }
      } finally {
        // Progress survives a failure part-way through.
        if (picked.length > 0) await this.persist().catch((): void => undefined);
      }
      return result;
    }).then(
      (result) => {
        this.deps.onChange?.();
        return result;
      },
      (err) => {
        this.deps.onChange?.();
        throw err;
      }
    );
  }

  /** Checks every item of the entry first, then restores the ones that pass, last first. */
  private async undoEntryItems(entry: StoredEntry, force: string[], result: UndoResult): Promise<void> {
    const plan: Plan[] = [];
    for (let i = 0; i < entry.kept.length; i++) {
      plan[i] = entry.done.includes(i) ? 'noop' : await this.check(entry, i, force, result);
    }
    for (let i = entry.kept.length - 1; i >= 0; i--) {
      if (plan[i] === 'conflict' || entry.done.includes(i)) continue;
      const item = entry.kept[i];
      // Checked just before acting: an earlier item of this entry may have put the folder back.
      if (plan[i] !== 'noop' && (await this.parentMoved(item, entry.keptAt))) {
        addConflict(result, { path: item.path, op: conflictOp(item), why: 'moved', canForce: false });
        continue;
      }
      const acted = plan[i] === 'noop' ? false : await this.restoreItem(entry, item, plan[i] === 'force');
      if (acted === null) {
        // A created folder that gained something between the check and now.
        addConflict(result, { path: item.path, op: conflictOp(item), why: 'changed-since', canForce: false });
        continue;
      }
      entry.done.push(i);
      if (!acted) (entry.noop ??= []).push(i);
      else if (!result.restored.includes(item.path)) result.restored.push(item.path);
    }
  }

  private static createdNew(item: KeptOriginal): boolean {
    return item.method === 'none' && !item.existed;
  }

  private async check(
    entry: StoredEntry,
    index: number,
    force: string[],
    result: UndoResult
  ): Promise<Plan> {
    const item = entry.kept[index];
    // A folder that was there already and a path with nothing stored have nothing to put back.
    if (item.method === 'none' && item.existed) return 'noop';
    const now = await this.snapshot(item.path, item.method === 'meta');
    const created = HostChanges.createdNew(item);
    // Something the call created and somebody deleted since is already undone.
    if (created && now.afterKind === 'absent') return 'noop';
    if (sameState(entry.files[index], now)) return 'restore';
    const canForce = created
      ? now.afterKind === 'file' || now.afterKind === 'link' || (now.afterKind === 'folder' && now.afterListing?.length === 0)
      : item.method !== 'meta' || now.afterKind === 'folder';
    if (canForce && force.includes(item.path)) return 'force';
    addConflict(result, {
      path: item.path,
      op: conflictOp(item),
      why: now.afterKind === 'absent' ? 'missing' : 'changed-since',
      canForce,
    });
    return 'conflict';
  }

  /**
   * Whether Undo must leave the item alone because of where its folder is now: the folder is gone,
   * resolves somewhere other than when the call ran (a folder moved and a link put in its place),
   * or resolves into the deny lists or a start-up item. Force doesn't override it.
   */
  private async parentMoved(item: KeptOriginal, keptAt?: KeptAtLevel): Promise<boolean> {
    let real: string | null;
    try {
      real = await realPathOrNull(path.dirname(item.path));
    } catch {
      return true;
    }
    if (real === null) return true;
    if (item.parentReal !== undefined && real !== item.parentReal) return true;
    const tree = item.isDir || item.op === 'delete-tree' || item.op === 'create-dir';
    return this.deps.protectedPath?.(path.join(real, path.basename(item.path)), tree, keptAt) ?? false;
  }

  /**
   * Returns whether it changed anything; null when a forced created folder isn't empty, which is
   * left alone.
   */
  private async restoreItem(entry: StoredEntry, item: KeptOriginal, forced: boolean): Promise<boolean | null> {
    if (HostChanges.createdNew(item)) {
      if (forced && (await fsp.lstat(item.path).catch((): null => null))?.isDirectory()) {
        try {
          await fsp.rmdir(item.path);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOTEMPTY' || code === 'EEXIST') return null;
          throw err;
        }
        return true;
      }
      // lstat-based: a link at the path is removed itself, never followed.
      await removeTree(item.path);
      return true;
    }
    await this.deps.restore.restore(entry.id, item);
    return true;
  }

  private noteRestored(entry: StoredEntry, restored: string[]): void {
    if (entry.sessionId === null) return;
    const mine = [...restored]
      .reverse()
      .filter((p) => entry.kept.some((k) => k.path === p && k.op !== 'create-dir'));
    if (mine.length === 0) return;
    const current = this.notes.get(entry.sessionId);
    const firstChange = current && current.at < entry.at ? current.at : entry.at;
    const paths = [...new Set([...(current?.paths ?? []), ...mine])];
    this.notes.set(entry.sessionId, { at: firstChange, paths });
  }

  /**
   * What to tell the agent about files an Undo put back; null when there is nothing. The time is
   * the turn's first change. Folders the turn created aren't counted.
   */
  peekRestoredNote(sessionId: string): string | null {
    // Notes load with the ledger file.
    this.all();
    const note = this.notes.get(sessionId);
    if (!note) return null;
    const n = note.paths.length;
    const time = new Date(note.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const shown = note.paths.slice(0, NOTE_PATHS).join(', ');
    return (
      `${APP_NAME} restored ${n} ${plural(n, 'file to how it was', 'files to how they were')} before your turn at ${time}: ` +
      `${shown}${n > NOTE_PATHS ? `, and ${n - NOTE_PATHS} more` : ''}. Re-read them before relying on their contents.`
    );
  }

  /**
   * Forgets the note once the prompt that carried it was accepted; a newer note stays. The note is
   * gone from memory at once; the returned promise settles once the ledger file no longer holds it,
   * and never rejects (a failed save is logged, and the note would be sent again after a restart).
   */
  consumeRestoredNote(sessionId: string, sent: string): Promise<void> {
    const note = this.peekRestoredNote(sessionId) === sent ? this.notes.get(sessionId) : undefined;
    if (!note) return Promise.resolve();
    this.notes.delete(sessionId);
    // Metadata only: the count, never the paths or the chat.
    this.deps.log?.('restored note sent', { files: note.paths.length });
    return this.serial(() => this.persist()).catch((err: unknown) => {
      this.deps.log?.('restored note not saved', { code: (err as NodeJS.ErrnoException)?.code ?? null });
    });
  }

  /** Peek and consume in one step, once the ledger file is saved. */
  async takeRestoredNote(sessionId: string): Promise<string | null> {
    const note = this.peekRestoredNote(sessionId);
    if (note) await this.consumeRestoredNote(sessionId, note);
    return note;
  }

  /** Drops entries 7 days after their turn's latest change, with their originals. */
  expire(now: number): Promise<void> {
    return this.serial(async () => {
      const turnEnd = new Map<string, number>();
      const key = (e: StoredEntry) => (e.sessionId !== null && e.turnKey !== null ? `${e.sessionId}\0${e.turnKey}` : e.id);
      for (const e of this.all()) turnEnd.set(key(e), Math.max(turnEnd.get(key(e)) ?? 0, Date.parse(e.at)));
      const gone = this.all().filter((e) => !e.pending && now - (turnEnd.get(key(e)) as number) > CHANGES_KEEP_MS);
      // A chat that never had another turn: its note goes after the same 7 days.
      const staleNotes = [...this.notes].filter(([, n]) => now - Date.parse(n.at) > CHANGES_KEEP_MS).map(([id]) => id);
      if (gone.length === 0 && staleNotes.length === 0) return false;
      for (const id of staleNotes) this.notes.delete(id);
      this.stored = this.all().filter((e) => !gone.includes(e));
      await this.persist();
      for (const e of gone) await this.deps.restore.drop(e.id).catch((): void => undefined);
      return true;
    }).then((removed) => {
      if (removed) this.deps.onChange?.();
    });
  }
}

/** `force`: the path is in `force` and its conflict allows it. */
type Plan = 'restore' | 'force' | 'noop' | 'conflict';

/** The op Undo reverses: a create whose target was there when the call began is undone as a modify. */
function conflictOp(item: KeptOriginal): WriteOp {
  if (item.method === 'none' && !item.existed) return item.op === 'create-dir' || item.isDir ? 'create-dir' : 'create';
  return item.op === 'create' ? 'modify' : item.op;
}

function addConflict(result: UndoResult, conflict: UndoConflict): void {
  if (!result.conflicts.some((c) => c.path === conflict.path)) result.conflicts.push(conflict);
}

/** Whether what is on disk now is what the call left. */
function sameState(file: HostChangeFile, now: AfterState): boolean {
  // An entry written before `afterKind` existed: read it as a file when it has a size.
  const kind = file.afterKind ?? (file.afterSize === null ? 'absent' : 'file');
  if (kind !== now.afterKind) return false;
  switch (kind) {
    case 'unknown':
      return false;
    case 'absent':
      return true;
    case 'link':
      return file.afterTarget === now.afterTarget;
    case 'file':
      if (file.afterSize !== now.afterSize) return false;
      if (file.afterHash !== null) return file.afterHash === now.afterHash;
      return Math.floor(file.afterMtimeMs ?? -1) === Math.floor(now.afterMtimeMs ?? -2);
    case 'folder':
      if (file.afterMode != null) {
        return file.afterMode === now.afterMode && Math.floor(file.afterMtimeMs ?? -1) === Math.floor(now.afterMtimeMs ?? -2);
      }
      return (
        file.afterListing != null &&
        now.afterListing !== null &&
        JSON.stringify(file.afterListing) === JSON.stringify(now.afterListing)
      );
  }
}

function publicEntry(entry: StoredEntry): HostChangeEntry {
  const { kept: _kept, done: _done, noop: _noop, pending: _pending, ...rest } = entry;
  return { ...rest, files: entry.files.map((f) => ({ ...f })) };
}
