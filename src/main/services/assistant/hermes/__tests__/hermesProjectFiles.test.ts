import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ shell: { openPath: vi.fn(), showItemInFolder: vi.fn() } }));
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../hostFolderProject', () => ({ hostFolderProject: vi.fn() }));
vi.mock('../projectSourcesModel', () => ({ sourceFolderRoot: vi.fn(), loadSources: vi.fn() }));

import {
  fileKindLabel,
  isHiddenEntry,
  listFolderLevel,
  openHermesProjectFile,
  openRefusal,
  readFilePreview,
  readHermesProjectFile,
  resolveInsideFolder,
  searchFolderNames,
  searchHermesProjectFiles,
  TEXT_PREVIEW_CAP,
} from '../hermesProjectFiles';
import { shell } from 'electron';
import { persistDebugLog } from '../../../../persistDebugLog';
import { hostFolderProject } from '../hostFolderProject';
import { loadSources, sourceFolderRoot } from '../projectSourcesModel';

const temps: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-files-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const root = tempDir();
  fs.mkdirSync(path.join(root, 'notes'));
  fs.mkdirSync(path.join(root, 'drafts'));
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, 'node_modules'));
  for (const name of ['README.md', 'interview-10.md', 'interview-9.md', '.DS_Store']) {
    fs.writeFileSync(path.join(root, name), 'x');
  }
  fs.writeFileSync(path.join(root, 'notes', 'themes.md'), 'x');
  return root;
}

describe('listFolderLevel (ADR 0078 §4)', () => {
  it('lists subfolders first, then files, by name with numbers in order', async () => {
    const result = await listFolderLevel(folder(), '');
    expect(result.success).toBe(true);
    expect(result.entries?.map((e) => `${e.kind}:${e.name}`)).toEqual([
      'dir:drafts',
      'dir:notes',
      'file:interview-9.md',
      'file:interview-10.md',
      'file:README.md',
    ]);
    expect(result.entries?.every((e) => typeof e.modifiedMs === 'number')).toBe(true);
  });

  it('counts hidden entries and lists them when asked', async () => {
    const root = folder();
    expect((await listFolderLevel(root, '')).hidden).toBe(3);
    const all = await listFolderLevel(root, '', { includeHidden: true });
    expect(all.hidden).toBe(0);
    expect(all.entries?.map((e) => e.name)).toEqual(
      expect.arrayContaining(['.git', 'node_modules', '.DS_Store'])
    );
  });

  it('lists a subfolder and marks a listing cut at the limit', async () => {
    const root = folder();
    expect((await listFolderLevel(root, 'notes')).entries?.map((e) => e.name)).toEqual(['themes.md']);
    const cut = await listFolderLevel(root, '', { limit: 2 });
    expect(cut.entries).toHaveLength(2);
    expect(cut.truncated).toBe(true);
  });

  it('refuses paths that leave the folder', async () => {
    const root = folder();
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
    fs.symlinkSync(outside, path.join(root, 'escape'));

    for (const rel of ['..', '../', 'notes/../..', outside, 'escape']) {
      const result = await listFolderLevel(root, rel);
      expect(result.success, rel).toBe(false);
    }
    expect(resolveInsideFolder(root, 'escape/secret.txt').error).toBe('Path must be inside the folder.');
  });

  it('follows a link that stays inside the folder', async () => {
    const root = folder();
    fs.symlinkSync(path.join(root, 'notes'), path.join(root, 'notes-link'));
    const result = await listFolderLevel(root, 'notes-link');
    expect(result.entries?.map((e) => e.name)).toEqual(['themes.md']);
    expect((await listFolderLevel(root, '')).entries?.find((e) => e.name === 'notes-link')?.kind).toBe(
      'dir'
    );
  });

  it('lists names that start with two dots', async () => {
    const root = folder();
    fs.writeFileSync(path.join(root, '..env'), 'x');
    expect(resolveInsideFolder(root, '..env').error).toBeUndefined();
    const all = await listFolderLevel(root, '', { includeHidden: true });
    expect(all.entries?.map((e) => e.name)).toContain('..env');
  });

  it('opens plain files only, not folders, scripts or executables', () => {
    const root = folder();
    const stat = (name: string) => fs.statSync(path.join(root, name));
    fs.writeFileSync(path.join(root, 'run.command'), 'x');
    fs.writeFileSync(path.join(root, 'tool'), 'x');
    fs.chmodSync(path.join(root, 'tool'), 0o755);
    expect(openRefusal('README.md', stat('README.md'))).toBeNull();
    expect(openRefusal('notes', stat('notes'))).toBe("notes isn't a file.");
    expect(openRefusal('run.command', stat('run.command'))).toMatch(/could run a program/);
    expect(openRefusal('tool', stat('tool'))).toMatch(/could run a program/);
  });

  it('reports a missing folder', async () => {
    const result = await listFolderLevel(folder(), 'gone');
    expect(result).toEqual({ success: false, error: 'Not found: gone' });
  });

  it('treats dotfiles and node_modules as hidden', () => {
    expect(['.git', '.env', 'node_modules'].every(isHiddenEntry)).toBe(true);
    expect(isHiddenEntry('notes')).toBe(false);
  });
});

