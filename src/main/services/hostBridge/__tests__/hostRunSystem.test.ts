import { describe, expect, it } from 'vitest';
import { classifySystemRun, type SystemRunContext } from '../hostRunSystem';

interface Node { uid: number; mode: number; isFile: boolean }
const ROOT_DIRS = ['/', '/usr', '/usr/bin', '/usr/sbin', '/bin', '/sbin'];
const FILES: Record<string, string> = {
  '/usr/sbin/diskutil': '', '/bin/launchctl': '', '/usr/bin/tmutil': '', '/usr/bin/tccutil': '',
  '/usr/bin/pmset': '', '/usr/sbin/scutil': '', '/usr/sbin/systemsetup': '', '/usr/sbin/networksetup': '',
  '/usr/bin/dscacheutil': '', '/usr/sbin/lsof': '', '/usr/bin/du': '', '/bin/ls': '', '/usr/bin/fs_usage': '',
  '/usr/bin/find': '', '/bin/rm': '', '/bin/mv': '', '/bin/cp': '', '/bin/mkdir': '', '/usr/sbin/chown': '',
  '/bin/chmod': '', '/bin/ln': '', '/usr/bin/touch': '', '/usr/bin/awk': '',
};

function makeCtx(over: { nodes?: Record<string, Partial<Node>>; links?: Record<string, string>; plist?: Record<string, unknown> | null; platform?: NodeJS.Platform } = {}): SystemRunContext {
  const nodes: Record<string, Node> = {};
  for (const d of ROOT_DIRS) nodes[d] = { uid: 0, mode: 0o755, isFile: false };
  for (const f of Object.keys(FILES)) nodes[f] = { uid: 0, mode: 0o755, isFile: true };
  for (const [k, v] of Object.entries(over.nodes ?? {})) nodes[k] = { ...(nodes[k] ?? { uid: 0, mode: 0o755, isFile: true }), ...v };
  const links = over.links ?? {};
  return {
    platform: over.platform ?? 'darwin',
    ownBundleId: 'app.boundary.desktop',
    fs: {
      realpath: async (p) => links[p] ?? p,
      stat: async (p) => {
        if (!nodes[p]) throw new Error('ENOENT');
        return nodes[p];
      },
      exists: async (p) => p in nodes,
    },
    readPlist: async () => (over.plist === undefined ? { Label: 'a', ProgramArguments: ['/bin/x', '-y'] } : over.plist),
  };
}

const run = (cmd: string, over?: Parameters<typeof makeCtx>[0]) => classifySystemRun(cmd, makeCtx(over));

