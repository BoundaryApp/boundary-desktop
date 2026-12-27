import { THIS_HOST } from '../../../../thisHost';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HermesSourceSpec } from '../../../../../shared/types/hermesProjectTypes';
import {
  buildCatalog,
  buildNextStep,
  catalogIsFresh,
  globMatch,
  HandWrittenIndexError,
  indexKind,
  isOutsideSource,
  MANIFEST_NAME,
  filterMountableContextRoots,
  parseSourcesYaml,
  refuseAddFolderReason,
  renderIndex,
  rowsForSources,
  serializeColonPaths,
  serializeSourcesYaml,
  shouldSkipRel,
  slugifySourceId,
  sourceHostPath,
  splitColonPaths,
  sourcesFromData,
  visibilityForSource,
  writeIndex,
  writeSourcesYamlToHub,
} from '../projectSourcesModel';

const temps: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sources.yaml parse/serialize', () => {
  it('defaults to hub-only when the mapping is empty', () => {
    expect(parseSourcesYaml('')).toEqual([
      {
        id: 'project',
        path: '.',
        retrieval: 'files',
        include: ['**/*.md', '**/*.txt'],
        exclude: [] as string[],
      },
    ]);
  });

  it('round-trips extra absolute paths and refuses reserved retrieval', () => {
    const text = serializeSourcesYaml([
      {
        id: 'project',
        path: '.',
        retrieval: 'files',
        include: ['**/*.md', '**/*.txt'],
        exclude: [] as string[],
      },
      {
        id: 'notes-vault',
        path: '/Users/you/Notes/this-project',
        retrieval: 'files',
        include: ['**/*.md'],
        exclude: ['.obsidian/**'],
      },
    ]);
    expect(text).toContain('path: "/Users/you/Notes/this-project"');
    expect(text).not.toContain('make context-root-add');
    expect(text).toContain('Add folder on the Sources rail');
    const parsed = parseSourcesYaml(text);
    expect(parsed.map((row) => row.id)).toEqual(['project', 'notes-vault']);
    expect(parsed[1]?.exclude).toEqual(['.obsidian/**']);
    expect(() =>
      sourcesFromData({
        version: 1,
        sources: [{ id: 'notes', path: '/tmp/notes', retrieval: 'lightrag' }],
      })
    ).toThrow(/not implemented/);
  });

  it('rejects invalid ids and versions', () => {
    expect(() =>
      sourcesFromData({ version: 2, sources: [{ id: 'project', path: '.' }] })
    ).toThrow(/unsupported/);
    expect(() =>
      sourcesFromData({
        version: 1,
        sources: [{ id: 'bad id', path: '.' }],
      })
    ).toThrow(/invalid source id/);
  });
});

describe('a source’s host folder', () => {
  const spec = (sourcePath: string): HermesSourceSpec => ({ id: 'notes', path: sourcePath, retrieval: 'files', include: [], exclude: [] });

  it('puts ~/ under the home folder, keeps an absolute path, and puts anything else under the project', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/home/ada');
    expect(sourceHostPath('/work/hub', spec('~/Notes'))).toBe('/home/ada/Notes');
    expect(sourceHostPath('/work/hub', spec('/data/notes/'))).toBe('/data/notes');
    expect(sourceHostPath('/work/hub', spec('docs'))).toBe('/work/hub/docs');
    expect(sourceHostPath('/work/hub', spec('.'))).toBe('/work/hub');
    expect(() => sourceHostPath('/work/hub', spec('~'))).toThrow(/must not be \$HOME alone/);
  });

  it('counts only absolute and ~/ sources as outside the project', () => {
    expect([spec('~/Notes'), spec('/data'), spec('docs'), spec('.'), spec('~')].map(isOutsideSource)).toEqual([true, true, false, false, false]);
  });

  it('shows a missing ~/ source where it should be, and a missing relative one as before', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/home/ada-missing');
    const hub = tmpDir('bd-src-rows-');
    const rows = rowsForSources([spec('~/Notes'), { ...spec('gone'), id: 'gone' }], hub, { contextRoots: [], codingRoots: [] });
    expect(rows.map((row) => row.hostPath)).toEqual(['/home/ada-missing/Notes', hub]);
  });
});

