import { fileManagerName, hostNoun, trashName, type HostNoun } from '../../shared/hostRunLabel';

const USER_AGENT = typeof navigator === 'undefined' ? '' : navigator.userAgent;
const IS_MAC = USER_AGENT.includes('Macintosh');
const IS_WINDOWS = USER_AGENT.includes('Windows');

/** How copy names the computer the app runs on. */
export const THIS_HOST: HostNoun = hostNoun(IS_MAC);

/** `THIS_HOST` at the start of a sentence or label. */
export const THIS_HOST_TITLE = IS_MAC ? 'This Mac' : 'This computer';

/** The same computer where a sentence reads better with "your". */
export const YOUR_HOST = IS_MAC ? 'your Mac' : 'your computer';

/** `YOUR_HOST` at the start of a sentence. */
export const YOUR_HOST_TITLE = IS_MAC ? 'Your Mac' : 'Your computer';

/** What encrypts stored keys: the macOS keychain, or what Windows or the Linux desktop provides. */
export const HOST_KEYCHAIN = IS_MAC ? 'your Mac’s keychain' : 'your system keychain';

/** `HOST_KEYCHAIN` where the sentence names this machine rather than the user's. */
export const THIS_HOST_KEYCHAIN = IS_MAC ? 'this Mac’s keychain' : 'your system keychain';

/** What shares the computer's memory with the user's apps. */
export const HOST_SYSTEM = IS_MAC ? 'macOS' : 'the system';

/** Whether agents can use this computer's own calendars: the helper that reads them is macOS-only. */
export const HAS_MAC_CALENDARS = IS_MAC;

/** How to get Git where it's missing. */
export const INSTALL_GIT = IS_MAC ? 'Installing the Xcode command line tools adds it.' : 'Install Git, then try again.';

/** The app "Show in …" and "Open in …" bring up. */
export const FILE_MANAGER = fileManagerName(IS_MAC ? 'mac' : IS_WINDOWS ? 'windows' : 'other');

/** Where deleted files wait, after "the": Trash, or Recycle Bin on Windows. */
export const TRASH = trashName(IS_WINDOWS);

/** The app that holds the system's settings, after "Open". Linux desktops each name their own. */
export const SETTINGS_APP = IS_MAC ? 'System Settings' : IS_WINDOWS ? 'Settings' : 'your system settings';

/** Where the camera and microphone switches are, after "in". */
export const PRIVACY_SETTINGS_PATH = IS_MAC
  ? `${SETTINGS_APP} › Privacy & Security`
  : IS_WINDOWS
    ? `${SETTINGS_APP} › Privacy & security`
    : SETTINGS_APP;

/** What the system does with a notification after showing it. */
export const NOTIFICATIONS_KEPT = IS_MAC
  ? 'macOS keeps notifications in Notification Center and may show them on the lock screen.'
  : IS_WINDOWS
    ? 'Windows keeps notifications in its notification center and may show them on the lock screen.'
    : 'Your system may keep notifications and show them on the lock screen.';
