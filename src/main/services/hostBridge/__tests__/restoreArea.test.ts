import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fsp, { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PredictedWrite } from '../hostRunPredict';
import { COPY_CAP_PER_CALL, COPY_CAP_TOTAL, RestoreArea, type KeptOriginal } from '../restoreArea';
import { volumeOf, type VolumeInfo } from '../volumes';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const exists = (p: string) => lstat(p).then(() => true, () => false);

let tmp: string;
let work: string;
let root: string;
let smb: string;
let cpCalls: string[][];

/** Fake clone: copies like `cp -c`; the fake volume check decides whether it is called at all. */
async function fakeCp(args: string[]): Promise<void> {
  cpCalls.push(args);
  const recursive = args.includes('-R');
  const [src, dst] = args.slice(-2);
  await cp(src, dst, { recursive, verbatimSymlinks: true, preserveTimestamps: true });
}

function fakeVolumes(overrides: Record<string, Partial<VolumeInfo>> = {}) {
  return async (p: string): Promise<VolumeInfo> => {
    if (p === smb || p.startsWith(`${smb}${path.sep}`)) {
      return { mountPoint: smb, fsType: 'smbfs', network: true, dev: 2 };
    }
    for (const [prefix, v] of Object.entries(overrides)) {
      if (p.startsWith(prefix)) return { mountPoint: '/', fsType: 'apfs', network: false, dev: 1, ...v };
    }
    return { mountPoint: '/', fsType: 'apfs', network: false, dev: 1 };
  };
}

function area(deps: ConstructorParameters<typeof RestoreArea>[1] = {}) {
  return new RestoreArea(root, { volumeOf: fakeVolumes(), cp: fakeCp, ...deps });
}

