import path from 'node:path';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { HostConsequence } from '../../../shared/types/hostBridge';
import { formatBytes } from '../../../shared/utils/format';
import { protectedPathReason, type PredictedWrite } from './hostRunPredict';
import type { SystemAction, SystemRun } from './hostRunSystem';
import type { VolumeInfo } from './volumes';

/**
 * The consequence card for a `host_run` change Boundary can't undo (ADR 0077 §4, host access
 * phase 3). Every word comes from Boundary's reading of the call; the command itself is shown
 * only where Boundary can't name the files.
 */

/** The grant capability for Don't ask again choices. */
export const LASTING_CAPABILITY = 'host_lasting';
export const CARD_ITEMS_MAX = 8;

export type LastingCase =
  | { reason: 'network-volume' | 'over-copy-cap' | 'restore-full' | 'original-unreadable' | 'startup-item'; writes: PredictedWrite[] }
  | { reason: 'other-user' | 'blocked-program'; program: string; command: string }
  | { reason: 'system-run'; run: SystemRun; command: string; /** sudo: the real path the wrapper changes into as root. */ cwd?: string };

export interface ConsequenceCard {
  title: string;
  consequence: HostConsequence;
  /** Don't ask again; null where the kind can't be named or is the floor. */
  grant: { resource: string; description: string } | null;
  /** Saved grants that already cover this call: a delete grant covers changes on the same volume. */
  coveredBy: string[];
}

export interface ConsequenceDeps {
  home: string;
  /** Bytes of a file; null for a folder or a path that can't be read. */
  size(p: string): Promise<number | null>;
  volumeOf(p: string): Promise<VolumeInfo>;
}

const HAND_BACK_LOSS = `${APP_NAME} can't run this yet. The agent will give you the command to run in Terminal.`;
const STARTUP_LOSS = `Start-up files and launch agents run every time you log in or open a shell, and ${APP_NAME} doesn't keep them for Undo.`;
/** A start-up change mixed with other files: the other files run with nothing kept too. */
const STARTUP_MIXED_LOSS = `Start-up files and launch agents run every time you log in or open a shell. ${APP_NAME} doesn't keep any of these files for Undo, so none of these changes can be undone.`;
const KEEP_LOSS: Record<'over-copy-cap' | 'restore-full' | 'original-unreadable', string> = {
  'over-copy-cap': `These are too large for ${APP_NAME} to keep a copy (over 1 GB), so the changes can't be undone.`,
  'restore-full': `${APP_NAME}'s restore area is full (10 GB), so it can't keep the originals. The changes can't be undone.`,
  'original-unreadable': `${APP_NAME} can't read some of the originals to keep them, so the changes can't be undone.`,
};

const isDelete = (write: PredictedWrite): boolean => write.op === 'delete' || write.op === 'delete-tree';
const isFolderOp = (write: PredictedWrite): boolean => write.op === 'delete-tree' || write.op === 'create-dir';
const files = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'}`;

/** "3 files", "1 folder", "2 files and 1 folder": a folder removed or made whole counts as a folder. */
function count(writes: PredictedWrite[]): string {
  const folders = writes.filter(isFolderOp).length;
  const rest = writes.length - folders;
  const folderText = `${folders} ${folders === 1 ? 'folder' : 'folders'}`;
  if (!folders) return files(rest);
  return rest ? `${files(rest)} and ${folderText}` : folderText;
}

