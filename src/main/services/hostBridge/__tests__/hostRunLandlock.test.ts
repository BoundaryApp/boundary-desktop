import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildLandlockPlan, planLinuxWrites, readRules, TREE_WRITE, type LandlockFs, type LandlockRule } from '../hostRunLandlock';

/** A file tree: a path ending in `/` is a folder, `->` marks a symlink. Parents are implied. */
function fakeFs(entries: string[], links: Record<string, string> = {}): LandlockFs {
  const dirs = new Set<string>(['/']);
  const files = new Set<string>();
  for (const entry of entries) {
    const isDir = entry.endsWith('/');
    const p = isDir ? entry.slice(0, -1) : entry;
    (isDir ? dirs : files).add(p);
    for (let cur = path.dirname(p); cur !== '/'; cur = path.dirname(cur)) dirs.add(cur);
  }
  for (const link of Object.keys(links)) {
    for (let cur = path.dirname(link); cur !== '/'; cur = path.dirname(cur)) dirs.add(cur);
  }
  const all = [...dirs, ...files, ...Object.keys(links)];
  return {
    readdir: async (p) => (dirs.has(p) ? all.filter((x) => x !== '/' && path.dirname(x) === p).map((x) => path.basename(x)) : null),
    lstat: async (p) => {
      if (p in links) return { isDir: false, isSymlink: true };
      if (dirs.has(p)) return { isDir: true, isSymlink: false };
      if (files.has(p)) return { isDir: false, isSymlink: false };
      return null;
    },
    realpath: async (p) => (p in links ? links[p] : dirs.has(p) || files.has(p) ? p : null),
  };
}

const byPath = (rules: LandlockRule[]): Record<string, string[]> =>
  Object.fromEntries(rules.map((rule) => [rule.path, [...rule.rights].sort()]));

describe('readRules', () => {
  const tree = fakeFs([
    '/usr/bin/ls',
    '/usr/bin/sudo',
    '/usr/lib/',
    '/etc/hosts',
    '/home/me/.ssh/id_ed25519',
    '/home/me/.config/Boundary/token',
    '/home/me/.config/fish/',
    '/home/me/Documents/a.txt',
    '/home/me/notes.txt',
    '/home/other/',
    '/tmp/host-run-1/',
    '/tmp/x.sh',
  ], { '/home/me/keys': '/home/me/.ssh', '/bin': '/usr/bin' });

  it('grants list-only on folders above a denied path and read and exec on everything else', async () => {
    const rules = byPath(
      await readRules({ noRead: ['/home/me/.ssh', '/home/me/.config/Boundary'], noExec: ['/tmp/host-run-1', '/usr/bin/sudo'] }, tree)
    );
    expect(rules['/']).toEqual(['read_dir']);
    expect(rules['/home']).toEqual(['read_dir']);
    expect(rules['/home/me']).toEqual(['read_dir']);
    expect(rules['/home/me/.config']).toEqual(['read_dir']);
    expect(rules['/home/me/Documents']).toEqual(['execute', 'read_dir', 'read_file']);
    expect(rules['/home/me/.config/fish']).toEqual(['execute', 'read_dir', 'read_file']);
    expect(rules['/home/other']).toEqual(['execute', 'read_dir', 'read_file']);
    expect(rules['/etc']).toEqual(['execute', 'read_dir', 'read_file']);
    // A file directly in a walked folder gets a file rule, with no folder rights.
    expect(rules['/home/me/notes.txt']).toEqual(['execute', 'read_file']);
  });

  it('gives denied paths no rule and links none either', async () => {
    const rules = byPath(await readRules({ noRead: ['/home/me/.ssh'], noExec: [] }, tree));
    expect(rules['/home/me/.ssh']).toBeUndefined();
    expect(rules['/home/me/keys']).toBeUndefined();
    expect(rules['/bin']).toBeUndefined();
    expect(Object.keys(rules).some((p) => p.startsWith('/home/me/.ssh/'))).toBe(false);
  });

  it('walks into a folder holding a denied program and leaves that program read-only', async () => {
    const rules = byPath(await readRules({ noRead: [], noExec: ['/usr/bin/sudo', '/tmp/host-run-1'] }, tree));
    expect(rules['/usr']).toEqual(['read_dir']);
    expect(rules['/usr/bin']).toEqual(['read_dir']);
    expect(rules['/usr/bin/ls']).toEqual(['execute', 'read_file']);
    expect(rules['/usr/bin/sudo']).toEqual(['read_file']);
    expect(rules['/usr/lib']).toEqual(['execute', 'read_dir', 'read_file']);
    expect(rules['/tmp/host-run-1']).toEqual(['read_dir', 'read_file']);
    expect(rules['/tmp/x.sh']).toEqual(['execute', 'read_file']);
  });

  it('also denies the real path of a denied path given through a link', async () => {
    const rules = byPath(await readRules({ noRead: ['/home/me/keys'], noExec: [] }, tree));
    expect(rules['/home/me/.ssh']).toBeUndefined();
    expect(rules['/home/me']).toEqual(['read_dir']);
  });

  it('grants nothing when the root itself is denied', async () => {
    expect(await readRules({ noRead: ['/'], noExec: [] }, tree)).toEqual([]);
  });

  it('keeps list rights on a folder it cannot read and grants nothing inside', async () => {
    const fs = fakeFs(['/home/me/.ssh/k']);
    const rules = byPath(await readRules({ noRead: ['/home/me/.ssh'], noExec: [] }, { ...fs, readdir: async (p) => (p === '/home' ? null : fs.readdir(p)) }));
    expect(rules['/home']).toEqual(['read_dir']);
    expect(rules['/home/me']).toBeUndefined();
  });
});

