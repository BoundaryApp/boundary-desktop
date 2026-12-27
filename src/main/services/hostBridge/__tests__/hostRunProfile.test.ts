import { describe, expect, it } from 'vitest';
import { ancestorPaths, buildHostRunProfile, buildSystemRunProfile, writeAllowFor } from '../hostRunProfile';

describe('writeAllowFor', () => {
  it('allows single-file ops by literal and trees by subpath, plus temp patterns by regex', () => {
    expect(
      writeAllowFor([
        { path: '/w/a.txt', op: 'modify', tempPattern: '^/w/\\.![0-9]+!a\\.txt$' },
        { path: '/w/new.txt', op: 'create' },
        { path: '/w/gone.txt', op: 'delete' },
        { path: '/w/d', op: 'delete-tree' },
        { path: '/w/e', op: 'create-dir' },
      ])
    ).toEqual({
      literals: ['/w/a.txt', '/w/new.txt', '/w/gone.txt'],
      subpaths: ['/w/d', '/w/e'],
      regexes: ['^/w/\\.![0-9]+!a\\.txt$'],
    });
  });
});

describe('buildHostRunProfile with a write allow', () => {
  const profile = buildHostRunProfile({
    scratchDir: '/tmp/scratch',
    denyPaths: ['/Users/me/Library/Keychains'],
    denyExec: [],
    denyMach: [],
    writeAllow: {
      literals: ['/w/odd "name".txt'],
      subpaths: ['/w/d'],
      regexes: ['^/w/\\.![0-9]+!odd "name"\\.txt$'],
    },
  });

  it('allows the paths after the blanket write deny', () => {
    const allow = profile.indexOf('(allow file-write* (literal "/w/odd');
    expect(allow).toBeGreaterThan(profile.indexOf('(deny file-write*)'));
    expect(profile).toContain(
      '(allow file-write* (literal "/w/odd \\"name\\".txt") (subpath "/w/d") (regex "^/w/\\\\.![0-9]+!odd \\"name\\"\\\\.txt$"))'
    );
  });

  it('keeps the denied paths last, so an allow never opens one', () => {
    expect(profile.indexOf('(allow file-write* (literal "/w/odd')).toBeLessThan(profile.indexOf('(deny file-read* file-write*'));
    expect(profile.trim().split('\n').at(-1)).toMatch(/^\(deny file-read\* file-write\*/);
  });

  it('adds no allow line without a write allow', () => {
    const plain = buildHostRunProfile({ scratchDir: '/tmp/scratch', denyPaths: [], denyExec: [], denyMach: [] });
    expect(plain.match(/allow file-write\*/g)).toHaveLength(1);
  });
});

describe('ancestorPaths', () => {
  it('lists every folder above each path, up to the root, deduped and sorted', () => {
    expect(ancestorPaths(['/Users/u/Library/Application Support/Boundary'])).toEqual([
      '/',
      '/Users',
      '/Users/u',
      '/Users/u/Library',
      '/Users/u/Library/Application Support',
    ]);
    expect(ancestorPaths(['/a/b/c', '/a/d'])).toEqual(['/', '/a', '/a/b']);
  });
});

describe('buildSystemRunProfile', () => {
  const profile = buildSystemRunProfile({
    scratchDir: '/tmp/scratch',
    denyPaths: ['/Users/me/Library/Keychains'],
    denyExec: ['/usr/bin/osascript', '/usr/bin/true'],
    denyMach: ['com.apple.a', 'com.apple.b'],
    allowExec: '/usr/bin/true',
    allowMach: ['com.apple.b'],
    allowPreferenceWrite: false,
  });
  const lines = profile.trim().split('\n');

  it('opens writes and denies network and lsopen', () => {
    expect(lines).not.toContain('(deny file-write*)');
    expect(profile).toContain('(deny network*)');
    expect(profile).toContain('(deny lsopen)');
    expect(profile).toContain('(allow signal (target same-sandbox))');
  });

  it('denies preference writes unless the run is a defaults action', () => {
    expect(profile).toContain('(deny user-preference-write)');
    const open = buildSystemRunProfile({ scratchDir: '/tmp/s', denyPaths: [], denyExec: [], denyMach: [], allowExec: '/usr/bin/defaults', allowPreferenceWrite: true });
    expect(open).not.toContain('user-preference-write');
  });

  it('denies every program but the allowed one, and always sudo and su', () => {
    const exec = lines.find((line) => line.startsWith('(deny process-exec')) ?? '';
    expect(exec).toContain('"/usr/bin/osascript"');
    expect(exec).not.toContain('"/usr/bin/true"');
    expect(exec).toContain('(literal "/usr/bin/sudo")');
    expect(exec).toContain('(literal "/usr/bin/su")');
    expect(exec).toContain('(subpath "/tmp/scratch")');
    const sudoAllowed = buildSystemRunProfile({ scratchDir: '/tmp/s', denyPaths: [], denyExec: [], denyMach: [], allowExec: '/usr/bin/sudo', allowPreferenceWrite: false });
    expect(sudoAllowed).toContain('(literal "/usr/bin/sudo")');
  });

  it('denies the Mach services minus the allowed ones, and omits the rule when none are left', () => {
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.a"))');
    expect(profile).not.toContain('com.apple.b');
    const none = buildSystemRunProfile({ scratchDir: '/tmp/s', denyPaths: [], denyExec: [], denyMach: [], allowExec: '/x', allowPreferenceWrite: false });
    expect(none).not.toContain('mach-lookup');
  });

  it('ends with the floor deny and the write deny on its parent folders', () => {
    expect(lines.at(-2)).toBe('(deny file-read* file-write* (subpath "/Users/me/Library/Keychains"))');
    expect(lines.at(-1)).toMatch(/^\(deny file-write\* \(literal "\/"\) \(literal "\/Users"\)/);
    expect(lines.at(-1)).toContain('(literal "/Users/me/Library")');
    expect(lines.at(-1)).not.toContain('Keychains');
  });

  it('omits both floor lines without deny paths', () => {
    const bare = buildSystemRunProfile({ scratchDir: '/tmp/s', denyPaths: [], denyExec: [], denyMach: [], allowExec: '/x', allowPreferenceWrite: false });
    expect(bare).not.toContain('file-read*');
    expect(bare).not.toContain('(deny file-write*');
  });
});
