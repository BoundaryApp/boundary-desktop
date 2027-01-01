import path from 'node:path';

/**
 * What `host_run` can't touch (ADR 0077 §5–6). The Standard list covers personal stores and
 * credentials; the floor covers Boundary's own state and the stack's, at every level, because an
 * agent that can read the bridge tokens or grants can approve its own calls.
 */

/** Relative to the home folder, grouped as Settings → Computer access lists them. */
const STANDARD_HOME_GROUPS: { label: string; paths: string[] }[] = [
  {
    label: 'Mail, Messages, contacts and calls',
    paths: [
      'Library/Mail',
      'Library/Containers/com.apple.mail',
      'Library/Group Containers/group.com.apple.mail',
      'Library/Messages',
      'Library/Containers/com.apple.MobileSMS',
      'Library/Containers/com.apple.iChat',
      'Library/Application Support/AddressBook',
      'Library/Application Support/CallHistoryDB',
      'Library/Application Support/CallHistoryTransactions',
      'Library/Application Support/MobileSync',
      'Library/Application Support/Knowledge',
      'Library/Biome',
    ],
  },
  {
    label: 'Keychains and credentials',
    paths: [
      'Library/Keychains',
      'Library/Cookies',
      '.ssh',
      '.gnupg',
      '.aws',
      '.kube',
      '.netrc',
      '.docker/config.json',
      '.config/gh',
      '.config/gcloud',
      // The Boundary CLI's cloud tokens, and the key file and data of features that share a folder with it.
      '.config/boundary',
      '.local/share/boundary',
    ],
  },
  {
    label: 'Browser profiles',
    paths: [
      'Library/Safari',
      'Library/Containers/com.apple.Safari',
      'Library/Application Support/Google/Chrome',
      'Library/Application Support/BraveSoftware',
      'Library/Application Support/Microsoft Edge',
      'Library/Application Support/Firefox',
      'Library/Application Support/Arc',
    ],
  },
  {
    label: 'Password managers',
    paths: [
      'Library/Group Containers/2BUA8C4S2C.com.1password',
      'Library/Containers/com.1password.1password',
      'Library/Application Support/Bitwarden',
      'Library/Containers/com.bitwarden.desktop',
    ],
  },
];

/**
 * The Linux Standard list: the same groups, where Linux programs keep them. Snap builds of a
 * browser or mail client keep their profile under `~/snap/<name>/`, so those are listed too.
 */
const LINUX_STANDARD_HOME_GROUPS: { label: string; paths: string[] }[] = [
  {
    label: 'Mail, messages and contacts',
    paths: [
      '.thunderbird',
      'snap/thunderbird',
      '.local/share/evolution',
      '.config/evolution',
      '.config/Signal',
      'snap/signal-desktop',
      '.local/share/TelegramDesktop',
      '.config/Element',
    ],
  },
  {
    label: 'Keychains and credentials',
    paths: [
      '.local/share/keyrings',
      '.local/share/kwalletd',
      '.ssh',
      '.gnupg',
      '.aws',
      '.kube',
      '.netrc',
      '.docker/config.json',
      '.config/gh',
      '.config/gcloud',
      // The Boundary CLI's cloud tokens, and the key file and data of features that share a folder with it.
      '.config/boundary',
      '.local/share/boundary',
    ],
  },
  {
    label: 'Browser profiles',
    paths: [
      '.mozilla',
      'snap/firefox',
      '.config/google-chrome',
      '.config/chromium',
      'snap/chromium',
      '.config/BraveSoftware',
      '.config/microsoft-edge',
      '.config/vivaldi',
    ],
  },
  {
    label: 'Password managers',
    paths: ['.config/1Password', '.config/Bitwarden', 'snap/bitwarden', '.password-store', '.local/share/KeePass'],
  },
];

function homeGroups(platform: NodeJS.Platform): { label: string; paths: string[] }[] {
  return platform === 'linux' ? LINUX_STANDARD_HOME_GROUPS : STANDARD_HOME_GROUPS;
}