describe('readFilePreview (ADR 0078 §6)', () => {
  it('reads Markdown and other text, and labels the kind', async () => {
    const root = folder();
    fs.writeFileSync(path.join(root, 'notes', 'themes.md'), '# Themes\n');
    fs.writeFileSync(path.join(root, 'data.csv'), 'id,name\n1,a\n');
    const md = await readFilePreview(path.join(root, 'notes', 'themes.md'));
    expect(md).toMatchObject({
      success: true,
      name: 'themes.md',
      size: 9,
      kindLabel: 'Markdown',
      preview: { kind: 'markdown', text: '# Themes\n' },
    });
    expect(typeof md.modifiedMs).toBe('number');
    const csv = await readFilePreview(path.join(root, 'data.csv'));
    expect(csv.preview).toEqual({ kind: 'text', text: 'id,name\n1,a\n' });
    expect(csv.kindLabel).toBe('CSV');
  });

  it('sends an image as a data URL', async () => {
    const root = tempDir();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    fs.writeFileSync(path.join(root, 'map.png'), png);
    const result = await readFilePreview(path.join(root, 'map.png'));
    expect(result.kindLabel).toBe('PNG image');
    expect(result.preview).toEqual({ kind: 'image', dataUrl: `data:image/png;base64,${png.toString('base64')}` });
  });

  it('gives metadata only for a binary file', async () => {
    const root = tempDir();
    fs.writeFileSync(path.join(root, 'report.pdf'), Buffer.from('%PDF\0binary'));
    fs.writeFileSync(path.join(root, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    const pdf = await readFilePreview(path.join(root, 'report.pdf'));
    expect(pdf).toMatchObject({ success: true, kindLabel: 'PDF document', size: 11, preview: null });
    expect(pdf.note).toBeUndefined();
    expect((await readFilePreview(path.join(root, 'latin1.txt'))).preview).toBeNull();
  });

  it('gives metadata and a note for text over the cap', async () => {
    const root = tempDir();
    fs.writeFileSync(path.join(root, 'big.txt'), Buffer.alloc(TEXT_PREVIEW_CAP + 1, 'a'));
    fs.writeFileSync(path.join(root, 'edge.txt'), Buffer.alloc(TEXT_PREVIEW_CAP, 'a'));
    const big = await readFilePreview(path.join(root, 'big.txt'));
    expect(big).toMatchObject({ success: true, size: TEXT_PREVIEW_CAP + 1, preview: null });
    expect(big.note).toBe('Too large to preview (over 1 MB).');
    expect((await readFilePreview(path.join(root, 'edge.txt'))).preview?.kind).toBe('text');
  });

  it('refuses a named pipe without waiting for a writer', async () => {
    const root = tempDir();
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    expect(await readFilePreview(path.join(root, 'pipe'))).toEqual({ success: false, error: "pipe isn't a file." });
  });

  it('refuses a folder', async () => {
    const result = await readFilePreview(path.join(folder(), 'notes'));
    expect(result).toEqual({ success: false, error: "notes isn't a file." });
  });

  it('labels unknown kinds by extension', () => {
    expect(fileKindLabel('a.key')).toBe('KEY file');
    expect(fileKindLabel('Makefile')).toBe('File');
    expect(fileKindLabel('pic.JPG')).toBe('JPEG image');
  });
});

describe('readHermesProjectFile', () => {
  it('refuses paths that leave the project folder', async () => {
    const root = folder();
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    vi.mocked(hostFolderProject).mockReturnValue({ project: { hostPath: root } } as never);
    vi.mocked(sourceFolderRoot).mockReturnValue(root);
    for (const relPath of ['../x', path.join(outside, 'secret.txt'), 'link.txt']) {
      const result = await readHermesProjectFile({ projectId: 'p', sourceId: 'main', relPath });
      expect(result, relPath).toEqual({ success: false, error: 'Path must be inside the folder.' });
    }
    const inside = await readHermesProjectFile({ projectId: 'p', sourceId: 'main', relPath: 'README.md' });
    expect(inside).toMatchObject({ success: true, preview: { kind: 'markdown', text: 'x' } });
  });

  it('passes on the host-folders refusal', async () => {
    vi.mocked(hostFolderProject).mockReturnValue({ error: 'Needs host folders.' } as never);
    const result = await readHermesProjectFile({ projectId: 'p', sourceId: 'main', relPath: 'a.md' });
    expect(result).toEqual({ success: false, error: 'Needs host folders.' });
  });
});

describe('openHermesProjectFile', () => {
  function project(): string {
    const root = tempDir();
    fs.writeFileSync(path.join(root, 'notes.md'), 'x');
    fs.writeFileSync(path.join(root, 'run.command'), 'echo hi');
    vi.mocked(hostFolderProject).mockReturnValue({ project: { hostPath: root } } as never);
    vi.mocked(sourceFolderRoot).mockReturnValue(root);
    vi.mocked(persistDebugLog).mockClear();
    return root;
  }
  const opened = (relPath: string, reveal = false) =>
    openHermesProjectFile({ projectId: 'p', sourceId: 'main', relPath, reveal });

  it('logs a reveal with the extension and nothing else about the file', async () => {
    project();
    expect(await opened('notes.md', true)).toEqual({ success: true });
    expect(shell.showItemInFolder).toHaveBeenCalled();
    expect(persistDebugLog).toHaveBeenCalledWith('project-files', 'file open', { reveal: true, ext: '.md', refused: null, opened: true });
  });

  it('logs an open, and whether macOS opened it', async () => {
    project();
    vi.mocked(shell.openPath).mockResolvedValueOnce('');
    expect(await opened('notes.md')).toEqual({ success: true });
    vi.mocked(shell.openPath).mockResolvedValueOnce('No app');
    expect(await opened('notes.md')).toEqual({ success: false, error: 'No app' });
    expect(vi.mocked(persistDebugLog).mock.calls.map((call) => call[2])).toEqual([
      { reveal: false, ext: '.md', refused: null, opened: true },
      { reveal: false, ext: '.md', refused: null, opened: false },
    ]);
  });

  it('logs a refused kind and a path outside the folder', async () => {
    project();
    vi.mocked(shell.openPath).mockClear();
    expect(await opened('run.command')).toMatchObject({ success: false });
    expect(await opened('../x.md')).toMatchObject({ success: false });
    expect(shell.openPath).not.toHaveBeenCalled();
    expect(vi.mocked(persistDebugLog).mock.calls.map((call) => call[2])).toEqual([
      { reveal: false, ext: '.command', refused: 'kind', opened: false },
      { reveal: false, ext: '.md', refused: 'path', opened: false },
    ]);
  });
});

describe('searchFolderNames (ADR 0078 §5)', () => {
  function write(root: string, rel: string) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), 'x');
  }

  it('orders the name itself, then prefixes, word starts and the rest, shallow first', async () => {
    const root = tempDir();
    for (const rel of [
      'deep/er/themes.md',
      'themes.md',
      'old-themes.md',
      'notes/themes-draft.md',
      'subthemes.md',
      'themes-list.md',
    ]) {
      write(root, rel);
    }
    const result = await searchFolderNames([{ sourceId: 'main', root }], 'Themes');
    expect(result.matches.map((m) => m.relPath)).toEqual([
      'themes.md',
      'deep/er/themes.md',
      'themes-list.md',
      'notes/themes-draft.md',
      'old-themes.md',
      'subthemes.md',
    ]);
    expect(result.total).toBe(6);
    expect(result.truncated).toBe(false);
    expect(result.matches.every((m) => m.sourceId === 'main' && typeof m.modifiedMs === 'number')).toBe(true);
  });

  it('matches names, not folders or paths, and skips hidden entries and node_modules', async () => {
    const root = tempDir();
    write(root, 'plan/a.md');
    write(root, 'plan.md');
    write(root, '.git/plan.md');
    write(root, 'node_modules/x/plan.md');
    write(root, '.plan.md');
    const result = await searchFolderNames([{ sourceId: 'main', root }], 'plan');
    expect(result.matches.map((m) => m.relPath)).toEqual(['plan.md']);
  });

  it('returns the top 12 and counts the rest, across folders in order', async () => {
    const main = tempDir();
    const extra = tempDir();
    for (let i = 0; i < 10; i += 1) write(main, `note-${i}.md`);
    for (let i = 0; i < 5; i += 1) write(extra, `note-${i}.md`);
    const result = await searchFolderNames(
      [
        { sourceId: 'main', root: main },
        { sourceId: 'extra', root: extra },
      ],
      'note'
    );
    expect(result.matches).toHaveLength(12);
    expect(result.total).toBe(15);
    expect(result.matches.slice(0, 2)).toMatchObject([
      { sourceId: 'main', relPath: 'note-0.md' },
      { sourceId: 'extra', relPath: 'note-0.md' },
    ]);
  });

  it('stops at the cap and says so', async () => {
    const root = tempDir();
    for (let i = 0; i < 8; i += 1) write(root, `f-${i}.md`);
    const result = await searchFolderNames([{ sourceId: 'main', root }], 'f-', { cap: 5 });
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(5);
  });

  it('follows links only while they stay inside the folder, once each', async () => {
    const root = tempDir();
    const outside = tempDir();
    write(outside, 'secret-plan.md');
    write(root, 'docs/plan.md');
    fs.symlinkSync(outside, path.join(root, 'away'));
    fs.symlinkSync(path.join(outside, 'secret-plan.md'), path.join(root, 'linked-plan.md'));
    fs.symlinkSync(path.join(root, 'docs'), path.join(root, 'docs-again'));
    fs.symlinkSync(root, path.join(root, 'docs', 'loop'));
    const result = await searchFolderNames([{ sourceId: 'main', root }], 'plan');
    expect(result.matches.map((m) => m.relPath)).toEqual(['docs/plan.md']);
  });

  it('lists a folder under its real path when a link to it sorts first', async () => {
    const root = tempDir();
    write(root, 'docs/plan.md');
    fs.symlinkSync(path.join(root, 'docs'), path.join(root, 'a-docs'));
    const result = await searchFolderNames([{ sourceId: 'main', root }], 'plan');
    expect(result.matches.map((m) => m.relPath)).toEqual(['docs/plan.md']);
  });

  it('gives each folder its own cap, so a large first folder leaves the next searched', async () => {
    const main = tempDir();
    const extra = tempDir();
    for (let i = 0; i < 8; i += 1) write(main, `f-${i}.md`);
    write(extra, 'f-extra.md');
    const result = await searchFolderNames(
      [
        { sourceId: 'main', root: main },
        { sourceId: 'extra', root: extra },
      ],
      'f-',
      { cap: 5 }
    );
    expect(result.truncated).toBe(true);
    expect(result.matches.some((m) => m.sourceId === 'extra')).toBe(true);
  });

  it('returns what it found when the time budget runs out', async () => {
    const root = tempDir();
    write(root, 'plan.md');
    write(root, 'deeper/plan-2.md');
    let clock = 0;
    // Each directory read advances the clock past the budget after the first.
    const result = await searchFolderNames([{ sourceId: 'main', root }], 'plan', {
      budgetMs: 10,
      now: () => (clock += 6),
    });
    expect(result.truncated).toBe(true);
    expect(result.matches.map((m) => m.relPath)).toEqual(['plan.md']);
  });

  it('finds nothing for a blank query', async () => {
    const root = tempDir();
    write(root, 'a.md');
    expect(await searchFolderNames([{ sourceId: 'main', root }], '  ')).toEqual({
      matches: [],
      total: 0,
      truncated: false,
    });
  });
});

