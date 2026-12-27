import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic, writeFileAtomicSync } from '../fsAtomic';

describe('writeFileAtomic', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-atomic-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes a new file and replaces an existing one, leaving no temp file', async () => {
    const file = path.join(dir, 'a.json');
    await writeFileAtomic(file, 'one');
    await writeFileAtomic(file, new TextEncoder().encode('two'));
    expect(await fs.readFile(file, 'utf8')).toBe('two');
    expect(await fs.readdir(dir)).toEqual(['a.json']);
  });

  it('removes the temp file and keeps the old contents when the rename fails', async () => {
    const file = path.join(dir, 'a.json');
    await fs.writeFile(file, 'old');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    await expect(writeFileAtomic(file, 'new')).rejects.toThrow('busy');
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    expect(await fs.readdir(dir)).toEqual(['a.json']);
  });

  it('fails without writing when the folder is missing', async () => {
    await expect(writeFileAtomic(path.join(dir, 'missing', 'a.json'), 'x')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('sets mode regardless of umask', async () => {
    const file = path.join(dir, 'secret');
    const umask = process.umask(0o077);
    try {
      await writeFileAtomic(file, 'x', { mode: 0o640 });
    } finally {
      process.umask(umask);
    }
    expect((await fs.stat(file)).mode & 0o7777).toBe(0o640);
  });

  it('with keepMode, keeps an existing file mode and uses mode for a new file', async () => {
    const kept = path.join(dir, 'kept');
    await fs.writeFile(kept, 'old');
    await fs.chmod(kept, 0o604);
    await writeFileAtomic(kept, 'new', { mode: 0o600, keepMode: true });
    expect((await fs.stat(kept)).mode & 0o7777).toBe(0o604);

    const fresh = path.join(dir, 'fresh');
    await writeFileAtomic(fresh, 'new', { mode: 0o600, keepMode: true });
    expect((await fs.stat(fresh)).mode & 0o7777).toBe(0o600);
  });

  it('lets concurrent writes of one file each land whole', async () => {
    const file = path.join(dir, 'a.json');
    const values = Array.from({ length: 20 }, (_, i) => `value-${i}`.repeat(1000));
    await Promise.all(values.map((value) => writeFileAtomic(file, value)));
    expect(values).toContain(await fs.readFile(file, 'utf8'));
    expect(await fs.readdir(dir)).toEqual(['a.json']);
  });
});

describe('writeFileAtomicSync', () => {
  let dir: string;

  beforeEach(() => {
    dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'fs-atomic-sync-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fsSync.rmSync(dir, { recursive: true, force: true });
  });

  it('writes a new file and replaces an existing one, leaving no temp file', () => {
    const file = path.join(dir, 'a.json');
    writeFileAtomicSync(file, 'one');
    writeFileAtomicSync(file, new TextEncoder().encode('two'));
    expect(fsSync.readFileSync(file, 'utf8')).toBe('two');
    expect(fsSync.readdirSync(dir)).toEqual(['a.json']);
  });

  it('writes through a hidden temp name that differs each time', () => {
    const rename = vi.spyOn(fsSync, 'renameSync');
    const file = path.join(dir, 'a.json');
    writeFileAtomicSync(file, 'one');
    writeFileAtomicSync(file, 'two');
    const temps = rename.mock.calls.map(([from]) => path.relative(dir, String(from)));
    expect(temps).toEqual([
      expect.stringMatching(/^\.a\.json\.[0-9a-f]{12}\.tmp$/),
      expect.stringMatching(/^\.a\.json\.[0-9a-f]{12}\.tmp$/),
    ]);
    expect(temps[0]).not.toBe(temps[1]);
  });

  it('removes the temp file and keeps the old contents when the rename fails', () => {
    const file = path.join(dir, 'a.json');
    fsSync.writeFileSync(file, 'old');
    vi.spyOn(fsSync, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    expect(() => writeFileAtomicSync(file, 'new')).toThrow('busy');
    expect(fsSync.readFileSync(file, 'utf8')).toBe('old');
    expect(fsSync.readdirSync(dir)).toEqual(['a.json']);
  });

  it('fails without writing when the folder is missing', () => {
    expect(() => writeFileAtomicSync(path.join(dir, 'missing', 'a.json'), 'x')).toThrow(/ENOENT/);
    expect(fsSync.readdirSync(dir)).toEqual([]);
  });

  it('sets mode regardless of umask', () => {
    const file = path.join(dir, 'secret');
    const umask = process.umask(0o077);
    try {
      writeFileAtomicSync(file, 'x', { mode: 0o640 });
    } finally {
      process.umask(umask);
    }
    expect(fsSync.statSync(file).mode & 0o7777).toBe(0o640);
  });

  it('with keepMode, keeps an existing file mode and uses mode for a new file', () => {
    const kept = path.join(dir, 'kept');
    fsSync.writeFileSync(kept, 'old');
    fsSync.chmodSync(kept, 0o604);
    writeFileAtomicSync(kept, 'new', { mode: 0o600, keepMode: true });
    expect(fsSync.statSync(kept).mode & 0o7777).toBe(0o604);

    const fresh = path.join(dir, 'fresh');
    writeFileAtomicSync(fresh, 'new', { mode: 0o600, keepMode: true });
    expect(fsSync.statSync(fresh).mode & 0o7777).toBe(0o600);
  });
});