describe('refuse and visibility', () => {
  it('refuses home, root, hub, and other library projects', () => {
    const home = '/Users/ada';
    const hub = '/Users/ada/Documents/Job Search';
    const other = '/Users/ada/Documents/Other';
    const lib = '/tmp/assistant/data/projects';
    expect(
      refuseAddFolderReason(home, {
        home,
        hubPath: hub,
        otherProjectHostPaths: [other],
        libraryProjectsRoot: lib,
      })
    ).toBe('home');
    expect(
      refuseAddFolderReason('/', {
        home,
        hubPath: hub,
        otherProjectHostPaths: [other],
      })
    ).toBe('root');
    expect(
      refuseAddFolderReason(hub, {
        home,
        hubPath: hub,
        otherProjectHostPaths: [other],
      })
    ).toBe('hub');
    expect(
      refuseAddFolderReason(`${hub}/notes`, {
        home,
        hubPath: hub,
        otherProjectHostPaths: [other],
      })
    ).toBe('under-hub');
    expect(
      refuseAddFolderReason(other, {
        home,
        hubPath: hub,
        otherProjectHostPaths: [other],
      })
    ).toBe('library-project');
    expect(
      refuseAddFolderReason(`${lib}/scratch`, {
        home,
        hubPath: hub,
        otherProjectHostPaths: [other],
        libraryProjectsRoot: lib,
      })
    ).toBe('library-project');
    expect(
      refuseAddFolderReason('/Users/ada/Notes/this-project', {
        home,
        hubPath: hub,
        otherProjectHostPaths: [other],
        libraryProjectsRoot: lib,
      })
    ).toBeNull();
  });

  it('does not treat host-folder remaps as coding roots', () => {
    const extra = '/Users/ada/Notes/this-project';
    expect(
      visibilityForSource(
        { id: 'notes-vault', path: extra, retrieval: 'files', include: [], exclude: [] as string[] },
        extra,
        '/Users/ada/Documents/Job Search',
        { contextRoots: [], codingRoots: [] }
      )
    ).toBe('unmounted');
    expect(
      visibilityForSource(
        { id: 'notes-vault', path: extra, retrieval: 'files', include: [], exclude: [] as string[] },
        extra,
        '/Users/ada/Documents/Job Search',
        { contextRoots: [extra], codingRoots: [] }
      )
    ).toBe('readonly');
    expect(
      visibilityForSource(
        { id: 'notes-vault', path: extra, retrieval: 'files', include: [], exclude: [] as string[] },
        extra,
        '/Users/ada/Documents/Job Search',
        { contextRoots: [], codingRoots: ['/Users/ada/Notes'] }
      )
    ).toBe('writable');
  });
});