describe('planLinuxWrites', () => {
  const tree = fakeFs(['/w/a.txt', '/w/sub/b.txt', '/w/emptydir/']);

  it('limits a modify to the file and makes a create a pre-made file', async () => {
    const plan = await planLinuxWrites(
      [
        { path: '/w/a.txt', op: 'modify' },
        { path: '/w/new.txt', op: 'create' },
      ],
      tree
    );
    expect(plan).toEqual({
      ok: true,
      precreate: ['/w/new.txt'],
      rules: [
        { path: '/w/a.txt', rights: ['write_file', 'truncate'] },
        { path: '/w/new.txt', rights: ['write_file', 'truncate'] },
      ],
    });
  });

  it('gives a new folder make-folder on the nearest existing folder', async () => {
    const plan = await planLinuxWrites(
      [
        { path: '/w/x', op: 'create-dir' },
        { path: '/w/x/y', op: 'create-dir' },
      ],
      tree
    );
    expect(plan).toEqual({ ok: true, precreate: [], rules: [{ path: '/w', rights: ['make_dir'] }] });
  });

  it('refuses make-folder and remove-folder on overlapping folders, which would allow renames', async () => {
    expect(
      await planLinuxWrites(
        [
          { path: '/w/sub', op: 'delete-tree' },
          { path: '/w/out', op: 'create-dir' },
        ],
        tree
      )
    ).toEqual({ ok: false, path: '/w/out' });
    // Make-folder under a folder replaced whole is inside what is kept, and its parent's
    // remove-folder doesn't reach the other branch.
    expect(
      await planLinuxWrites(
        [
          { path: '/w/sub', op: 'delete-tree' },
          { path: '/x/new', op: 'create-dir' },
        ],
        fakeFs(['/w/sub/b.txt', '/x/'])
      )
    ).toMatchObject({ ok: true });
  });

  it('gives a folder replaced whole every right under it and remove-folder on its parent', async () => {
    const plan = await planLinuxWrites([{ path: '/w/sub', op: 'delete-tree' }], tree);
    expect(plan).toEqual({
      ok: true,
      precreate: [],
      rules: [
        { path: '/w/sub', rights: TREE_WRITE },
        { path: '/w', rights: ['remove_dir'] },
      ],
    });
  });

  it('adds no rule for a folder modify, which is only mode or times', async () => {
    expect(await planLinuxWrites([{ path: '/w/emptydir', op: 'modify' }], tree)).toEqual({ ok: true, precreate: [], rules: [] });
  });

  it.each([
    ['a single delete', { path: '/w/a.txt', op: 'delete' as const }],
    ['sed -i', { path: '/w/a.txt', op: 'modify' as const, tempPattern: '^x$' }],
    ['a hard link', { path: '/w/h', op: 'create' as const, link: 'hard' as const }],
    ['a symlink create', { path: '/w/link', op: 'create' as const, link: 'symbolic' as const }],
    ['ln -f over a path', { path: '/w/a.txt', op: 'modify' as const, link: 'symbolic' as const }],
    ['rm -r of a file', { path: '/w/a.txt', op: 'delete-tree' as const }],
    ['a create over something that appeared', { path: '/w/a.txt', op: 'create' as const }],
  ])('refuses %s', async (_name, write) => {
    expect(await planLinuxWrites([write], tree)).toEqual({ ok: false, path: write.path });
  });

  it('refuses a write inside a denied path, which a rule would otherwise open', async () => {
    const fs = fakeFs(['/home/me/.ssh/config']);
    expect(await planLinuxWrites([{ path: '/home/me/.ssh/config', op: 'modify' }], fs, ['/home/me/.ssh'])).toEqual({
      ok: false,
      path: '/home/me/.ssh/config',
    });
  });

  it('refuses a write inside a folder the same call creates', async () => {
    const plan = await planLinuxWrites(
      [
        { path: '/w/new', op: 'create-dir' },
        { path: '/w/new/f.txt', op: 'create' },
      ],
      tree
    );
    expect(plan).toEqual({ ok: false, path: '/w/new/f.txt' });
  });
});

