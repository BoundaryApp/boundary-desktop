import { describe, expect, it } from 'vitest';
import { readHelperSplit, splitFirstStage } from '../hostRunCommand';
import { buildHostRunProfile, sbplString } from '../hostRunProfile';

describe('splitFirstStage', () => {
  it('splits plain words and keeps the rest of the pipeline', () => {
    expect(splitFirstStage("log show --last 5m --predicate 'eventMessage contains \"panic\"' | grep -i x | head")).toEqual({
      words: ['log', 'show', '--last', '5m', '--predicate', 'eventMessage contains "panic"'],
      rest: 'grep -i x | head',
    });
  });

  it('accepts double quotes without expansions', () => {
    expect(splitFirstStage('ps -o "pid,comm"')).toEqual({ words: ['ps', '-o', 'pid,comm'], rest: null });
  });

  it.each([
    'ps $(id -u)',
    'ps `id`',
    'ps "$HOME"',
    'ps; rm -rf x',
    'ps && rm x',
    'ps || true',
    'ps > out.txt',
    'ps < in',
    'ps &',
    "ps 'unclosed",
    'ps \\x',
    '| grep x',
    'ps |',
  ])('returns null for %s', (command) => {
    expect(splitFirstStage(command)).toBeNull();
  });
});

describe('readHelperSplit', () => {
  it('runs log show and ps as helpers', () => {
    expect(readHelperSplit('log show --last 1m')).toEqual({ argv: ['/usr/bin/log', 'show', '--last', '1m'], rest: null });
    expect(readHelperSplit('/bin/ps -ax | wc -l')).toEqual({ argv: ['/bin/ps', '-ax'], rest: 'wc -l' });
    expect(readHelperSplit('smbutil statshares -a')).toEqual({ argv: ['/usr/bin/smbutil', 'statshares', '-a'], rest: null });
    expect(readHelperSplit('top -l 1 -n 5')?.argv[0]).toBe('/usr/bin/top');
  });

  it.each([
    'log erase --all',
    'log config --mode level:debug',
    'top',
    'smbutil remove x',
    'cat /etc/hosts',
    'ps $(whoami)',
  ])('keeps %s in the sandbox', (command) => {
    expect(readHelperSplit(command)).toBeNull();
  });
});

describe('buildHostRunProfile', () => {
  const profile = buildHostRunProfile({
    scratchDir: '/tmp/scratch',
    denyPaths: ['/Users/me/Library/Keychains', '/Users/me/odd "name"'],
    denyExec: ['/usr/bin/osascript'],
    denyMach: ['com.apple.metadata.mds'],
  });

  it('denies writes, then allows the scratch folder', () => {
    expect(profile.indexOf('(deny file-write*)')).toBeLessThan(profile.indexOf('(allow file-write* (subpath "/tmp/scratch")'));
  });

  it('puts the denied paths last, so nothing after re-allows them', () => {
    const lines = profile.trim().split('\n');
    expect(lines.at(-1)).toBe(
      '(deny file-read* file-write* (subpath "/Users/me/Library/Keychains") (subpath "/Users/me/odd \\"name\\""))'
    );
  });

  it('denies network, programs, scratch executables and Mach services', () => {
    expect(profile).toContain('(deny network*)');
    expect(profile).toContain('(deny process-exec (subpath "/tmp/scratch") (literal "/usr/bin/osascript"))');
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.metadata.mds"))');
    expect(profile).toContain('(allow signal (target same-sandbox))');
  });

  it('escapes backslashes and quotes', () => {
    expect(sbplString('a\\b"c')).toBe('"a\\\\b\\"c"');
  });
});
