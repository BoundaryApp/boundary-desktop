import { describe, expect, it } from 'vitest';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { CARD_ITEMS_MAX, defaultsGrantAllowed, describeLasting, type ConsequenceDeps } from '../hostConsequence';
import type { SystemRun } from '../hostRunSystem';
import type { PredictedWrite } from '../hostRunPredict';
import type { VolumeInfo } from '../volumes';

const LOCAL: VolumeInfo = { mountPoint: '/', fsType: 'apfs', network: false, dev: 1 };
const HOME_SHARE: VolumeInfo = { mountPoint: '/Volumes/home', fsType: 'smbfs', network: true, dev: 2 };
const MEDIA_SHARE: VolumeInfo = { mountPoint: '/Volumes/media', fsType: 'smbfs', network: true, dev: 3 };

function deps(sizes: Record<string, number> = {}): ConsequenceDeps {
  return {
    home: '/Users/u',
    size: async (p) => sizes[p] ?? null,
    volumeOf: async (p) =>
      p.startsWith('/Volumes/home') ? HOME_SHARE : p.startsWith('/Volumes/media') ? MEDIA_SHARE : LOCAL,
  };
}

const w = (p: string, op: PredictedWrite['op']): PredictedWrite => ({ path: p, op });

describe('describeLasting', () => {
  it('names deletes on a network share with sizes and offers a delete grant', async () => {
    const card = await describeLasting(
      { reason: 'network-volume', writes: [w('/Volumes/home/a.docx', 'delete'), w('/Volumes/home/b.docx', 'delete')] },
      deps({ '/Volumes/home/a.docx': 2_200_000, '/Volumes/home/b.docx': 162 })
    );
    expect(card.title).toBe('Delete 2 files on "home"');
    expect(card.consequence.loss).toBe("Network shares have no Trash. These files can't be recovered after this.");
    expect(card.consequence.items).toEqual([
      { label: '/Volumes/home/a.docx', size: 2_200_000 },
      { label: '/Volumes/home/b.docx', size: 162 },
    ]);
    expect(card.consequence.more).toBe(0);
    expect(card.grant).toEqual({ resource: 'network-delete:/Volumes/home', description: 'Don\'t ask again for deletes on "home"' });
    expect(card.coveredBy).toEqual(['network-delete:/Volumes/home']);
  });

  it('names one file in the singular', async () => {
    const card = await describeLasting({ reason: 'network-volume', writes: [w('/Volumes/home/a', 'delete')] }, deps());
    expect(card.title).toBe('Delete 1 file on "home"');
  });

  it('names changes on a network share, covered by a delete grant too', async () => {
    const card = await describeLasting({ reason: 'network-volume', writes: [w('/Volumes/home/a.txt', 'modify')] }, deps());
    expect(card.title).toBe('Change 1 file on "home"');
    expect(card.consequence.loss).toBe(
      `Network shares have no Trash, and ${APP_NAME} can't keep the originals. These changes can't be undone.`
    );
    expect(card.grant).toEqual({ resource: 'network-change:/Volumes/home', description: 'Don\'t ask again for changes on "home"' });
    expect(card.coveredBy).toEqual(['network-change:/Volumes/home', 'network-delete:/Volumes/home']);
  });

  it('writes on two volumes offer no grant', async () => {
    const card = await describeLasting(
      { reason: 'network-volume', writes: [w('/Volumes/home/a', 'delete'), w('/Volumes/media/b', 'delete')] },
      deps()
    );
    expect(card.title).toBe('Delete 2 files on network shares');
    expect(card.grant).toBeNull();
    expect(card.coveredBy).toEqual([]);
  });

  it('a mount it cannot identify gets no name and no grant', async () => {
    const unknown: VolumeInfo = { mountPoint: '/', fsType: 'unknown', network: true, dev: 9 };
    const d = { ...deps(), volumeOf: async () => unknown };
    const card = await describeLasting({ reason: 'network-volume', writes: [w('/Users/u/mnt/a', 'delete')] }, d);
    expect(card.title).toBe('Delete 1 file on a network share');
    expect(card.grant).toBeNull();
    expect(card.coveredBy).toEqual([]);
    const large = await describeLasting({ reason: 'over-copy-cap', writes: [w('/Users/u/mnt/a', 'modify')] }, d);
    expect(large.grant).toBeNull();
    expect(large.coveredBy).toEqual([]);
  });

  it('names changes too large to keep with their total and a per-volume grant', async () => {
    const card = await describeLasting(
      { reason: 'over-copy-cap', writes: [w('/Users/u/a.iso', 'modify'), w('/Users/u/b.iso', 'delete')] },
      deps({ '/Users/u/a.iso': 1.5 * 1024 ** 3, '/Users/u/b.iso': 1024 ** 3 })
    );
    expect(card.title).toBe('Change 2 files (2.5 GB)');
    expect(card.consequence.loss).toBe(`These are too large for ${APP_NAME} to keep a copy (over 1 GB), so the changes can't be undone.`);
    expect(card.consequence.items.map((item) => item.label)).toEqual(['~/a.iso', '~/b.iso']);
    expect(card.grant).toEqual({ resource: 'too-large:/', description: "Don't ask again for changes too large to keep on this computer" });
  });

  it('names a full restore area with no grant', async () => {
    const card = await describeLasting({ reason: 'restore-full', writes: [w('/Users/u/a', 'modify')] }, deps({ '/Users/u/a': 10 }));
    expect(card.title).toBe('Change 1 file (10 B)');
    expect(card.consequence.loss).toBe(`${APP_NAME}'s restore area is full (10 GB), so it can't keep the originals. The changes can't be undone.`);
    expect(card.grant).toBeNull();
  });

  it('names unreadable originals with no grant', async () => {
    const card = await describeLasting({ reason: 'original-unreadable', writes: [w('/Users/u/a', 'modify')] }, deps({ '/Users/u/a': 10 }));
    expect(card.consequence.loss).toBe(`${APP_NAME} can't read some of the originals to keep them, so the changes can't be undone.`);
    expect(card.grant).toBeNull();
  });

  it('names one start-up file by its verb and offers no grant', async () => {
    const loss = `Start-up files and launch agents run every time you log in or open a shell, and ${APP_NAME} doesn't keep them for Undo.`;
    const edit = await describeLasting({ reason: 'startup-item', writes: [w('/Users/u/.zshrc', 'modify')] }, deps());
    expect(edit.title).toBe('Edit ~/.zshrc');
    expect(edit.consequence.loss).toBe(loss);
    expect(edit.grant).toBeNull();
    expect((await describeLasting({ reason: 'startup-item', writes: [w('/Users/u/.zshrc', 'delete')] }, deps())).title).toBe('Delete ~/.zshrc');
    expect((await describeLasting({ reason: 'startup-item', writes: [w('/Users/u/.zshrc', 'create')] }, deps())).title).toBe('Create ~/.zshrc');
    const two = await describeLasting(
      { reason: 'startup-item', writes: [w('/Users/u/.zshrc', 'modify'), w('/Users/u/.bashrc', 'modify')] },
      deps()
    );
    expect(two.title).toBe('Change 2 start-up files');
    expect(two.consequence.loss).toBe(loss);
  });

  it('names a start-up write mixed with other files', async () => {
    const card = await describeLasting(
      { reason: 'startup-item', writes: [w('/Users/u/.zshrc', 'modify'), w('/Users/u/notes.txt', 'modify')] },
      deps()
    );
    expect(card.title).toBe('Change 2 files, including start-up files');
    // The other files run with nothing kept too, so the loss line covers them.
    expect(card.consequence.loss).toBe(
      `Start-up files and launch agents run every time you log in or open a shell. ${APP_NAME} doesn't keep any of these files for Undo, so none of these changes can be undone.`
    );
    expect(card.consequence.items.map((item) => item.label)).toEqual(['~/.zshrc', '~/notes.txt']);
  });

  it('hands back a command run as another user', async () => {
    const card = await describeLasting({ reason: 'other-user', program: 'sudo', command: 'sudo rm x' }, deps());
    expect(card.title).toBe('Run a command as another user');
    expect(card.consequence).toEqual({
      loss: `${APP_NAME} can't run this yet. The agent will give you the command to run in Terminal.`,
      items: [],
      more: 0,
      command: 'sudo rm x',
      handBack: true,
    });
    expect(card.grant).toBeNull();
  });

  it('hands back a blocked program by name', async () => {
    const card = await describeLasting({ reason: 'blocked-program', program: 'osascript', command: "osascript -e 'x'" }, deps());
    expect(card.title).toBe('Run osascript');
    expect(card.consequence.handBack).toBe(true);
    expect(card.grant).toBeNull();
  });

  it('200 deletes list 8 items and 192 more', async () => {
    const writes = Array.from({ length: 200 }, (_, i) => w(`/Volumes/home/f${i}`, 'delete'));
    const card = await describeLasting({ reason: 'network-volume', writes }, deps());
    expect(CARD_ITEMS_MAX).toBe(8);
    expect(card.consequence.items).toHaveLength(8);
    expect(card.consequence.more).toBe(192);
    expect(card.title).toBe('Delete 200 files on "home"');
  });

  it('counts a folder removed whole as a folder, not a file', async () => {
    const one = await describeLasting({ reason: 'network-volume', writes: [w('/Volumes/home/d', 'delete-tree')] }, deps());
    expect(one.title).toBe('Delete 1 folder on "home"');
    const mixed = await describeLasting(
      { reason: 'network-volume', writes: [w('/Volumes/home/a', 'delete'), w('/Volumes/home/b', 'delete'), w('/Volumes/home/d', 'delete-tree')] },
      deps()
    );
    expect(mixed.title).toBe('Delete 2 files and 1 folder on "home"');
  });

  it('shows a folder removed whole with no size', async () => {
    const card = await describeLasting({ reason: 'network-volume', writes: [w('/Volumes/home/d', 'delete-tree')] }, deps({ '/Volumes/home/d': 99 }));
    expect(card.consequence.items).toEqual([{ label: '/Volumes/home/d', size: null }]);
  });
});

