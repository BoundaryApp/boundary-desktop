import { describe, expect, it } from 'vitest';
import { buildHostRunProfile, writeAllowFor } from '../hostRunProfile';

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