function homeLabel(p: string, home: string): string {
  if (p === home) return '~';
  return p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

/** `"home"` for a mounted volume; `this computer` for the root volume. */
function volumeName(volume: VolumeInfo): string {
  return volume.mountPoint === '/' ? 'this computer' : `"${path.basename(volume.mountPoint)}"`;
}

async function listItems(writes: PredictedWrite[], deps: ConsequenceDeps): Promise<{ items: HostConsequence['items']; total: number }> {
  let total = 0;
  const items: HostConsequence['items'] = [];
  for (const write of writes) {
    const size = isFolderOp(write) ? null : await deps.size(write.path);
    total += size ?? 0;
    if (items.length < CARD_ITEMS_MAX) items.push({ label: homeLabel(write.path, deps.home), size });
  }
  return { items, total };
}

/** The one volume every write is on, or null when they span several. */
async function soleVolume(writes: PredictedWrite[], deps: ConsequenceDeps): Promise<VolumeInfo | null> {
  let found: VolumeInfo | null = null;
  for (const write of writes) {
    const volume = await deps.volumeOf(write.path);
    if (found && found.mountPoint !== volume.mountPoint) return null;
    found = volume;
  }
  return found;
}

/** Domains whose settings run things or change who can do what: a card every time, no grant. */
const PROTECTED_DEFAULTS_DOMAINS: readonly string[] = [
  'NSGlobalDomain',
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'com.apple.loginwindow',
  'com.apple.universalaccess',
];
const PROTECTED_DEFAULTS_PREFIXES = ['com.apple.security', 'com.apple.TCC'];
const CURRENT_HOST = 'currentHost:';

const bareDomain = (domain: string): string => (domain.startsWith(CURRENT_HOST) ? domain.slice(CURRENT_HOST.length) : domain);

/** True when a Don't ask again may be offered for settings in this grant-form domain. */
export function defaultsGrantAllowed(domain: string): boolean {
  const name = bareDomain(domain).toLowerCase();
  // The classifier maps the global domain's other spellings to `NSGlobalDomain`; this is a backstop.
  if (name === '.globalpreferences' || name === 'apple global domain') return false;
  if (PROTECTED_DEFAULTS_DOMAINS.some((d) => d.toLowerCase() === name)) return false;
  return !PROTECTED_DEFAULTS_PREFIXES.some((p) => name.startsWith(p.toLowerCase()));
}

const LAUNCHCTL_LOSS = `Background services run on their own, and ${APP_NAME} can't undo this.`;
const DISK_LOSS = 'Apps using it may lose unsaved work.';
const NO_UNDO_LOSS = `${APP_NAME} can't undo this.`;
const SYSTEM_CARDS: Record<SystemAction, { title: string; loss: string }> = {
  sudo: {
    title: 'Run a command as administrator',
    loss: "It runs with full control of this Mac. macOS will ask for your password, and the changes can't be undone.",
  },
  'launchctl-bootstrap': { title: 'Start a background service', loss: LAUNCHCTL_LOSS },
  'launchctl-bootout': { title: 'Stop a background service', loss: LAUNCHCTL_LOSS },
  'launchctl-kickstart': { title: 'Restart a background service', loss: LAUNCHCTL_LOSS },
  'launchctl-enable': { title: 'Turn on a background service', loss: LAUNCHCTL_LOSS },
  'launchctl-disable': { title: 'Turn off a background service', loss: LAUNCHCTL_LOSS },
  'diskutil-mount': { title: 'Mount a disk', loss: NO_UNDO_LOSS },
  'diskutil-unmount': { title: 'Unmount a disk', loss: DISK_LOSS },
  'diskutil-eject': { title: 'Eject a disk', loss: DISK_LOSS },
  'diskutil-verify': { title: 'Check a disk', loss: NO_UNDO_LOSS },
  'tmutil-start': { title: 'Start a Time Machine backup', loss: NO_UNDO_LOSS },
  'tmutil-stop': { title: 'Stop a Time Machine backup', loss: NO_UNDO_LOSS },
  'tmutil-thin': { title: 'Remove local Time Machine snapshots', loss: "Snapshots it removes can't be restored." },
  'defaults-write': { title: 'Change a setting', loss: `${APP_NAME} doesn't keep the old value, so this can't be undone.` },
  'defaults-delete': { title: 'Delete a setting', loss: `${APP_NAME} doesn't keep the old value, so this can't be undone.` },
  'defaults-rename': { title: 'Rename a setting', loss: `${APP_NAME} doesn't keep the old value, so this can't be undone.` },
  'tccutil-reset': { title: 'Reset privacy permissions', loss: 'Apps will ask again for the permissions it resets.' },
};

function describeSystemRun(run: SystemRun, command: string, cwd?: string): ConsequenceCard {
  const { title, loss } = SYSTEM_CARDS[run.action];
  const items: HostConsequence['items'] = [];
  const row = (label: string): void => {
    items.push({ label, size: null });
  };
  let grant: ConsequenceCard['grant'] = null;
  const d = run.defaults;
  if (d) {
    row(`Domain: ${bareDomain(d.domain)}${d.domain.startsWith(CURRENT_HOST) ? ' (this Mac only)' : ''}`);
    if (d.key !== null) row(`Key: ${d.key}`);
    if (d.value !== null) row(`${run.action === 'defaults-rename' ? 'New key' : 'Value'}: ${d.value}`);
    const grantable = !(run.action === 'defaults-delete' && d.wholeDomain) && defaultsGrantAllowed(d.domain);
    if (grantable) {
      const where = d.domain.startsWith(CURRENT_HOST) ? ' on this Mac' : '';
      grant = { resource: `defaults:${d.domain}`, description: `Don't ask again for settings in ${bareDomain(d.domain)}${where}` };
    }
  }
  if (run.action === 'sudo' && cwd) row(`In: ${cwd}`);
  if (run.plist) {
    row(`Label: ${run.plist.label}`);
    row(`Runs: ${run.plist.program.join(' ')}`);
  }
  return {
    title,
    consequence: { loss, items, more: 0, command: run.action === 'sudo' ? run.argv.join(' ') : command },
    grant,
    coveredBy: grant ? [grant.resource] : [],
  };
}

export async function describeLasting(c: LastingCase, deps: ConsequenceDeps): Promise<ConsequenceCard> {
  if (c.reason === 'system-run') return describeSystemRun(c.run, c.command, c.cwd);
  if ('program' in c) {
    return {
      title: c.reason === 'other-user' ? 'Run a command as another user' : `Run ${c.program}`,
      consequence: { loss: HAND_BACK_LOSS, items: [], more: 0, command: c.command, handBack: true },
      grant: null,
      coveredBy: [],
    };
  }

  const { writes } = c;
  const { items, total } = await listItems(writes, deps);
  const more = writes.length - items.length;
  // volumeOf answers `/` with fsType `unknown` when the mount table has no match: name it
  // nothing and offer no grant, rather than calling it this computer.
  const found = await soleVolume(writes, deps);
  const volume = found && found.fsType !== 'unknown' ? found : null;

  if (c.reason === 'startup-item') {
    const only = writes.length === 1 ? writes[0] : null;
    const verb = only ? (isDelete(only) ? 'Delete' : only.op === 'create' || only.op === 'create-dir' ? 'Create' : 'Edit') : null;
    const allStartup = writes.every(
      (write) => protectedPathReason(write.path, isFolderOp(write), { home: deps.home, denyPaths: [] }) === 'startup-item'
    );
    const several = allStartup ? `Change ${writes.length} start-up files` : `Change ${count(writes)}, including start-up files`;
    return {
      title: only && verb ? `${verb} ${homeLabel(only.path, deps.home)}` : several,
      consequence: { loss: allStartup ? STARTUP_LOSS : STARTUP_MIXED_LOSS, items, more },
      grant: null,
      coveredBy: [],
    };
  }

  if (c.reason === 'network-volume') {
    const deletes = writes.some(isDelete);
    const where = volume ? `on ${volumeName(volume)}` : found ? 'on a network share' : 'on network shares';
    const loss = deletes
      ? "Network shares have no Trash. These files can't be recovered after this."
      : `Network shares have no Trash, and ${APP_NAME} can't keep the originals. These changes can't be undone.`;
    const deleteResource = volume ? `network-delete:${volume.mountPoint}` : null;
    const changeResource = volume ? `network-change:${volume.mountPoint}` : null;
    return {
      title: `${deletes ? 'Delete' : 'Change'} ${count(writes)} ${where}`,
      consequence: { loss, items, more },
      grant:
        volume && deleteResource && changeResource
          ? {
              resource: deletes ? deleteResource : changeResource,
              description: `Don't ask again for ${deletes ? 'deletes' : 'changes'} ${where}`,
            }
          : null,
      coveredBy: deleteResource && changeResource ? (deletes ? [deleteResource] : [changeResource, deleteResource]) : [],
    };
  }

  const resource = c.reason === 'over-copy-cap' && volume ? `too-large:${volume.mountPoint}` : null;
  return {
    title: `Change ${count(writes)} (${formatBytes(total)})`,
    consequence: { loss: KEEP_LOSS[c.reason], items, more },
    grant:
      resource && volume
        ? { resource, description: `Don't ask again for changes too large to keep on ${volumeName(volume)}` }
        : null,
    coveredBy: resource ? [resource] : [],
  };
}