describe('classifySystemRun', () => {
  it('runs diskutil mount and unmount verbs', async () => {
    expect(await run('diskutil unmount /Volumes/home')).toEqual({
      action: 'diskutil-unmount', argv: ['/usr/sbin/diskutil', 'unmount', '/Volumes/home'], elevated: false,
    });
    for (const [verb, action] of [['unmountDisk', 'diskutil-unmount'], ['mount', 'diskutil-mount'], ['mountDisk', 'diskutil-mount'], ['eject', 'diskutil-eject'], ['verifyVolume', 'diskutil-verify']]) {
      expect((await run(`diskutil ${verb} x`))?.action).toBe(action);
    }
    expect(await run('diskutil eraseDisk APFS x disk4')).toBeNull();
  });

  it('maps launchctl verbs and hands back the rest', async () => {
    for (const verb of ['bootout', 'kickstart', 'enable', 'disable']) {
      expect((await run(`launchctl ${verb} gui/501/x`))?.action).toBe(`launchctl-${verb}`);
    }
    expect(await run('launchctl asuser 501 x')).toBeNull();
    expect(await run('launchctl submit -l x -- y')).toBeNull();
    expect(await run('launchctl bootstrap gui/501 /p.plist')).toMatchObject({
      action: 'launchctl-bootstrap', plist: { label: 'a', program: ['/bin/x', '-y'] },
    });
    expect(await run('launchctl bootstrap gui/501 /p.plist', { plist: null })).toBeNull();
    expect(await run('launchctl bootstrap gui/501 /p.plist', { plist: { Program: '/bin/z', Label: 'b' } }))
      .toMatchObject({ plist: { label: 'b', program: ['/bin/z'] } });
    expect(await run('launchctl bootstrap gui/501 /p.plist', { plist: { ProgramArguments: ['/bin/z'] } })).toBeNull();
    expect(await run('launchctl bootstrap gui/501 /p.plist', { plist: { Label: 'b' } })).toBeNull();
  });

  it('maps tmutil verbs', async () => {
    expect((await run('tmutil startbackup'))?.action).toBe('tmutil-start');
    expect((await run('tmutil stopbackup'))?.action).toBe('tmutil-stop');
    expect((await run('tmutil thinlocalsnapshots / 1000000 1'))?.action).toBe('tmutil-thin');
    expect(await run('tmutil delete x')).toBeNull();
  });

  it('classifies defaults and its domain spellings', async () => {
    expect(await run('defaults write com.apple.dock autohide -bool true')).toEqual({
      action: 'defaults-write',
      argv: ['/usr/bin/defaults', 'write', 'com.apple.dock', 'autohide', '-bool', 'true'],
      elevated: false,
      defaults: { domain: 'com.apple.dock', key: 'autohide', value: '-bool true', wholeDomain: false },
    });
    for (const g of ['-g', 'NSGlobalDomain', '-globalDomain']) {
      expect((await run(`defaults write ${g} k v`))?.defaults?.domain).toBe('NSGlobalDomain');
    }
    for (const g of ['.GlobalPreferences', '.globalpreferences', 'Apple Global Domain', 'apple global domain', 'NSGLOBALDOMAIN']) {
      expect((await run(`defaults write '${g}' k v`))?.defaults?.domain).toBe('NSGlobalDomain');
    }
    expect((await run('defaults -currentHost write .GlobalPreferences k v'))?.defaults?.domain).toBe('currentHost:NSGlobalDomain');
    expect((await run('defaults -currentHost write com.x k v'))?.defaults?.domain).toBe('currentHost:com.x');
    expect((await run('defaults -currentHost write -g k v'))?.defaults?.domain).toBe('currentHost:NSGlobalDomain');
    expect((await run('defaults delete com.x'))?.defaults).toEqual({ domain: 'com.x', key: null, value: null, wholeDomain: true });
    expect((await run('defaults delete com.x k'))?.defaults?.wholeDomain).toBe(false);
    expect((await run('defaults rename com.x a b'))?.action).toBe('defaults-rename');
    for (const cmd of [
      'defaults write ~/x k v', 'defaults write /a/b k v', 'defaults write x.plist k v',
      'defaults -host h write com.x k v', 'defaults import com.x f', 'defaults write app.boundary.desktop k v',
      'defaults write com.github.Electron k v', 'defaults read com.x',
      'defaults write APP.Boundary.Desktop k v', 'defaults write app.boundary.desktop.helper k v',
      'defaults write com.github.electron k v', 'defaults write com.github.Electron.helper k v',
    ]) expect(await run(cmd)).toBeNull();
  });

  it('classifies tccutil reset', async () => {
    expect((await run('tccutil reset Camera'))?.action).toBe('tccutil-reset');
    expect((await run('tccutil reset All com.x.y'))?.action).toBe('tccutil-reset');
    expect(await run('tccutil other')).toBeNull();
  });

  describe('sudo', () => {
    it('runs allow-listed programs with their argument rules', async () => {
      expect(await run('sudo diskutil unmount /Volumes/x')).toEqual({
        action: 'sudo', elevated: true, argv: ['/usr/sbin/diskutil', 'unmount', '/Volumes/x'],
      });
      expect((await run('sudo diskutil list'))?.action).toBe('sudo');
      expect((await run('sudo /usr/sbin/diskutil info disk1'))?.action).toBe('sudo');
      expect((await run('sudo tmutil listbackups'))?.action).toBe('sudo');
      expect(await run('sudo launchctl bootstrap system /p.plist')).toMatchObject({
        action: 'sudo', argv: ['/bin/launchctl', 'bootstrap', 'system', '/p.plist'], plist: { label: 'a', program: ['/bin/x', '-y'] },
      });
      expect(await run('sudo launchctl bootstrap system /p.plist', { plist: null })).toBeNull();
      expect(await run('sudo launchctl bootstrap system /p.plist', { plist: { Label: 'b' } })).toBeNull();
      expect((await run('sudo find / -name x'))?.action).toBe('sudo');
      expect((await run('sudo scutil --set HostName m'))?.action).toBe('sudo');
      expect((await run('sudo rm /tmp/x'))?.argv).toEqual(['/bin/rm', '/tmp/x']);
    });

    it('hands back find forms that run or write', async () => {
      for (const flag of ['-exec rm x +', '-execdir rm x +', '-ok rm x', '-okdir rm x', '-delete', '-fprint0 f', '-fls f']) {
        expect(await run(`sudo find / ${flag}`)).toBeNull();
      }
    });

    it('hands back a relative program path and a relative plist', async () => {
      expect(await run('sudo ./ls')).toBeNull();
      expect(await run('sudo bin/ls')).toBeNull();
      expect(await run('launchctl bootstrap gui/501 p.plist')).toBeNull();
      expect(await run('sudo launchctl bootstrap system p.plist')).toBeNull();
    });

    it('hands back everything else', async () => {
      for (const cmd of [
        'sudo diskutil eraseDisk APFS x disk4', 'sudo -u bob ls', 'sudo -E ls', 'sudo bash -c x', 'sudo awk x',
        'sudo find / -exec rm {} ;', 'sudo find / -delete', 'sudo find / -fprint x', 'sudo scutil --dns',
        'sudo dscacheutil -q host', 'sudo defaults write com.x k v', 'sudo', 'sudo /tmp/diskutil list',
      ]) expect(await run(cmd)).toBeNull();
    });

    it('requires a root-owned chain with no group or other write', async () => {
      expect(await run('sudo ls', { links: { '/bin/ls': '/Users/u/ls' }, nodes: { '/Users/u/ls': { uid: 501 } } })).toBeNull();
      expect(await run('sudo ls', { nodes: { '/usr/sbin': { mode: 0o775 } } })).not.toBeNull(); // not on the ls chain
      expect(await run('sudo diskutil list', { nodes: { '/usr/sbin': { mode: 0o775 } } })).toBeNull();
      expect(await run('sudo ls', { nodes: { '/bin/ls': { uid: 501 } } })).toBeNull();
      expect(await run('sudo ls', { nodes: { '/bin': { mode: 0o757 } } })).toBeNull();
      expect(await run('sudo ls', { nodes: { '/': { uid: 501 } } })).toBeNull();
      expect(await run('sudo ls', { nodes: { '/bin/ls': { isFile: false } } })).toBeNull();
    });
  });

  it('hands back anything but one stage of plain words', async () => {
    for (const cmd of ['ls | sudo rm x', 'sudo rm x; ls', 'sudo rm "$HOME/x"', 'diskutil unmount x | cat', 'defaults write com.x k v > f']) {
      expect(await run(cmd)).toBeNull();
    }
  });

  it('returns null off macOS', async () => {
    for (const cmd of ['diskutil unmount x', 'launchctl enable x', 'tmutil startbackup', 'defaults write com.x k v', 'tccutil reset Camera', 'sudo ls']) {
      expect(await run(cmd, { platform: 'linux' })).toBeNull();
    }
  });
});