describe('describeLasting for system runs', () => {
  const sys = (run: SystemRun, command = 'cmd') => describeLasting({ reason: 'system-run', run, command }, deps());
  const dflt = (domain: string, over: Partial<NonNullable<SystemRun['defaults']>> = {}): SystemRun => ({
    action: 'defaults-write',
    argv: ['/usr/bin/defaults', 'write'],
    elevated: false,
    defaults: { domain, key: 'autohide', value: '-bool true', wholeDomain: false, ...over },
  });

  it('shows sudo with the resolved path and no grant', async () => {
    const run: SystemRun = { action: 'sudo', argv: ['/usr/sbin/diskutil', 'unmount', '/Volumes/x'], elevated: true };
    const card = await sys(run, 'sudo diskutil unmount /Volumes/x');
    expect(card.title).toBe('Run a command as administrator');
    expect(card.title).not.toContain('diskutil');
    expect(card.consequence.loss).toContain('full control of this Mac');
    expect(card.consequence.loss).toContain('password');
    expect(card.consequence.command).toBe('/usr/sbin/diskutil unmount /Volumes/x');
    expect(card.grant).toBeNull();
    expect(card.coveredBy).toEqual([]);
  });

  it('shows the real working folder in a row on a sudo card, and only there', async () => {
    const run: SystemRun = { action: 'sudo', argv: ['/usr/sbin/diskutil', 'unmount', '/Volumes/x'], elevated: true };
    const card = await describeLasting({ reason: 'system-run', run, command: 'sudo diskutil unmount /Volumes/x', cwd: '/private/tmp/work' }, deps());
    expect(card.consequence.items).toEqual([{ label: 'In: /private/tmp/work', size: null }]);
    expect(card.title).not.toContain('/private');
    const user = await describeLasting({ reason: 'system-run', run: { ...run, action: 'diskutil-unmount', elevated: false }, command: 'diskutil unmount /Volumes/x' }, deps());
    expect(user.consequence.items).toEqual([]);
  });

  it('lists what a launchctl bootstrap starts', async () => {
    const run: SystemRun = {
      action: 'launchctl-bootstrap',
      argv: ['/bin/launchctl', 'bootstrap'],
      elevated: false,
      plist: { label: 'a', program: ['/bin/x', '-y'] },
    };
    const card = await sys(run, 'launchctl bootstrap gui/501 a.plist');
    expect(card.title).toBe('Start a background service');
    expect(card.consequence.items).toEqual([
      { label: 'Label: a', size: null },
      { label: 'Runs: /bin/x -y', size: null },
    ]);
    expect(card.consequence.command).toBe('launchctl bootstrap gui/501 a.plist');
    expect(card.grant).toBeNull();
  });

  it('titles every other action from fixed strings', async () => {
    const titles: Record<string, string> = {
      'launchctl-bootout': 'Stop a background service',
      'launchctl-kickstart': 'Restart a background service',
      'launchctl-enable': 'Turn on a background service',
      'launchctl-disable': 'Turn off a background service',
      'diskutil-mount': 'Mount a disk',
      'diskutil-unmount': 'Unmount a disk',
      'diskutil-eject': 'Eject a disk',
      'diskutil-verify': 'Check a disk',
      'tmutil-start': 'Start a Time Machine backup',
      'tmutil-stop': 'Stop a Time Machine backup',
      'tmutil-thin': 'Remove local Time Machine snapshots',
      'tccutil-reset': 'Reset privacy permissions',
    };
    for (const [action, title] of Object.entries(titles)) {
      const card = await sys({ action: action as SystemRun['action'], argv: ['/x/secret', 'arg'], elevated: false }, 'the command');
      expect(card.title).toBe(title);
      expect(card.consequence.command).toBe('the command');
      expect(card.consequence.items).toEqual([]);
      expect(card.grant).toBeNull();
      expect(card.coveredBy).toEqual([]);
    }
    expect((await sys({ action: 'diskutil-unmount', argv: ['/x'], elevated: false })).consequence.loss).toContain('lose unsaved work');
    expect((await sys({ action: 'tmutil-thin', argv: ['/x'], elevated: false })).consequence.loss).toContain("can't be restored");
    expect((await sys({ action: 'tccutil-reset', argv: ['/x'], elevated: false })).consequence.loss).toContain('ask again');
  });

  it('offers a per-domain grant for defaults write', async () => {
    const card = await sys(dflt('com.apple.dock'));
    expect(card.title).toBe('Change a setting');
    expect(card.consequence.items).toEqual([
      { label: 'Domain: com.apple.dock', size: null },
      { label: 'Key: autohide', size: null },
      { label: 'Value: -bool true', size: null },
    ]);
    expect(card.grant).toEqual({ resource: 'defaults:com.apple.dock', description: "Don't ask again for settings in com.apple.dock" });
    expect(card.coveredBy).toEqual(['defaults:com.apple.dock']);
  });

  it('skips null rows and titles delete and rename', async () => {
    const del = await sys({ ...dflt('com.x', { value: null }), action: 'defaults-delete' });
    expect(del.title).toBe('Delete a setting');
    expect(del.consequence.items.map((i) => i.label)).toEqual(['Domain: com.x', 'Key: autohide']);
    expect(del.grant?.resource).toBe('defaults:com.x');
    expect((await sys({ ...dflt('com.x'), action: 'defaults-rename' })).title).toBe('Rename a setting');
    expect((await sys({ ...dflt('com.x'), action: 'defaults-rename' })).grant?.resource).toBe('defaults:com.x');
  });

  it('labels the new name on a rename', async () => {
    const card = await sys({ ...dflt('com.x', { key: 'old', value: 'new' }), action: 'defaults-rename' });
    expect(card.consequence.items).toEqual([
      { label: 'Domain: com.x', size: null },
      { label: 'Key: old', size: null },
      { label: 'New key: new', size: null },
    ]);
  });

  it('gives no grant for deleting a whole domain', async () => {
    const card = await sys({ ...dflt('com.x', { key: null, value: null, wholeDomain: true }), action: 'defaults-delete' });
    expect(card.grant).toBeNull();
    expect(card.coveredBy).toEqual([]);
  });

  it('gives no grant for protected domains', async () => {
    for (const d of ['NSGlobalDomain', 'com.apple.TCC.x', 'com.apple.loginwindow', 'currentHost:NSGlobalDomain', 'COM.APPLE.terminal']) {
      const card = await sys(dflt(d));
      expect(card.grant).toBeNull();
      expect(card.coveredBy).toEqual([]);
    }
    expect(defaultsGrantAllowed('com.apple.security.x')).toBe(false);
    expect(defaultsGrantAllowed('.GlobalPreferences')).toBe(false);
    expect(defaultsGrantAllowed('Apple Global Domain')).toBe(false);
    expect(defaultsGrantAllowed('com.googlecode.iterm2')).toBe(false);
    expect(defaultsGrantAllowed('com.apple.universalaccess')).toBe(false);
    expect(defaultsGrantAllowed('com.apple.dock')).toBe(true);
  });

  it('keeps currentHost in the resource and says this Mac only', async () => {
    const card = await sys(dflt('currentHost:com.x'));
    expect(card.consequence.items[0]).toEqual({ label: 'Domain: com.x (this Mac only)', size: null });
    expect(card.grant).toEqual({ resource: 'defaults:currentHost:com.x', description: "Don't ask again for settings in com.x on this Mac" });
    expect(card.coveredBy).toEqual(['defaults:currentHost:com.x']);
  });
});
