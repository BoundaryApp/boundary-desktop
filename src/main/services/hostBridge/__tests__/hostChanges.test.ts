import { createHash } from 'node:crypto';
import fsp, { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { HostChanges } from '../hostChanges';
import { RestoreArea } from '../restoreArea';
import type { PredictedWrite } from '../hostRunPredict';
import type { VolumeInfo } from '../volumes';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-07T10:00:00Z');
const sha = (b: string) => createHash('sha256').update(b).digest('hex');
const exists = (p: string) => lstat(p).then(() => true, () => false);

let tmp: string;
let work: string;
let restore: RestoreArea;
let ledgerFile: string;
let clock: number;
let changed: Mock<() => void>;
let nextId: number;

const volumeOf = async (): Promise<VolumeInfo> => ({ mountPoint: '/', fsType: 'apfs', network: false, dev: 1 });
async function fakeCp(args: string[]): Promise<void> {
  const [src, dst] = args.slice(-2);
  await cp(src, dst, { recursive: args.includes('-R'), verbatimSymlinks: true, preserveTimestamps: true });
}

function ledger(): HostChanges {
  return new HostChanges({ file: ledgerFile, restore, now: () => clock, onChange: changed });
}

/** One call: keeps the originals, runs `act`, records the entry. */
async function call(
  changes: HostChanges,
  writes: PredictedWrite[],
  act: () => Promise<void>,
  extra: { sessionId?: string | null; turnKey?: string | null; command?: string } = {}
) {
  const id = `e${nextId++}`;
  const kept = await restore.keep(id, writes);
  if (!kept.ok) throw new Error('keep refused');
  await act();
  clock += 1000;
  return changes.record({
    id,
    at: new Date(clock).toISOString(),
    command: extra.command ?? 'cmd',
    cwd: work,
    tool: 'host_run',
    sessionId: extra.sessionId === undefined ? 's1' : extra.sessionId,
    turnKey: extra.turnKey === undefined ? 't1' : extra.turnKey,
    kept: kept.kept,
  });
}

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'host-changes-'));
  work = path.join(tmp, 'work');
  await mkdir(work);
  restore = new RestoreArea(path.join(tmp, 'restore'), { volumeOf, cp: fakeCp });
  ledgerFile = path.join(tmp, 'host-bridge', 'changes.json');
  clock = T0;
  nextId = 1;
  changed = vi.fn<() => void>();
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('HostChanges', () => {
  it('reads the after-state, persists it and broadcasts', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'one');
    const c = ledger();
    const entry = await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, 'two'));
    expect(entry.files).toEqual([
      {
        path: f,
        op: 'modify',
        afterKind: 'file',
        afterHash: sha('two'),
        afterSize: 3,
        afterMtimeMs: expect.any(Number),
        afterTarget: null,
        afterListing: null,
      },
    ]);
    expect(entry.undoneAt).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(ledger().entries().map((e) => e.id)).toEqual([entry.id]);
  });

  it.runIf(process.platform !== 'win32')('gives the ledger file the default mode, new or replaced', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'one');
    const c = ledger();
    const umask = process.umask(0o022);
    try {
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, 'two'));
      expect((await stat(ledgerFile)).mode & 0o7777).toBe(0o644);
      await chmod(ledgerFile, 0o600);
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, 'three'));
      expect((await stat(ledgerFile)).mode & 0o7777).toBe(0o644);
    } finally {
      process.umask(umask);
    }
  });

  it('keeps the old ledger file and leaves no temp file when a write fails', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'one');
    const c = ledger();
    await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, 'two'));
    const before = await readFile(ledgerFile, 'utf8');
    const failRename = async () => {
      // From here on: keeping the originals renames a file of its own first.
      vi.spyOn(fsp, 'rename').mockRejectedValue(new Error('busy'));
    };
    try {
      await expect(call(c, [{ path: f, op: 'modify' }], failRename)).rejects.toThrow('busy');
    } finally {
      vi.restoreAllMocks();
    }
    expect(await readFile(ledgerFile, 'utf8')).toBe(before);
    expect(await readdir(path.dirname(ledgerFile))).toEqual(['changes.json']);
  });

  it('restores the state before the first of two calls that edit the same file', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'original');
    const c = ledger();
    await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, 'first'));
    await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, 'second'));
    expect(c.turns('s1')).toMatchObject([{ turnKey: 't1', fileCount: 1, undoneAt: null }]);
    const result = await c.undoTurn('s1', 't1');
    expect(result).toEqual({ restored: [f], conflicts: [] });
    expect(await readFile(f, 'utf8')).toBe('original');
    expect(c.turns('s1')[0]).toMatchObject({ undoneAt: expect.any(String), undoneCount: 1 });
  });

  it('lists a file edited after the turn as a conflict, leaves it, and restores it with force', async () => {
    const a = path.join(work, 'a.txt');
    const b = path.join(work, 'b.txt');
    await writeFile(a, 'a0');
    await writeFile(b, 'b0');
    const c = ledger();
    const entry = await call(c, [{ path: a, op: 'modify' }, { path: b, op: 'modify' }], async () => {
      await writeFile(a, 'a1');
      await writeFile(b, 'b1');
    });
    await writeFile(a, 'edited by the user');
    const result = await c.undoEntry(entry.id);
    expect(result).toEqual({ restored: [b], conflicts: [{ path: a, why: 'changed-since', op: 'modify', canForce: true }] });
    expect(await readFile(a, 'utf8')).toBe('edited by the user');
    expect(await readFile(b, 'utf8')).toBe('b0');
    expect(c.entries()[0].undoneAt).toBeNull();

    const forced = await c.undoEntry(entry.id, [a]);
    expect(forced).toEqual({ restored: [a], conflicts: [] });
    expect(await readFile(a, 'utf8')).toBe('a0');
    expect(c.entries()[0].undoneAt).not.toBeNull();
  });

  it('reports a file the turn changed that is gone now as missing', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'x');
    const c = ledger();
    await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, 'y'));
    await rm(f);
    expect(await c.undoTurn('s1', 't1')).toEqual({ restored: [], conflicts: [{ path: f, why: 'missing', op: 'modify', canForce: true }] });
  });

  it('removes a created file and folder, and never removes a created folder that holds something else', async () => {
    const dir = path.join(work, 'out');
    const f = path.join(dir, 'new.txt');
    const c = ledger();
    await call(
      c,
      [{ path: dir, op: 'create-dir' }, { path: f, op: 'create' }],
      async () => {
        await mkdir(dir);
        await writeFile(f, 'hi');
      }
    );
    expect(await c.undoTurn('s1', 't1')).toEqual({ restored: [f, dir], conflicts: [] });
    expect(await exists(dir)).toBe(false);

    const dir2 = path.join(work, 'keep');
    const mine = path.join(dir2, 'mine.txt');
    await call(c, [{ path: dir2, op: 'create-dir' }], () => mkdir(dir2), { turnKey: 't2' });
    await writeFile(mine, 'not from the turn');
    const kept = { path: dir2, why: 'changed-since', op: 'create-dir', canForce: false };
    expect(await c.undoTurn('s1', 't2')).toEqual({ restored: [], conflicts: [kept] });
    expect(await c.undoTurn('s1', 't2', [dir2])).toEqual({ restored: [], conflicts: [kept] });
    expect(await exists(mine)).toBe(true);
  });

  it('puts a deleted tree back', async () => {
    const tree = path.join(work, 'tree');
    await mkdir(tree);
    await writeFile(path.join(tree, 'a.txt'), 'a');
    const c = ledger();
    await call(c, [{ path: tree, op: 'delete-tree' }], () => rm(tree, { recursive: true }));
    expect((await c.undoTurn('s1', 't1')).restored).toEqual([tree]);
    expect(await readFile(path.join(tree, 'a.txt'), 'utf8')).toBe('a');
  });

  it('counts each path once per turn and keeps turns and chats apart', async () => {
    const a = path.join(work, 'a.txt');
    const b = path.join(work, 'b.txt');
    await writeFile(a, '0');
    await writeFile(b, '0');
    const c = ledger();
    await call(c, [{ path: a, op: 'modify' }], () => writeFile(a, '1'));
    await call(c, [{ path: a, op: 'modify' }, { path: b, op: 'modify' }], async () => {
      await writeFile(a, '2');
      await writeFile(b, '2');
    });
    await call(c, [{ path: b, op: 'modify' }], () => writeFile(b, '3'), { turnKey: 't2' });
    await call(c, [{ path: b, op: 'modify' }], () => writeFile(b, '4'), { sessionId: 's2', turnKey: 't3' });
    await call(c, [{ path: b, op: 'modify' }], () => writeFile(b, '5'), { sessionId: null, turnKey: null });
    expect(c.turns('s1').map((t) => [t.turnKey, t.fileCount])).toEqual([['t1', 2], ['t2', 1]]);
    expect(c.turns('s2')).toHaveLength(1);
    expect(c.entries()).toHaveLength(5);
    expect(c.entries()[0].sessionId).toBeNull();
  });

  it('gives the restored-files note once, with the paths', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, '0');
    const c = ledger();
    await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
    expect(await c.takeRestoredNote('s1')).toBeNull();
    await c.undoTurn('s1', 't1');
    const note = await c.takeRestoredNote('s1');
    expect(note).toMatch(/^Boundary restored 1 file to how it was before your turn at .+: /);
    expect(note).toContain(f);
    expect(note).toMatch(/Re-read them before relying on their contents\.$/);
    expect(await c.takeRestoredNote('s1')).toBeNull();
  });

  it('names at most 20 paths in the note', async () => {
    const c = ledger();
    const files = Array.from({ length: 22 }, (_, i) => path.join(work, `f${i}.txt`));
    await Promise.all(files.map((f) => writeFile(f, '0')));
    await call(c, files.map((p) => ({ path: p, op: 'modify' as const })), () =>
      Promise.all(files.map((f) => writeFile(f, '1'))).then((): void => undefined)
    );
    await c.undoTurn('s1', 't1');
    const note = (await c.takeRestoredNote('s1'))!;
    expect(note).toContain('restored 22 files');
    expect(note).toContain(files[19]);
    expect(note).not.toContain(files[20]);
  });

  it('gives no note for an entry with no chat', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, '0');
    const c = ledger();
    const e = await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'), { sessionId: null, turnKey: null });
    await c.undoEntry(e.id);
    expect(await c.takeRestoredNote('s1')).toBeNull();
  });

  it('expires entries 7 days after the turn ended and drops their originals', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, '0');
    const c = ledger();
    const e = await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
    const at = Date.parse(e.at);
    changed.mockClear();
    await c.expire(at + 7 * DAY);
    expect(c.entries()).toHaveLength(1);
    await c.expire(at + 7 * DAY + 1);
    expect(c.entries()).toHaveLength(0);
    expect(await exists(path.join(tmp, 'restore', e.id))).toBe(false);
    expect(ledger().entries()).toHaveLength(0);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('undoes an entry from a fresh instance reading the persisted ledger', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'before');
    await call(ledger(), [{ path: f, op: 'modify' }], () => writeFile(f, 'after'));
    const fresh = ledger();
    expect(fresh.turns('s1')).toHaveLength(1);
    expect(await fresh.undoTurn('s1', 't1')).toEqual({ restored: [f], conflicts: [] });
    expect(await readFile(f, 'utf8')).toBe('before');
    expect(ledger().entries()[0].undoneAt).not.toBeNull();
  });

  it('decides by size and mtime for a file over the hash limit', async () => {
    const f = path.join(work, 'big.bin');
    await writeFile(f, 'a');
    const c = new HostChanges({ file: ledgerFile, restore, now: () => clock, onChange: changed, hashLimit: 2 });
    const id = 'big';
    const kept = await restore.keep(id, [{ path: f, op: 'modify' }]);
    if (!kept.ok) throw new Error('keep');
    await writeFile(f, 'bbb');
    const e = await c.record({ id, at: new Date(clock).toISOString(), command: 'c', cwd: work, tool: 'host_run', sessionId: 's1', turnKey: 't1', kept: kept.kept });
    expect(e.files[0].afterHash).toBeNull();
    expect(e.files[0].afterSize).toBe(3);
    await utimes(f, new Date(0), new Date(0));
    expect((await c.undoEntry(id)).conflicts).toEqual([{ path: f, why: 'changed-since', op: 'modify', canForce: true }]);
  });

  describe('an entry begun before its call ended', () => {
    async function begun(id = 'p1') {
      const f = path.join(work, 'a.txt');
      await writeFile(f, 'before');
      const kept = await restore.keep(id, [{ path: f, op: 'modify' }]);
      if (!kept.ok) throw new Error('keep refused');
      await ledger().begin({ id, at: new Date(clock).toISOString(), command: 'c', cwd: work, tool: 'host_run', sessionId: 's1', turnKey: 't1', kept: kept.kept });
      return f;
    }

    it('is hidden and not undoable while pending', async () => {
      const f = await begun();
      const c = ledger();
      expect(c.entries()).toEqual([]);
      expect(c.turns('s1')).toMatchObject([{ turnKey: 't1', running: true }]);
      await writeFile(f, 'after');
      expect(await c.undoTurn('s1', 't1')).toEqual({ restored: [], conflicts: [], pending: true });
      expect(await readFile(f, 'utf8')).toBe('after');
    });

    it('is finished from disk by a fresh instance, and Undo restores the originals', async () => {
      const f = await begun();
      await writeFile(f, 'after');
      const fresh = ledger();
      await fresh.recoverPending();
      expect(fresh.entries()[0].files[0].afterHash).toBe(sha('after'));
      expect(changed).toHaveBeenCalled();
      expect(await fresh.undoTurn('s1', 't1')).toEqual({ restored: [f], conflicts: [] });
      expect(await readFile(f, 'utf8')).toBe('before');
      expect(ledger().entries()[0].undoneAt).not.toBeNull();
    });

    it('takes a turn claimed late at finish, and keeps a turn it already has', async () => {
      await begun('p1');
      const c = ledger();
      await c.finish('p1', { sessionId: 's2', turnKey: 'late' });
      expect(c.entries()[0]).toMatchObject({ sessionId: 's1', turnKey: 't1' });

      const f = path.join(work, 'b.txt');
      const kept = await restore.keep('p2', [{ path: f, op: 'create' }]);
      if (!kept.ok) throw new Error('keep refused');
      await c.begin({ id: 'p2', at: new Date(clock).toISOString(), command: 'c', cwd: work, tool: 'host_run', sessionId: null, turnKey: null, kept: kept.kept });
      await c.finish('p2', { sessionId: 's2', turnKey: 'late' });
      expect(ledger().entries()[0]).toMatchObject({ id: 'p2', sessionId: 's2', turnKey: 'late' });
    });

    it('finish makes it visible; discard removes it and its originals', async () => {
      await begun('p1');
      const c = ledger();
      await c.discard('p1');
      expect(ledger().entries()).toEqual([]);
      expect(await exists(path.join(tmp, 'restore', 'p1'))).toBe(false);
    });
  });

  it('undoes a chmod of a folder as its mode only and asks when the folder changed since', async () => {
    const dir = path.join(work, 'd');
    await mkdir(dir);
    await writeFile(path.join(dir, 'a.txt'), 'a');
    await chmod(dir, 0o755);
    const c = ledger();
    const entry = await call(c, [{ path: dir, op: 'modify' }], () => chmod(dir, 0o700));
    expect(entry.files[0]).toMatchObject({ afterKind: 'folder', afterMode: 0o700, afterListing: null });
    expect(await c.undoTurn('s1', 't1')).toEqual({ restored: [dir], conflicts: [] });
    expect((await lstat(dir)).mode & 0o7777).toBe(0o755);
    expect(await readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('a');

    await call(c, [{ path: dir, op: 'modify' }], () => chmod(dir, 0o700), { turnKey: 't2' });
    await writeFile(path.join(dir, 'mine.txt'), 'later work');
    await utimes(dir, new Date(T0 + 5 * DAY), new Date(T0 + 5 * DAY));
    expect((await c.undoTurn('s1', 't2')).conflicts).toMatchObject([{ path: dir, why: 'changed-since', op: 'modify', canForce: true }]);
    expect((await c.undoTurn('s1', 't2', [dir])).restored).toEqual([dir]);
    expect((await lstat(dir)).mode & 0o7777).toBe(0o755);
    expect(await readFile(path.join(dir, 'mine.txt'), 'utf8')).toBe('later work');
  });

  describe('a folder moved or re-pointed after the call', () => {
    let proj: string;
    let elsewhere: string;
    beforeEach(async () => {
      proj = path.join(work, 'proj');
      elsewhere = path.join(tmp, 'LaunchAgents');
      await mkdir(path.join(proj, 'a'), { recursive: true });
      await mkdir(elsewhere);
    });
    const repoint = async () => {
      await rename(path.join(proj, 'a'), path.join(proj, 'b'));
      await symlink(elsewhere, path.join(proj, 'a'));
    };
    const moved = (p: string, op = 'delete') => ({ path: p, op, why: 'moved', canForce: false });

    it('does not put a deleted file back through a parent that is now a link elsewhere, even with force', async () => {
      const x = path.join(proj, 'a', 'x');
      await writeFile(x, 'original');
      const c = ledger();
      await call(c, [{ path: x, op: 'delete' }], () => rm(x));
      await repoint();
      expect(await c.undoTurn('s1', 't1')).toEqual({ restored: [], conflicts: [moved(x)] });
      expect(await c.undoTurn('s1', 't1', [x])).toEqual({ restored: [], conflicts: [moved(x)] });
      expect(await readdir(elsewhere)).toEqual([]);
      expect(c.turns('s1')[0].undoneAt).toBeNull();
    });

    it('does not remove a created folder through a re-pointed parent, even with force', async () => {
      const docs = path.join(proj, 'a', 'Documents');
      await mkdir(path.join(elsewhere, 'Documents'));
      await writeFile(path.join(elsewhere, 'Documents', 'mine.txt'), 'the user’s');
      const c = ledger();
      await call(c, [{ path: docs, op: 'create-dir' }], () => mkdir(docs));
      await repoint();
      expect((await c.undoTurn('s1', 't1', [docs])).conflicts).toEqual([
        { path: docs, op: 'create-dir', why: 'changed-since', canForce: false },
      ]);
      expect(await readFile(path.join(elsewhere, 'Documents', 'mine.txt'), 'utf8')).toBe('the user’s');
    });

    it('refuses when the parent is gone', async () => {
      const x = path.join(proj, 'a', 'x');
      await writeFile(x, 'original');
      const c = ledger();
      await call(c, [{ path: x, op: 'delete' }], () => rm(x));
      await rm(path.join(proj, 'a'), { recursive: true });
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([moved(x)]);
    });

    it('refuses a parent that resolves into a protected folder', async () => {
      const x = path.join(proj, 'a', 'x');
      await writeFile(x, 'original');
      const guarded = await realpath(path.join(proj, 'a'));
      const c = new HostChanges({
        file: ledgerFile,
        restore,
        now: () => clock,
        protectedPath: (p) => p.startsWith(`${guarded}/`),
      });
      await call(c, [{ path: x, op: 'delete' }], () => rm(x));
      expect((await c.undoTurn('s1', 't1', [x])).conflicts).toEqual([moved(x)]);
      expect(await exists(x)).toBe(false);
    });

    it('puts back a change kept at Full after the level drops to Standard', async () => {
      // At Full the Standard list is open, so a change under it is kept; Undo later checks that
      // change against what was protected when it was kept, not the narrower level of today.
      const x = path.join(proj, 'a', 'x');
      await writeFile(x, 'original');
      const standardOnly = await realpath(path.join(proj, 'a'));
      let level: 'standard' | 'full' = 'full';
      const seen: (string | undefined)[] = [];
      const c = new HostChanges({
        file: ledgerFile,
        restore,
        now: () => clock,
        levelNow: () => level,
        protectedPath: (p, _tree, keptAt) => {
          seen.push(keptAt);
          return keptAt !== 'full' && p.startsWith(`${standardOnly}/`);
        },
      });
      await call(c, [{ path: x, op: 'delete' }], () => rm(x));
      level = 'standard';
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([]);
      expect(await readFile(x, 'utf8')).toBe('original');
      expect(seen).toEqual(['full']);
    });

    it('puts a file back after an earlier item of the entry put its folder back', async () => {
      const a = path.join(proj, 'a');
      const x = path.join(a, 'x');
      await writeFile(x, 'original');
      const c = ledger();
      await call(c, [{ path: x, op: 'delete' }, { path: a, op: 'delete-tree' }], () => rm(a, { recursive: true }));
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([]);
      expect(await readFile(x, 'utf8')).toBe('original');
    });

    it('removes a created link without following it', async () => {
      const link = path.join(proj, 'link');
      await writeFile(path.join(elsewhere, 'keep.txt'), 'k');
      const c = ledger();
      await call(c, [{ path: link, op: 'create' }], () => symlink(elsewhere, link));
      expect((await c.undoTurn('s1', 't1')).restored).toEqual([link]);
      expect(await exists(link)).toBe(false);
      expect(await readFile(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('k');
    });
  });

  describe('a path Boundary cannot read when the call ends', () => {
    const locked: string[] = [];
    afterEach(async () => {
      for (const p of locked.splice(0)) await chmod(p, 0o755).catch((): void => undefined);
    });

    it('records an unreadable folder as unknown, finishes the entry and asks at Undo', async () => {
      const dir = path.join(work, 'shut');
      const c = ledger();
      await call(c, [{ path: dir, op: 'create-dir' }], async () => {
        await mkdir(dir);
        await writeFile(path.join(dir, 'a.txt'), 'a');
        await chmod(dir, 0o000);
        locked.push(dir);
      });
      expect(c.entries()[0].files[0].afterKind).toBe('unknown');
      expect(c.turns('s1')[0].running).toBe(false);
      expect(await ledger().undoTurn('s1', 't1')).toMatchObject({ restored: [], conflicts: [{ path: dir }] });
    });

    it('records an unreadable file as unknown and finishes the entry', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, 'before');
      const c = ledger();
      await call(c, [{ path: f, op: 'modify' }], async () => {
        await writeFile(f, 'after');
        await chmod(f, 0o000);
        locked.push(f);
      });
      expect(c.entries()[0].files[0].afterKind).toBe('unknown');
      expect(c.turns('s1')[0].running).toBe(false);
      expect((await c.undoTurn('s1', 't1')).conflicts).toMatchObject([{ path: f, why: 'changed-since', op: 'modify', canForce: true }]);
      await chmod(f, 0o644);
      expect(await readFile(f, 'utf8')).toBe('after');
    });
  });

  describe('folders and failures', () => {
    const jsonOf = (p: string) => readFile(p, 'utf8');

    it('removes a created tree as a whole when it still holds what the call left', async () => {
      const dst = path.join(work, 'newdst');
      const c = ledger();
      await call(c, [{ path: dst, op: 'create-dir' }], async () => {
        await mkdir(path.join(dst, 'sub'), { recursive: true });
        await writeFile(path.join(dst, 'sub', 'a.txt'), 'a');
        await writeFile(path.join(dst, 'b.txt'), 'b');
      });
      expect(await c.undoTurn('s1', 't1')).toEqual({ restored: [dst], conflicts: [] });
      expect(await exists(dst)).toBe(false);
    });

    it('never deletes a created tree edited after the call, even with force', async () => {
      const dst = path.join(work, 'newdst');
      const c = ledger();
      await call(c, [{ path: dst, op: 'create-dir' }], async () => {
        await mkdir(dst);
        await writeFile(path.join(dst, 'b.txt'), 'b');
      });
      await writeFile(path.join(dst, 'b.txt'), 'edited');
      const conflict = { path: dst, why: 'changed-since', op: 'create-dir', canForce: false };
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([conflict]);
      expect((await c.undoTurn('s1', 't1', [dst])).conflicts).toEqual([conflict]);
      expect(await readFile(path.join(dst, 'b.txt'), 'utf8')).toBe('edited');
    });

    it('deletes a created folder the user emptied, with force', async () => {
      const dst = path.join(work, 'newdst');
      const c = ledger();
      await call(c, [{ path: dst, op: 'create-dir' }], async () => {
        await mkdir(dst);
        await writeFile(path.join(dst, 'b.txt'), 'b');
      });
      await rm(path.join(dst, 'b.txt'));
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([
        { path: dst, why: 'changed-since', op: 'create-dir', canForce: true },
      ]);
      expect((await c.undoTurn('s1', 't1', [dst])).restored).toEqual([dst]);
      expect(await exists(dst)).toBe(false);
    });

    it('marks a created file edited after the call as a create, and deletes it with force', async () => {
      const f = path.join(work, 'new.txt');
      const c = ledger();
      await call(c, [{ path: f, op: 'create' }], () => writeFile(f, 'x'));
      await writeFile(f, 'later work');
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([
        { path: f, why: 'changed-since', op: 'create', canForce: true },
      ]);
      expect((await c.undoTurn('s1', 't1', [f])).restored).toEqual([f]);
      expect(await exists(f)).toBe(false);
    });

    it('treats a deleted tree the user recreated as a conflict', async () => {
      const tree = path.join(work, 'tree');
      await mkdir(tree);
      await writeFile(path.join(tree, 'a.txt'), 'original');
      const c = ledger();
      await call(c, [{ path: tree, op: 'delete-tree' }], () => rm(tree, { recursive: true }));
      await mkdir(tree);
      await writeFile(path.join(tree, 'mine.txt'), 'new work');
      expect(await c.undoTurn('s1', 't1')).toEqual({
        restored: [],
        conflicts: [{ path: tree, why: 'changed-since', op: 'delete-tree', canForce: true }],
      });
      expect(await jsonOf(path.join(tree, 'mine.txt'))).toBe('new work');
      expect((await c.undoTurn('s1', 't1', [tree])).restored).toEqual([tree]);
      expect(await jsonOf(path.join(tree, 'a.txt'))).toBe('original');
    });

    it('treats a kept folder edited after the call as a conflict', async () => {
      const tree = path.join(work, 'tree');
      await mkdir(tree);
      await writeFile(path.join(tree, 'a.txt'), 'a');
      const c = ledger();
      // The call failed part-way and left the folder as it was.
      await call(c, [{ path: tree, op: 'delete-tree' }], async () => undefined);
      await writeFile(path.join(tree, 'extra.txt'), 'x');
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([
        { path: tree, why: 'changed-since', op: 'delete-tree', canForce: true },
      ]);
    });

    it('counts a created file the user deleted as undone, not restored and not a conflict', async () => {
      const f = path.join(work, 'new.txt');
      const c = ledger();
      await call(c, [{ path: f, op: 'create' }], () => writeFile(f, 'x'));
      await rm(f);
      expect(await c.undoTurn('s1', 't1')).toEqual({ restored: [], conflicts: [] });
      expect(c.turns('s1')[0].undoneAt).not.toBeNull();
      expect(await c.takeRestoredNote('s1')).toBeNull();
    });

    it('does not count created folders in fileCount or the note', async () => {
      const dir = path.join(work, 'out');
      const f = path.join(dir, 'new.txt');
      const c = ledger();
      await call(c, [{ path: dir, op: 'create-dir' }, { path: f, op: 'create' }], async () => {
        await mkdir(dir);
        await writeFile(f, 'x');
      });
      expect(c.turns('s1')[0].fileCount).toBe(1);
      await c.undoTurn('s1', 't1');
      expect(await c.takeRestoredNote('s1')).toMatch(/restored 1 file to how it was/);
    });

    it('lists a path once when two calls of the turn conflict on it', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      const c = ledger();
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '2'));
      await writeFile(f, 'mine');
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([{ path: f, why: 'changed-since', op: 'modify', canForce: true }]);
    });

    it('keeps the progress of an Undo that throws part-way', async () => {
      const a = path.join(work, 'a.txt');
      const b = path.join(work, 'b.txt');
      await writeFile(a, 'a0');
      await writeFile(b, 'b0');
      const c = ledger();
      await call(c, [{ path: a, op: 'modify' }], () => writeFile(a, 'a1'), { turnKey: 't1' });
      await call(c, [{ path: b, op: 'modify' }], () => writeFile(b, 'b1'), { turnKey: 't1' });
      const real = restore.restore.bind(restore);
      const spy = vi.spyOn(restore, 'restore').mockImplementation(async (id, item) => {
        if (item.path === a) throw new Error('disk error');
        return real(id, item);
      });
      await expect(c.undoTurn('s1', 't1')).rejects.toThrow('disk error');
      spy.mockRestore();
      expect(await readFile(b, 'utf8')).toBe('b0');
      expect(await ledger().undoTurn('s1', 't1')).toEqual({ restored: [a], conflicts: [] });
      expect(await readFile(a, 'utf8')).toBe('a0');
    });

    it('sets a corrupt ledger aside, logs it and drops restore folders nothing refers to', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      await restore.keep('stray', [{ path: f, op: 'modify' }]);
      await mkdir(path.dirname(ledgerFile), { recursive: true });
      await writeFile(ledgerFile, '{"entries": [ not json');
      const log = vi.fn();
      const c = new HostChanges({ file: ledgerFile, restore, now: () => clock, log });
      expect(c.entries()).toEqual([]);
      expect(log).toHaveBeenCalledWith('change ledger file was invalid', { why: 'not JSON', keptAs: `changes.json.bad-${clock}` });
      expect(await exists(`${ledgerFile}.bad-${clock}`)).toBe(true);
      await c.dropUnreferenced(['stray']);
      expect(await exists(path.join(tmp, 'restore', 'stray'))).toBe(false);
    });

    it('drops invalid entries on load and keeps the valid ones', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      await call(ledger(), [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      const saved = JSON.parse(await readFile(ledgerFile, 'utf8'));
      saved.entries.push({ id: 5, nonsense: true });
      await writeFile(ledgerFile, JSON.stringify(saved));
      const log = vi.fn();
      const c = new HostChanges({ file: ledgerFile, restore, now: () => clock, log });
      expect(c.entries()).toHaveLength(1);
      expect(log).toHaveBeenCalledWith('change ledger file was invalid', expect.objectContaining({ why: '1 invalid entries or notes' }));
    });

    it('does not list a create as restored when the call never ran', async () => {
      const f = path.join(work, 'never.txt');
      const kept = await restore.keep('p9', [{ path: f, op: 'create' }]);
      if (!kept.ok) throw new Error('keep refused');
      await ledger().begin({ id: 'p9', at: new Date(clock).toISOString(), command: 'c', cwd: work, tool: 'host_run', sessionId: 's1', turnKey: 't1', kept: kept.kept });
      const fresh = ledger();
      await fresh.recoverPending();
      expect(await fresh.undoTurn('s1', 't1')).toEqual({ restored: [], conflicts: [] });
    });

    it('keeps a modify whose file is gone as a missing conflict', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      const c = ledger();
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      await rm(f);
      expect((await c.undoTurn('s1', 't1')).conflicts).toEqual([{ path: f, why: 'missing', op: 'modify', canForce: true }]);
    });

    it('keeps the note until it is consumed, and consumes only the note that was sent', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      const c = ledger();
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      await c.undoTurn('s1', 't1');
      const note = c.peekRestoredNote('s1')!;
      expect(c.peekRestoredNote('s1')).toBe(note);
      await c.consumeRestoredNote('s1', 'something else');
      expect(c.peekRestoredNote('s1')).toBe(note);
      await c.consumeRestoredNote('s1', note);
      expect(c.peekRestoredNote('s1')).toBeNull();
    });

    it('keeps an unsent note across a restart', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      const c = ledger();
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      await c.undoTurn('s1', 't1');
      const note = c.peekRestoredNote('s1');
      expect(note).toContain(f);
      expect(ledger().peekRestoredNote('s1')).toBe(note);
    });

    it('doesn’t bring back a sent note after a restart', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      const c = ledger();
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      await c.undoTurn('s1', 't1');
      await c.consumeRestoredNote('s1', c.peekRestoredNote('s1')!);
      expect(ledger().peekRestoredNote('s1')).toBeNull();
    });

    it('reads a ledger file written before notes were stored', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      await call(ledger(), [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      const saved = JSON.parse(await readFile(ledgerFile, 'utf8')) as { notes?: unknown };
      delete saved.notes;
      await writeFile(ledgerFile, JSON.stringify(saved));
      const fresh = ledger();
      expect(fresh.peekRestoredNote('s1')).toBeNull();
      expect(fresh.entries()).toHaveLength(1);
      expect((await readdir(path.dirname(ledgerFile))).some((n) => n.includes('.bad-'))).toBe(false);
    });

    it('drops a bad note, keeps the entries and copies the file aside', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      await call(ledger(), [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      const saved = JSON.parse(await readFile(ledgerFile, 'utf8')) as Record<string, unknown>;
      await writeFile(ledgerFile, JSON.stringify({ ...saved, notes: { s1: { at: 5, paths: [] } } }));
      const fresh = ledger();
      expect(fresh.peekRestoredNote('s1')).toBeNull();
      expect(fresh.entries()).toHaveLength(1);
      expect((await readdir(path.dirname(ledgerFile))).some((n) => n.startsWith('changes.json.bad-'))).toBe(true);
    });

    it('drops an unsent note after 7 days, on disk too', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      const c = ledger();
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      await c.undoTurn('s1', 't1');
      await c.expire(clock + 6 * DAY);
      expect(c.peekRestoredNote('s1')).not.toBeNull();
      await c.expire(clock + 8 * DAY);
      expect(c.peekRestoredNote('s1')).toBeNull();
      expect(ledger().peekRestoredNote('s1')).toBeNull();
    });

    it('logs the count, not the paths, when the note goes out, and nothing for a note that wasn’t sent', async () => {
      const f = path.join(work, 'a.txt');
      await writeFile(f, '0');
      const log = vi.fn();
      const c = new HostChanges({ file: ledgerFile, restore, now: () => clock, log });
      await call(c, [{ path: f, op: 'modify' }], () => writeFile(f, '1'));
      await c.undoTurn('s1', 't1');
      await c.consumeRestoredNote('s1', 'something else');
      expect(log).not.toHaveBeenCalledWith('restored note sent', expect.anything());
      await c.consumeRestoredNote('s1', c.peekRestoredNote('s1')!);
      expect(log).toHaveBeenCalledWith('restored note sent', { files: 1 });
      expect(JSON.stringify(log.mock.calls)).not.toContain('a.txt');
    });
  });
});