describe('searchHermesProjectFiles', () => {
  it("searches each of the project's folders and skips one that is gone", async () => {
    const main = tempDir();
    const extra = tempDir();
    fs.writeFileSync(path.join(main, 'plan.md'), 'x');
    fs.writeFileSync(path.join(extra, 'plan-b.md'), 'x');
    vi.mocked(hostFolderProject).mockReturnValue({ project: { hostPath: main } } as never);
    vi.mocked(loadSources).mockReturnValue({
      sources: [{ id: 'project' }, { id: 'gone' }, { id: 'reading' }],
      explicit: true,
    } as never);
    vi.mocked(sourceFolderRoot).mockImplementation((_root, id) => {
      if (id === 'gone') throw new Error('not a directory');
      return id === 'project' ? main : extra;
    });
    const result = await searchHermesProjectFiles({ projectId: 'p', query: 'plan' });
    expect(result).toMatchObject({
      success: true,
      total: 2,
      matches: [
        { sourceId: 'project', relPath: 'plan.md' },
        { sourceId: 'reading', relPath: 'plan-b.md' },
      ],
    });
  });

  it('passes on the host-folders refusal', async () => {
    vi.mocked(hostFolderProject).mockReturnValue({ error: 'Needs host folders.' } as never);
    expect(await searchHermesProjectFiles({ projectId: 'p', query: 'a' })).toEqual({
      success: false,
      error: 'Needs host folders.',
    });
  });
});