const write = (p: string, op: PredictedWrite['op'] = 'modify'): PredictedWrite => ({ path: p, op });

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'restore-area-'));
  work = path.join(tmp, 'work');
  root = path.join(tmp, 'restore');
  smb = path.join(tmp, 'smb');
  await mkdir(work);
  await mkdir(smb);
  cpCalls = [];
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('RestoreArea', () => {
  it('keeps and restores a modified file byte for byte with its mode', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'original\n');
    await chmod(f, 0o640);
    const ra = area({ volumeOf: fakeVolumes({ [root]: { dev: 1 } }) });
    const res = await ra.keep('e1', [write(f)]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.kept[0]).toMatchObject({ existed: true, method: 'clone', mode: 0o640, isDir: false });
    await writeFile(f, 'changed by the agent');
    await chmod(f, 0o600);
    await ra.restore('e1', res.kept[0]);
    expect(sha(await readFile(f))).toBe(sha('original\n'));
    expect((await stat(f)).mode & 0o7777).toBe(0o640);
  });

  it.runIf(process.platform !== 'win32')('gives the manifest the default mode', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'x');
    const umask = process.umask(0o022);
    try {
      expect((await area().keep('e1', [write(f)])).ok).toBe(true);
    } finally {
      process.umask(umask);
    }
    expect((await stat(path.join(root, 'e1', 'manifest.json'))).mode & 0o7777).toBe(0o644);
  });

  it('writes the manifest through a hidden temp file, and removes the entry when that write fails', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'x');
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValue(new Error('busy'));
    try {
      await expect(area().keep('e1', [write(f)])).rejects.toThrow('busy');
      expect(path.basename(String(rename.mock.calls[0][0]))).toMatch(/^\.manifest\.json\.[0-9a-f]+\.tmp$/);
    } finally {
      rename.mockRestore();
    }
    expect(await readdir(root)).toEqual([]);
  });

  it('says whether a folder is kept for an entry, and refuses an id that isn’t one name', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'original\n');
    const ra = area();
    expect(await ra.hasEntry('e1')).toBe(false);
    expect((await ra.keep('e1', [write(f)])).ok).toBe(true);
    expect(await ra.hasEntry('e1')).toBe(true);
    await ra.drop('e1');
    expect(await ra.hasEntry('e1')).toBe(false);
    await expect(ra.hasEntry('../e1')).rejects.toThrow(/Invalid restore entry id/);
  });

  it('clones with cp -c -p only on the same apfs volume, without a shell', async () => {
    const f = path.join(work, 'a.txt');
    const tree = path.join(work, 'tree');
    await writeFile(f, 'x');
    await mkdir(tree);
    await writeFile(path.join(tree, 'in.txt'), 'y');
    const res = await area().keep('e1', [write(f), write(tree, 'delete-tree')]);
    expect(res.ok).toBe(true);
    expect(cpCalls.map((c) => c.slice(0, -2))).toEqual([['-c', '-p', '--'], ['-c', '-R', '-p', '--']]);
    if (res.ok) expect(res.copiedBytes).toBe(0);
  });

  it('copies, and counts the bytes, when the source is on another volume or not apfs', async () => {
    const f = path.join(work, 'a.txt');
    const g = path.join(work, 'b.txt');
    await writeFile(f, 'x'.repeat(100));
    await writeFile(g, 'y'.repeat(50));
    const ra = area({ volumeOf: fakeVolumes({ [f]: { dev: 7 }, [g]: { fsType: 'exfat' } }) });
    const res = await ra.keep('e1', [write(f), write(g)]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(cpCalls).toEqual([]);
    expect(res.kept.map((k) => k.method)).toEqual(['copy', 'copy']);
    expect(res.copiedBytes).toBe(150);
    expect(await ra.copiedBytes()).toBe(150);
  });

  it('falls back to a counted copy when cp -c fails', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'z'.repeat(64));
    const ra = area({
      cp: async () => {
        throw Object.assign(new Error('cp failed'), { code: 'ENOTSUP' });
      },
    });
    const res = await ra.keep('e1', [write(f)]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.kept[0].method).toBe('copy');
    expect(res.copiedBytes).toBe(64);
    await writeFile(f, 'changed');
    await ra.restore('e1', res.kept[0]);
    expect(await readFile(f, 'utf8')).toBe('z'.repeat(64));
  });

  it('removes a created file on restore and stores nothing for it', async () => {
    const f = path.join(work, 'new.txt');
    const ra = area();
    const res = await ra.keep('e1', [write(f, 'create')]);
    expect(res).toMatchObject({ ok: true });
    if (!res.ok) return;
    expect(res.kept[0]).toMatchObject({ existed: false, method: 'none', stored: null });
    await writeFile(f, 'made by the agent');
    await ra.restore('e1', res.kept[0]);
    expect(await exists(f)).toBe(false);
    await ra.restore('e1', res.kept[0]); // already gone: no error
  });

  it('removes a created folder on restore only when it is empty', async () => {
    const d = path.join(work, 'newdir');
    const inner = path.join(d, 'inner.txt');
    const ra = area();
    const res = await ra.keep('e1', [write(d, 'create-dir'), write(inner, 'create')]);
    if (!res.ok) throw new Error('keep failed');
    await mkdir(d);
    await writeFile(inner, 'x');
    for (const item of [...res.kept].reverse()) await ra.restore('e1', item);
    expect(await exists(d)).toBe(false);

    await mkdir(d);
    await writeFile(path.join(d, 'other.txt'), 'not ours');
    await ra.restore('e1', res.kept[0]);
    expect(await exists(path.join(d, 'other.txt'))).toBe(true);
  });

  it('leaves an existing folder alone for create-dir', async () => {
    const d = path.join(work, 'there');
    await mkdir(d);
    await writeFile(path.join(d, 'f'), 'x');
    const ra = area();
    const res = await ra.keep('e1', [write(d, 'create-dir')]);
    if (!res.ok) throw new Error('keep failed');
    expect(res.kept[0]).toMatchObject({ existed: true, method: 'none' });
    await ra.restore('e1', res.kept[0]);
    expect(await exists(path.join(d, 'f'))).toBe(true);
  });

  it('restores a deleted tree with contents, modes and links', async () => {
    const tree = path.join(work, 'tree');
    await mkdir(path.join(tree, 'sub'), { recursive: true });
    await writeFile(path.join(tree, 'a.txt'), 'A');
    await writeFile(path.join(tree, 'sub', 'b.sh'), '#!/bin/sh\n');
    await chmod(path.join(tree, 'sub', 'b.sh'), 0o755);
    await symlink('a.txt', path.join(tree, 'link'));
    for (const method of ['clone', 'copy'] as const) {
      const ra = area({ volumeOf: fakeVolumes(method === 'copy' ? { [tree]: { dev: 9 } } : {}) });
      const res = await ra.keep(`e-${method}`, [write(tree, 'delete-tree')]);
      if (!res.ok) throw new Error('keep failed');
      expect(res.kept[0]).toMatchObject({ method, isDir: true });
      await rm(tree, { recursive: true });
      await ra.restore(`e-${method}`, res.kept[0]);
      expect(await readFile(path.join(tree, 'sub', 'b.sh'), 'utf8')).toBe('#!/bin/sh\n');
      expect((await stat(path.join(tree, 'sub', 'b.sh'))).mode & 0o7777).toBe(0o755);
      expect(await readlink(path.join(tree, 'link'))).toBe('a.txt');
      await rm(tree, { recursive: true });
      await mkdir(path.join(tree, 'sub'), { recursive: true });
      await writeFile(path.join(tree, 'a.txt'), 'A');
      await writeFile(path.join(tree, 'sub', 'b.sh'), '#!/bin/sh\n');
      await chmod(path.join(tree, 'sub', 'b.sh'), 0o755);
      await symlink('a.txt', path.join(tree, 'link'));
    }
  });

  it('keeps the link itself when the op deletes a symlink', async () => {
    const target = path.join(work, 'target.txt');
    const link = path.join(work, 'link');
    await writeFile(target, 'T');
    await symlink('target.txt', link);
    const ra = area();
    const res = await ra.keep('e1', [write(link, 'delete')]);
    if (!res.ok) throw new Error('keep failed');
    expect(res.kept[0].mode).toBeNull();
    await rm(link);
    await ra.restore('e1', res.kept[0]);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe('target.txt');
    expect(await readFile(target, 'utf8')).toBe('T');
  });

  it('refuses a network volume and writes nothing under root', async () => {
    const ok = path.join(work, 'ok.txt');
    const net = path.join(smb, 'doc.txt');
    await writeFile(ok, 'x');
    await writeFile(net, 'y');
    const res = await area().keep('e1', [write(ok), write(net)]);
    expect(res).toEqual({ ok: false, reason: 'network-volume' });
    expect(await exists(root)).toBe(false);
  });

  it('allows creating a file on a network volume since nothing has to be kept', async () => {
    const res = await area().keep('e1', [write(path.join(smb, 'new.txt'), 'create')]);
    expect(res.ok).toBe(true);
  });

  it('refuses a call over the per-call copy cap, writing nothing', async () => {
    const f = path.join(work, 'big.bin');
    await writeFile(f, Buffer.alloc(2048, 1));
    const ra = area({ volumeOf: fakeVolumes({ [f]: { dev: 9 } }), copyCapPerCall: 1024 });
    expect(await ra.keep('e1', [write(f)])).toEqual({ ok: false, reason: 'over-copy-cap' });
    expect(await exists(root)).toBe(false);
  });

  it('does not count a clone against the caps', async () => {
    const f = path.join(work, 'big.bin');
    await writeFile(f, Buffer.alloc(4096, 1));
    const res = await area({ copyCapPerCall: 1024, copyCapTotal: 1024 }).keep('e1', [write(f)]);
    expect(res.ok).toBe(true);
  });

  it('refuses when the restore area would pass the total cap', async () => {
    const f = path.join(work, 'a.bin');
    const g = path.join(work, 'b.bin');
    await writeFile(f, Buffer.alloc(800, 1));
    await writeFile(g, Buffer.alloc(800, 2));
    const ra = area({
      volumeOf: fakeVolumes({ [work]: { dev: 9 } }),
      copyCapPerCall: 1000,
      copyCapTotal: 1000,
    });
    expect((await ra.keep('e1', [write(f)])).ok).toBe(true);
    expect(await ra.keep('e2', [write(g)])).toEqual({ ok: false, reason: 'restore-full' });
    expect(await exists(path.join(root, 'e2'))).toBe(false);
    await ra.drop('e1');
    expect((await ra.keep('e2', [write(g)])).ok).toBe(true);
  });

  it('refuses and cleans up when a failed clone would copy past the cap', async () => {
    const f = path.join(work, 'a.bin');
    await writeFile(f, Buffer.alloc(2048, 1));
    const ra = area({
      cp: async () => {
        throw new Error('no clone');
      },
      copyCapPerCall: 1024,
    });
    expect(await ra.keep('e1', [write(f)])).toEqual({ ok: false, reason: 'over-copy-cap' });
    expect(await exists(path.join(root, 'e1'))).toBe(false);
  });

  it('round-trips names with spaces, quotes, newlines and non-ASCII through the manifest', async () => {
    const names = ['a b.txt', "c'd", 'é.txt', 'x\ny', 'say "hi"', '-dash', 'star*'];
    const paths = names.map((n) => path.join(work, n));
    for (const [i, p] of paths.entries()) await writeFile(p, `content ${i}`);
    for (const method of ['clone', 'copy'] as const) {
      const ra = area({ volumeOf: fakeVolumes(method === 'copy' ? { [work]: { dev: 9 } } : {}) });
      const res = await ra.keep(`e-${method}`, paths.map((p) => write(p)));
      if (!res.ok) throw new Error('keep failed');
      const manifest = JSON.parse(await readFile(path.join(root, `e-${method}`, 'manifest.json'), 'utf8')) as KeptOriginal[];
      expect(manifest.map((m) => m.path)).toEqual(paths);
      for (const p of paths) await writeFile(p, 'changed');
      for (const item of manifest) await ra.restore(`e-${method}`, item);
      for (const [i, p] of paths.entries()) expect(await readFile(p, 'utf8')).toBe(`content ${i}`);
    }
  });

  it('writes the manifest atomically and sums copiedBytes from manifests', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'x'.repeat(10));
    const ra = area({ volumeOf: fakeVolumes({ [f]: { dev: 9 } }) });
    await ra.keep('e1', [write(f)]);
    expect((await readdir(path.join(root, 'e1'))).sort()).toEqual(['0', 'manifest.json']);
    expect(await ra.copiedBytes()).toBe(10);
    await ra.drop('e1');
    expect(await ra.copiedBytes()).toBe(0);
    expect(await exists(path.join(root, 'e1'))).toBe(false);
  });

  it('keeps a missing modify target as nothing and rejects path-like entry ids', async () => {
    const ra = area();
    const res = await ra.keep('e1', [write(path.join(work, 'gone.txt'))]);
    expect(res).toMatchObject({ ok: true });
    if (res.ok) expect(res.kept[0]).toMatchObject({ existed: false, method: 'none' });
    await expect(ra.keep('../evil', [])).rejects.toThrow(/Invalid restore entry id/);
  });

  it('exports the caps from the plan', () => {
    expect(COPY_CAP_PER_CALL).toBe(1024 ** 3);
    expect(COPY_CAP_TOTAL).toBe(10 * 1024 ** 3);
  });
});