export function standardDenyPaths(home: string, platform: NodeJS.Platform = process.platform): string[] {
  return homeGroups(platform).flatMap((group) => group.paths.map((entry) => path.join(home, entry)));
}

/** The Standard list for display, with `~/` for the home folder. */
export function standardHiddenGroups(platform: NodeJS.Platform = process.platform): { label: string; paths: string[] }[] {
  return homeGroups(platform).map((group) => ({ label: group.label, paths: group.paths.map((entry) => `~/${entry}`) }));
}

/**
 * Boundary's `userData` (bridge tokens, grants, the audit log, and the pinned stack under it) and
 * a local stack's compose folder and data, which hold Hermes's `.env` and sessions. With `home`,
 * also the infrastructure data Boundary shares with other programs: it holds the server addresses
 * tokens are sent to. The rest of `~/.local/share/boundary` is only on the Standard list, because
 * the Boundary CLI needs it at Full.
 */
export function floorDenyPaths(state: {
  userData: string;
  stackRoot?: string | null;
  stackData?: string | null;
  /** Holds the shared infrastructure data and, on Linux, rootless Podman's volumes for the stack. */
  home?: string;
  platform?: NodeJS.Platform;
}): string[] {
  const out = [state.userData];
  if (state.stackRoot) out.push(path.join(state.stackRoot, '.env'));
  if (state.stackData) out.push(state.stackData);
  if (state.home) out.push(path.join(state.home, '.local/share/boundary/infra'));
  if ((state.platform ?? process.platform) === 'linux' && state.home) out.push(path.join(state.home, '.local/share/containers'));
  return out;
}

/**
 * Programs that act on other apps or the system rather than files, and so get round the
 * file-write rule. `osascript` sends Apple Events (which the profile can't deny), `open` launches
 * apps, `security` reads Keychains, and the rest change privileges or services.
 */
export const HOST_RUN_DENY_EXEC = [
  '/usr/bin/osascript',
  '/usr/bin/osacompile',
  '/usr/bin/open',
  '/usr/bin/shortcuts',
  '/usr/bin/automator',
  '/usr/bin/security',
  '/usr/bin/sudo',
  '/usr/bin/su',
  '/usr/bin/login',
  '/bin/launchctl',
  '/usr/bin/tccutil',
  '/usr/sbin/diskutil',
  '/usr/bin/tmutil',
  '/usr/bin/mdfind',
  '/usr/bin/mdls',
  '/usr/bin/mdutil',
];

/**
 * The Linux list. `no_new_privs` already stops setuid programs gaining privileges and the socket
 * deny cuts D-Bus, so these fail anyway; denying them gives a plain "Permission denied". Both the
 * merged-`/usr` and the older paths are listed; ones that don't exist are skipped.
 */
export const HOST_RUN_DENY_EXEC_LINUX = [
  ...['sudo', 'su', 'pkexec', 'doas', 'run0', 'crontab', 'at', 'secret-tool', 'xdg-open', 'gio'].map((name) => `/usr/bin/${name}`),
  '/bin/su',
  '/usr/sbin/run0',
];

/**
 * Spotlight answers from its index, not from files, so it would bypass the Standard list; it
 * returns as a search tool that filters results. Launch Services and the Security server act
 * for the caller.
 *
 * `(deny lsopen)` in the profile is what stops a program calling `LSOpenCFURLRef` itself:
 * denying `launchservicesd` alone doesn't (checked on macOS 26.6, 2026-12-08). The `lsd` and
 * quarantine names are a second layer that stops it without `lsopen`. They also make app lookups
 * such as "which app opens this file" come back empty.
 */
export const HOST_RUN_DENY_MACH = [
  'com.apple.metadata.mds',
  'com.apple.metadata.mds.legacy',
  'com.apple.coreservices.launchservicesd',
  'com.apple.lsd.mapdb',
  'com.apple.lsd.modifydb',
  'com.apple.coreservices.quarantine-resolver',
  'com.apple.coreservices.appleevents',
  'com.apple.SecurityServer',
];