describe('buildLandlockPlan', () => {
  it('gives other calls’ scratch folders no rule', async () => {
    const tree = fakeFs(['/run/u/host/host-run-a/', '/run/u/host/host-run-b/x', '/run/u/other/']);
    const plan = await buildLandlockPlan(
      { scratchDir: '/run/u/host/host-run-a', scratchRoot: '/run/u/host', denyPaths: [], denyExec: [], change: false },
      tree
    );
    const rules = byPath(plan.rules);
    expect(rules['/run/u/host/host-run-b']).toBeUndefined();
    expect(rules['/run/u/host']).toBeUndefined();
    expect(rules['/run/u/host/host-run-a']).toEqual([...TREE_WRITE].sort());
    expect(rules['/run/u/other']).toEqual(['execute', 'read_dir', 'read_file']);
  });

  it('adds the scratch folder, the writable /dev nodes and the write rules', async () => {
    const tree = fakeFs(['/dev/null', '/dev/zero', '/tmp/s/', '/home/me/.ssh/']);
    const plan = await buildLandlockPlan(
      {
        scratchDir: '/tmp/s',
        denyPaths: ['/home/me/.ssh'],
        denyExec: [],
        writeRules: [{ path: '/home/me/a.txt', rights: ['write_file', 'truncate'] }],
        change: true,
      },
      tree
    );
    expect(plan.version).toBe(1);
    expect(plan.change).toBe(true);
    const rules = byPath(plan.rules);
    expect(rules['/tmp/s']).toEqual([...TREE_WRITE].sort());
    expect(rules['/dev/null']).toEqual(['read_file', 'write_file']);
    expect(rules['/home/me/a.txt']).toEqual(['truncate', 'write_file']);
    // The scratch folder is readable, never executable.
    expect(plan.rules.filter((r) => r.path === '/tmp/s').flatMap((r) => r.rights)).not.toContain('execute');
  });
});