describe('a modify of a folder', () => {
  it('keeps only the mode and times, and restores them without touching the contents', async () => {
    const dir = path.join(work, 'd');
    await mkdir(dir);
    await writeFile(path.join(dir, 'a.txt'), 'a');
    await chmod(dir, 0o755);
    const before = await stat(dir);
    const ra = area();
    const res = await ra.keep('e1', [write(dir)]);
    if (!res.ok) throw new Error('keep refused');
    expect(res.kept[0]).toMatchObject({ method: 'meta', stored: null, bytes: 0, isDir: true, mode: 0o755 });
    expect(cpCalls).toEqual([]);
    expect(await readdir(path.join(root, 'e1'))).toEqual(['manifest.json']);

    await chmod(dir, 0o700);
    await writeFile(path.join(dir, 'later.txt'), 'added after');
    await ra.restore('e1', res.kept[0]);
    const after = await stat(dir);
    expect(after.mode & 0o7777).toBe(0o755);
    expect(Math.floor(after.mtimeMs)).toBe(Math.floor(before.mtimeMs));
    expect((await readdir(dir)).sort()).toEqual(['a.txt', 'later.txt']);
  });

  it('never replaces what is at the path when it is no longer a folder', async () => {
    const dir = path.join(work, 'd');
    await mkdir(dir);
    const ra = area();
    const res = await ra.keep('e1', [write(dir)]);
    if (!res.ok) throw new Error('keep refused');
    await rm(dir, { recursive: true });
    await writeFile(dir, 'a file now');
    await ra.restore('e1', res.kept[0]);
    expect(await readFile(dir, 'utf8')).toBe('a file now');
  });
});