describe('catalog and INDEX', () => {
  it('skips drafts and writes relative hub paths plus absolute extras', async () => {
    const hub = tmpDir('bd-src-hub-');
    const extra = tmpDir('bd-src-extra-');
    fs.mkdirSync(path.join(hub, 'notes'));
    fs.mkdirSync(path.join(hub, 'drafts'));
    fs.writeFileSync(path.join(hub, 'notes', 'resume.md'), '# Resume\n');
    fs.writeFileSync(path.join(hub, 'drafts', 'scratch.md'), '# Scratch\n');
    fs.writeFileSync(path.join(hub, 'AGENTS.md'), 'brief');
    fs.writeFileSync(path.join(extra, 'foo.md'), '---\ndescription: Vault note\n---\n# Vault note\n');

    const sources = [
      {
        id: 'project',
        path: '.',
        retrieval: 'files' as const,
        include: ['**/*.md', '**/*.txt'],
        exclude: [] as string[],
      },
      {
        id: 'notes-vault',
        path: extra,
        retrieval: 'files' as const,
        include: ['**/*.md'],
        exclude: [] as string[],
      },
    ];
    const { files } = await buildCatalog(hub, sources);
    expect(files.map((row) => row.path)).toEqual([
      'notes/resume.md',
      path.resolve(extra, 'foo.md'),
    ]);
    expect(files[0]?.description).toBe('Resume');
    expect(files[1]?.description).toBe('Vault note');
    expect(shouldSkipRel('drafts/scratch.md')).toBe(true);
    expect(globMatch('notes/resume.md', '**/*.md')).toBe(true);

    await writeIndex(hub, sources, true);
    expect(await catalogIsFresh(hub, sources)).toBe(true);
    const rendered = fs.readFileSync(path.join(hub, 'INDEX.md'), 'utf8');
    expect(rendered).toContain('## project');
    expect(rendered).toContain('## notes-vault');
    expect(rendered).toContain('`notes/resume.md`');
    expect(rendered).toContain(`\`${path.resolve(extra, 'foo.md')}\``);

    fs.writeFileSync(path.join(hub, 'notes', 'cover.md'), '# Cover\n');
    expect(await catalogIsFresh(hub, sources)).toBe(false);
  });

  it('leaves gitignored files of an extra source out of the catalog', async () => {
    const hub = tmpDir('bd-src-ign-hub-');
    const repo = tmpDir('bd-src-ign-repo-');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'data/\n*.local.md\n');
    fs.mkdirSync(path.join(repo, 'data', 'hermes', 'profiles', 'api-server'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'));
    fs.mkdirSync(path.join(repo, 'notes'));
    fs.writeFileSync(path.join(repo, 'notes', 'plan.md'), '# Plan\n');
    fs.writeFileSync(path.join(repo, 'notes', 'todo.local.md'), '# Todo\n');
    fs.writeFileSync(path.join(repo, 'data', 'hermes', 'profiles', 'api-server', 'SOUL.md'), '# Soul\n');
    fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# Guide\n');
    fs.writeFileSync(path.join(repo, 'docs', 'mine.local.md'), '# Mine\n');
    // A source rooted in a subfolder still follows the repository's rules.
    const sub = path.join(repo, 'notes');
    // A folder outside any repository is indexed as before.
    const plain = tmpDir('bd-src-ign-plain-');
    fs.writeFileSync(path.join(plain, 'note.md'), '# Note\n');
    // The hub keeps its ignored files: the stack's freshness check walks it without git.
    execFileSync('git', ['init', '-q'], { cwd: hub });
    fs.writeFileSync(path.join(hub, '.gitignore'), 'private.md\n');
    fs.writeFileSync(path.join(hub, 'private.md'), '# Private\n');

    const spec = (id: string, p: string, exclude: string[] = []) => ({
      id,
      path: p,
      retrieval: 'files' as const,
      include: ['**/*.md'],
      exclude,
    });
    const sources = [
      spec('project', '.'),
      spec('repo', repo, ['notes/**']),
      spec('sub', sub),
      spec('plain', plain),
    ];
    const { files, warnings } = await buildCatalog(hub, sources);
    expect(warnings).toEqual([]);
    expect(files.map((row) => row.path)).toEqual([
      'private.md',
      path.resolve(repo, 'docs', 'guide.md'),
      path.resolve(sub, 'plan.md'),
      path.resolve(plain, 'note.md'),
    ]);

    await writeIndex(hub, sources, true);
    expect(await catalogIsFresh(hub, sources)).toBe(true);
    // A new ignored file doesn't make the index stale.
    fs.writeFileSync(path.join(repo, 'data', 'hermes', 'MEMORY.md'), '# Memory\n');
    expect(await catalogIsFresh(hub, sources)).toBe(true);
  });

  it('checks freshness from stats alone and hashes only files whose mtime moved', async () => {
    const hub = tmpDir('bd-src-fresh-');
    fs.mkdirSync(path.join(hub, 'notes'));
    const notes = ['a.md', 'b.md', 'c.md'].map((name) => path.join(hub, 'notes', name));
    for (const file of notes) fs.writeFileSync(file, `# ${path.basename(file)}\n`);
    const sources = [
      {
        id: 'project',
        path: '.',
        retrieval: 'files' as const,
        include: ['**/*.md'],
        exclude: [] as string[],
      },
    ];
    await writeIndex(hub, sources, false);

    const readFileSync = vi.spyOn(fs, 'readFileSync');
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const createReadStream = vi.spyOn(fs, 'createReadStream');
    const readsOf = (file: string) =>
      [...readFileSync.mock.calls, ...readFile.mock.calls, ...createReadStream.mock.calls].filter(
        ([target]) => String(target) === file
      ).length;

    expect(await catalogIsFresh(hub, sources)).toBe(true);
    for (const file of notes) expect(readsOf(file)).toBe(0);
    expect(readFileSync).not.toHaveBeenCalled();

    // Touched without an edit: hashed once, still fresh; the others are still not read.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(notes[0]!, later, later);
    expect(await catalogIsFresh(hub, sources)).toBe(true);
    expect(readsOf(notes[0]!)).toBe(1);
    expect(readsOf(notes[1]!)).toBe(0);
    expect(readsOf(notes[2]!)).toBe(0);

    // Same size, different bytes, mtime moved: the hash catches it.
    fs.writeFileSync(notes[1]!, '# B.md\n');
    fs.utimesSync(notes[1]!, later, later);
    expect(await catalogIsFresh(hub, sources)).toBe(false);

    // A size change is stale without reading the file.
    fs.writeFileSync(notes[1]!, '# b.md\n');
    await writeIndex(hub, sources, false);
    for (const spy of [readFileSync, readFile, createReadStream]) spy.mockClear();
    fs.writeFileSync(notes[2]!, '# c.md, longer again\n');
    expect(await catalogIsFresh(hub, sources)).toBe(false);
    expect(readsOf(notes[2]!)).toBe(0);
  });

  it('records mtime_ns as the exact nanosecond integer and reads one back exactly (G09-13)', async () => {
    const hub = tmpDir('bd-src-mtime-');
    const files = Array.from({ length: 20 }, (_, i) => path.join(hub, `n${i}.md`));
    for (const file of files) fs.writeFileSync(file, `# ${path.basename(file)}\n`);
    const sources = [
      { id: 'project', path: '.', retrieval: 'files' as const, include: ['**/*.md'], exclude: [] as string[] },
    ];
    await writeIndex(hub, sources, false);

    // What Python's st_mtime_ns gives, compared as written: no float rounding in the digits.
    const manifestPath = path.join(hub, MANIFEST_NAME);
    const text = fs.readFileSync(manifestPath, 'utf8');
    const written = new Map(
      [...text.matchAll(/"path": "([^"]+)",[^}]*?"mtime_ns": (\d+)/g)].map((m) => [m[1], m[2]])
    );
    for (const file of files) {
      expect(written.get(path.basename(file))).toBe(
        fs.statSync(file, { bigint: true }).mtimeNs.toString()
      );
    }

    // A manifest whose mtimes match is taken as fresh without hashing: wrong hashes
    // would only be noticed if an mtime compared unequal.
    fs.writeFileSync(manifestPath, text.replace(/"sha256": "[0-9a-f]+"/g, '"sha256": "0"'));
    const createReadStream = vi.spyOn(fs, 'createReadStream');
    expect(await catalogIsFresh(hub, sources)).toBe(true);
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('shares one in-flight refresh per hub and leaves no temp files behind', async () => {
    const hub = tmpDir('bd-src-refresh-');
    fs.writeFileSync(path.join(hub, 'a.md'), '# A\n');
    const sources = [
      {
        id: 'project',
        path: '.',
        retrieval: 'files' as const,
        include: ['**/*.md'],
        exclude: [] as string[],
      },
    ];
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const first = writeIndex(hub, sources, false);
    const second = writeIndex(hub, sources, false);
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(
      readFile.mock.calls.filter(([target]) => String(target) === path.join(hub, 'a.md'))
    ).toHaveLength(1);
    expect(fs.readdirSync(hub).sort()).toEqual([MANIFEST_NAME, 'INDEX.md', 'a.md'].sort());
    expect(await catalogIsFresh(hub, sources)).toBe(true);

    // Once it settles, the next refresh is a new run.
    const third = writeIndex(hub, sources, false);
    expect(third).not.toBe(first);
    await third;
  });

  it('renders an empty grouped table', () => {
    const text = renderIndex([], true);
    expect(text).toContain('no source markdown');
  });

  it('creates a missing hub directory before writing sources.yaml', () => {
    const parent = tmpDir('bd-src-parent-');
    const hub = path.join(parent, 'acme');
    expect(fs.existsSync(hub)).toBe(false);
    writeSourcesYamlToHub(hub, [
      {
        id: 'project',
        path: '.',
        retrieval: 'files',
        include: ['**/*.md', '**/*.txt'],
        exclude: [] as string[],
      },
      {
        id: 'notes',
        path: '/Users/ada/Notes',
        retrieval: 'files',
        include: ['**/*.md'],
        exclude: [] as string[],
      },
    ]);
    expect(fs.existsSync(path.join(hub, 'sources.yaml'))).toBe(true);
    expect(fs.readFileSync(path.join(hub, 'sources.yaml'), 'utf8')).toContain('notes');
  });
});

describe('next step and ids', () => {
  it('shows an in-app remount card before a ready state', () => {
    const step = buildNextStep(
      [
        {
          id: 'project',
          path: '.',
          hostPath: '/hub',
          retrieval: 'files',
          visibility: 'hub',
          isHub: true,
        },
        {
          id: 'notes-vault',
          path: '/Users/ada/Notes/this-project',
          hostPath: '/Users/ada/Notes/this-project',
          retrieval: 'files',
          visibility: 'unmounted',
          isHub: false,
        },
      ],
      true
    );
    expect(step?.tone).toBe('deny');
    expect(step?.title).toMatch(/isn’t visible/i);
    expect(step?.body).toMatch(/Remount/i);
    expect(step?.commands).toBeUndefined();
    expect(JSON.stringify(step)).not.toMatch(/make context-root-add|make project-index/);
  });

  it('points a stale index at Refresh index instead of Makefile', () => {
    const step = buildNextStep(
      [
        {
          id: 'project',
          path: '.',
          hostPath: '/hub',
          retrieval: 'files',
          visibility: 'hub',
          isHub: true,
        },
        {
          id: 'notes-vault',
          path: '/Users/ada/Notes/this-project',
          hostPath: '/Users/ada/Notes/this-project',
          retrieval: 'files',
          visibility: 'readonly',
          isHub: false,
        },
      ],
      true
    );
    expect(step?.tone).toBe('ok');
    expect(step?.title).toMatch(/behind the files/i);
    expect(step?.body).toBe(`Refresh rewrites INDEX.md from ${THIS_HOST}.`);
    expect(step?.commands).toBeUndefined();
    expect(JSON.stringify(step)).not.toMatch(/make project-index/);
  });

  it('omits a Ready card when extras are visible and fresh', () => {
    const step = buildNextStep(
      [
        {
          id: 'project',
          path: '.',
          hostPath: '/hub',
          retrieval: 'files',
          visibility: 'hub',
          isHub: true,
        },
        {
          id: 'notes-vault',
          path: '/Users/ada/Notes/this-project',
          hostPath: '/Users/ada/Notes/this-project',
          retrieval: 'files',
          visibility: 'readonly',
          isHub: false,
        },
      ],
      false
    );
    expect(step).toBeUndefined();
  });

  it('omits home, root, and coding-covered paths from mountable extras', () => {
    const extra = tmpDir('bd-src-ctx-');
    const filtered = filterMountableContextRoots(
      ['/', os.homedir(), extra, extra, path.join(extra, 'missing')],
      {
        home: os.homedir(),
        codingRoots: [path.dirname(extra)],
        requireDirectory: true,
      }
    );
    expect(filtered).toEqual([]);
    const allowed = filterMountableContextRoots([extra, '/'], {
      home: os.homedir(),
      codingRoots: [],
      requireDirectory: true,
    });
    expect(allowed).toEqual([path.resolve(extra)]);
  });

  it('slugifies colliding source ids', () => {
    expect(slugifySourceId('this-project', ['this-project'])).toBe('this-project-2');
  });
});

describe('stack path lists', () => {
  it('splits and joins on colons on macOS and Linux', () => {
    expect(splitColonPaths('/a: /b ::/c', 'darwin')).toEqual(['/a', '/b', '/c']);
    expect(serializeColonPaths(['/a', '/b'], 'linux')).toBe('/a:/b');
  });

  it('round-trips Windows host paths through container paths', () => {
    const list = serializeColonPaths(['C:\\Users\\a\\notes', 'D:\\vault'], 'win32');
    expect(list).toBe('/mnt/c/Users/a/notes:/mnt/d/vault');
    expect(splitColonPaths(list, 'win32')).toEqual(['C:\\Users\\a\\notes', 'D:\\vault']);
  });

  it('keeps a drive letter with its path when a Windows list holds host paths', () => {
    expect(splitColonPaths('C:\\work:/mnt/d/vault:E:/x', 'win32')).toEqual(['C:\\work', 'D:\\vault', 'E:/x']);
  });
});

describe('parity with the stack indexer', () => {
  const sourcesFor = (extra: string) => [
    { id: 'project', path: '.', retrieval: 'files' as const, include: ['**/*.md'], exclude: [] as string[] },
    { id: 'stack', path: extra, retrieval: 'files' as const, include: ['**/*.md'], exclude: [] as string[] },
  ];

  it('skips node_modules and a stack checkout’s data folder, with or without git', async () => {
    const hub = tmpDir('bd-src-par-hub-');
    const stack = tmpDir('bd-src-par-stack-');
    fs.writeFileSync(path.join(stack, 'docker-compose.yml'), 'services: {}\n');
    fs.mkdirSync(path.join(stack, 'data', 'hermes', 'cron', 'output'), { recursive: true });
    fs.writeFileSync(path.join(stack, 'data', 'hermes', 'cron', 'output', 'run.md'), '# Cron run\n');
    fs.mkdirSync(path.join(stack, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(stack, 'docs', 'guide.md'), '# Guide\n');
    fs.mkdirSync(path.join(hub, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(hub, 'node_modules', 'pkg', 'README2.md'), '# Package\n');
    fs.writeFileSync(path.join(hub, 'notes.md'), '# Notes\n');

    const { files } = await buildCatalog(hub, sourcesFor(stack));
    expect(files.map((row) => row.path)).toEqual(['notes.md', path.resolve(stack, 'docs', 'guide.md')]);
    expect(shouldSkipRel('node_modules/pkg/a.md')).toBe(true);
  });

  it('indexes a data folder that isn’t a stack checkout’s', async () => {
    const hub = tmpDir('bd-src-par-plain-');
    fs.mkdirSync(path.join(hub, 'data'), { recursive: true });
    fs.writeFileSync(path.join(hub, 'data', 'table.md'), '# Table\n');
    const { files } = await buildCatalog(hub, [sourcesFor(hub)[0]!]);
    expect(files.map((row) => row.path)).toEqual(['data/table.md']);
  });

  it('classifies INDEX.md as the stack does', () => {
    const hub = tmpDir('bd-src-kind-');
    expect(indexKind(hub)).toBe('none');
    fs.writeFileSync(path.join(hub, 'sources.yaml'), 'version: 1\n');
    expect(indexKind(hub)).toBe('generated');
    fs.writeFileSync(path.join(hub, 'INDEX.md'), '# My map\n');
    expect(indexKind(hub)).toBe('hand-written');
    fs.writeFileSync(
      path.join(hub, 'INDEX.md'),
      '# Index\n\nRun from the repo root after you add or change source markdown:\n'
    );
    expect(indexKind(hub)).toBe('generated');
    fs.writeFileSync(path.join(hub, 'INDEX.md'), '# My map\n');
    fs.writeFileSync(path.join(hub, MANIFEST_NAME), '{}\n');
    expect(indexKind(hub)).toBe('generated');
  });

  it('refuses to overwrite a hand-written INDEX.md', async () => {
    const hub = tmpDir('bd-src-hand-');
    fs.writeFileSync(path.join(hub, 'notes.md'), '# Notes\n');
    fs.writeFileSync(path.join(hub, 'INDEX.md'), '# My map\n');
    await expect(writeIndex(hub, [sourcesFor(hub)[0]!], false)).rejects.toBeInstanceOf(
      HandWrittenIndexError
    );
    expect(fs.readFileSync(path.join(hub, 'INDEX.md'), 'utf8')).toBe('# My map\n');
    expect(fs.existsSync(path.join(hub, MANIFEST_NAME))).toBe(false);
  });
});
