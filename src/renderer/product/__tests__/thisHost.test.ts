import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36';

/** Loads the copy as a window on that system does: the words are fixed when the module loads. */
async function copyOn(userAgent: string) {
  vi.resetModules();
  vi.stubGlobal('navigator', { userAgent });
  const [host, startup, preparing, confidential] = await Promise.all([
    import('../thisHost'),
    import('../startup/startupModel'),
    import('../../setup/preparingSteps'),
    import('../inference/confidentialCopy'),
  ]);
  return { host, startup, preparing, confidential: JSON.stringify(confidential.CONFIDENTIAL_COPY) };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.resetModules());

describe('host wording', () => {
  it('names a Mac on macOS', async () => {
    const { host, startup, preparing, confidential } = await copyOn(MAC);
    expect(host).toMatchObject({
      THIS_HOST: 'this Mac',
      THIS_HOST_TITLE: 'This Mac',
      YOUR_HOST: 'your Mac',
      YOUR_HOST_TITLE: 'Your Mac',
      HOST_KEYCHAIN: 'your Mac’s keychain',
      THIS_HOST_KEYCHAIN: 'this Mac’s keychain',
      HOST_SYSTEM: 'macOS',
      INSTALL_GIT: 'Installing the Xcode command line tools adds it.',
      FILE_MANAGER: 'Finder',
      TRASH: 'Trash',
      SETTINGS_APP: 'System Settings',
      PRIVACY_SETTINGS_PATH: 'System Settings › Privacy & Security',
      NOTIFICATIONS_KEPT: 'macOS keeps notifications in Notification Center and may show them on the lock screen.',
    });
    expect(startup.stageCopy('hostSetup', 'launch')).toBe('Setting things up on this Mac');
    expect(startup.STARTUP_TOOLS[0].benefit).toContain('not directly on your Mac.');
    expect(preparing.preparingDescription({ stage: 'docker', reached: ['docker'], stageStartedAt: 0 })).toContain(
      'is checking this Mac before setup.'
    );
    expect(confidential).toContain('Your Mac checks the sealed hardware');
    expect(confidential).toContain('prove to your Mac what they are. Your Mac encrypts');
    expect(confidential).toContain('stores your keys on this Mac and');
  });

  it.each([
    [
      'Windows',
      WINDOWS,
      {
        FILE_MANAGER: 'File Explorer',
        TRASH: 'Recycle Bin',
        SETTINGS_APP: 'Settings',
        PRIVACY_SETTINGS_PATH: 'Settings › Privacy & security',
        NOTIFICATIONS_KEPT: 'Windows keeps notifications in its notification center and may show them on the lock screen.',
      },
    ],
    [
      'Linux',
      LINUX,
      {
        FILE_MANAGER: 'your file manager',
        TRASH: 'Trash',
        SETTINGS_APP: 'your system settings',
        PRIVACY_SETTINGS_PATH: 'your system settings',
        NOTIFICATIONS_KEPT: 'Your system may keep notifications and show them on the lock screen.',
      },
    ],
  ])('names a computer on %s', async (_name, userAgent, ownWords) => {
    const { host, startup, preparing, confidential } = await copyOn(userAgent);
    expect(host).toMatchObject({
      THIS_HOST: 'this computer',
      THIS_HOST_TITLE: 'This computer',
      YOUR_HOST: 'your computer',
      YOUR_HOST_TITLE: 'Your computer',
      HOST_KEYCHAIN: 'your system keychain',
      THIS_HOST_KEYCHAIN: 'your system keychain',
      HOST_SYSTEM: 'the system',
      INSTALL_GIT: 'Install Git, then try again.',
      ...ownWords,
    });
    expect(startup.stageCopy('hostSetup', 'launch')).toBe('Setting things up on this computer');
    expect(preparing.preparingDescription({ stage: 'docker', reached: ['docker'], stageStartedAt: 0 })).toContain(
      'is checking this computer before setup.'
    );
    expect(confidential).toContain('Your computer checks the sealed hardware');
    expect(JSON.stringify(startup.STARTUP_TOOLS) + confidential).not.toMatch(/\bMac\b/);
  });
});