describe('RestoreArea hardening', () => {
  it('drops a kept tree that has a read-only subfolder', async () => {
    const tree = path.join(work, 'tree');
    await mkdir(path.join(tree, 'ro'), { recursive: true });
    await writeFile(path.join(tree, 'ro', 'f.txt'), 'x');
    await chmod(path.join(tree, 'ro'), 0o555);
    try {
      const ra = area({ volumeOf: fakeVolumes({ [tree]: { dev: 9 } }) });
      const res = await ra.keep('e1', [write(tree, 'delete-tree')]);
      if (!res.ok) throw new Error('keep failed');
      expect((await stat(path.join(root, 'e1', '0', 'ro'))).mode & 0o777).toBe(0o555);
      await ra.drop('e1');
      expect(await exists(path.join(root, 'e1'))).toBe(false);
    } finally {
      await chmod(path.join(tree, 'ro'), 0o755);
    }
  });

  it('cleans up a refused keep that had stored a read-only subfolder', async () => {
    const tree = path.join(work, 'tree');
    const big = path.join(work, 'big.bin');
    await mkdir(path.join(tree, 'ro'), { recursive: true });
    await writeFile(path.join(tree, 'ro', 'f.txt'), 'x');
    await chmod(path.join(tree, 'ro'), 0o555);
    await writeFile(big, Buffer.alloc(2048, 1));
    try {
      const failClone = async (): Promise<void> => {
        throw new Error('no clone');
      };
      const ra = area({ cp: failClone, copyCapPerCall: 1024 * 1024 });
      const small = await ra.keep('ok', [write(tree, 'delete-tree')]);
      expect(small.ok).toBe(true);
      await ra.drop('ok');
      const ra2 = area({
        cp: async (args) => {
          if (args.includes('-R')) return fakeCp(args);
          throw new Error('no clone');
        },
        copyCapPerCall: 1024,
      });
      expect(await ra2.keep('e2', [write(tree, 'delete-tree'), write(big)])).toEqual({ ok: false, reason: 'over-copy-cap' });
      expect(await exists(path.join(root, 'e2'))).toBe(false);
    } finally {
      await chmod(path.join(tree, 'ro'), 0o755);
    }
  });

  it('checks the caps before a fallback copy starts', async () => {
    const f = path.join(work, 'a.bin');
    await writeFile(f, Buffer.alloc(4096, 1));
    const ra = area({
      cp: async () => {
        throw new Error('no clone');
      },
      copyCapPerCall: 1024,
    });
    const res = await ra.keep('e1', [write(f)]);
    expect(res).toEqual({ ok: false, reason: 'over-copy-cap' });
    expect(await exists(root)).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it('rejects a stored path outside the entry and a relative item path', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'x');
    const ra = area();
    const res = await ra.keep('e1', [write(f)]);
    if (!res.ok) throw new Error('keep failed');
    const item = res.kept[0];
    await expect(ra.restore('e1', { ...item, stored: path.join(root, 'e1', '..', 'e2', '0') })).rejects.toThrow(/outside/);
    await expect(ra.restore('e1', { ...item, stored: f })).rejects.toThrow(/outside/);
    await expect(ra.restore('e1', { ...item, path: 'relative.txt' })).rejects.toThrow(/absolute/);
    await expect(ra.keep('e2', [write('relative.txt')])).rejects.toThrow(/absolute/);
  });

  it('refuses a reused entry id', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'x');
    const ra = area();
    expect((await ra.keep('e1', [write(f)])).ok).toBe(true);
    await expect(ra.keep('e1', [write(f)])).rejects.toThrow(/already exists/);
    expect(await exists(path.join(root, 'e1', 'manifest.json'))).toBe(true);
  });

  it('returns original-unreadable for a file with mode 000 and writes nothing', async () => {
    const f = path.join(work, 'secret.txt');
    await writeFile(f, 'x');
    await chmod(f, 0o000);
    try {
      expect(await area().keep('e1', [write(f)])).toEqual({ ok: false, reason: 'original-unreadable' });
      expect(await exists(root)).toBe(false);
    } finally {
      await chmod(f, 0o644);
    }
  });

  it('copies a tree with a folder on another device and refuses one on a network volume', async () => {
    const tree = path.join(work, 'tree');
    const sub = path.join(tree, 'mounted');
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(sub, 'f.txt'), 'abc');
    const foreignLstat = async (p: string): Promise<Stats> => {
      const st = await lstat(p);
      return p === sub ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: 99 }) : st;
    };
    const ra = area({ lstat: foreignLstat });
    const res = await ra.keep('e1', [write(tree, 'delete-tree')]);
    if (!res.ok) throw new Error('keep failed');
    expect(res.kept[0].method).toBe('copy');
    expect(res.copiedBytes).toBe(3);
    expect(cpCalls).toEqual([]);

    const net = area({
      lstat: foreignLstat,
      volumeOf: async (p) =>
        p === sub
          ? { mountPoint: sub, fsType: 'nfs', network: true, dev: 99 }
          : { mountPoint: '/', fsType: 'apfs', network: false, dev: 1 },
    });
    expect(await net.keep('e2', [write(tree, 'delete-tree')])).toEqual({ ok: false, reason: 'network-volume' });
    expect(await exists(path.join(root, 'e2'))).toBe(false);
  });

  it('sweeps entry folders that have no manifest, once they have settled', async () => {
    const f = path.join(work, 'a.txt');
    await writeFile(f, 'x');
    let clock = Date.now();
    const ra = area({ now: () => clock });
    await ra.keep('good', [write(f)]);
    await mkdir(path.join(root, 'orphan', 'ro'), { recursive: true });
    await writeFile(path.join(root, 'orphan', '0'), 'half');
    await chmod(path.join(root, 'orphan', 'ro'), 0o555);
    await ra.sweepOrphans();
    expect((await readdir(root)).sort()).toEqual(['good', 'orphan']);
    expect(await ra.settledEntries()).toEqual([]);
    clock += 5 * 60 * 1000 + 1000;
    expect((await ra.settledEntries()).sort()).toEqual(['good', 'orphan']);
    await ra.sweepOrphans();
    expect(await readdir(root)).toEqual(['good']);
    await new RestoreArea(path.join(tmp, 'never-made')).sweepOrphans();
  });
});

describe.runIf(process.platform === 'darwin')('RestoreArea with the real /bin/cp -c and volumes', () => {
  it('clones a small file and restores it', async () => {
    const f = path.join(work, 'real.txt');
    await writeFile(f, 'real original');
    const ra = new RestoreArea(root, { volumeOf });
    const res = await ra.keep('real', [write(f)]);
    if (!res.ok) throw new Error('keep failed');
    expect(res.kept[0].method).toBe('clone');
    expect(res.copiedBytes).toBe(0);
    await writeFile(f, 'changed');
    await ra.restore('real', res.kept[0]);
    expect(await readFile(f, 'utf8')).toBe('real original');
    await new Promise<void>((resolve, reject) =>
      execFile('/bin/cp', ['-c', '-p', f, path.join(tmp, 'direct.txt')], (e) => (e ? reject(e) : resolve())),
    );
  });
});
