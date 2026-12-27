import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import Store from 'electron-store';
import {
  shortKey,
  type CircleDayUsage,
  type CircleNotifyGlobal,
  type CircleNotifyPrefs,
  type CircleProviderSettings,
  type CircleReadPosition,
  type CircleSharing,
  type CircleSnapshot,
} from '../shared';
import type { CircleSecrets } from './networkMessages';
import type { ServiceGrantsState, StoredServiceGrantsState } from './sharedServices';
import type { HandedOutKeys, UsedService } from './usedServices';
import type { FolderSecrets } from './sharedFolders';
import { circlesHost } from './circlesHost';
import { THIS_HOST } from './thisHost';

interface StoredInviteCode {
  /** Encrypted. */
  code: string;
  expires: number;
}

/**
 * What main keeps for Circles (ADR 0032 §2, consequences). The identity and device seeds and each
 * Circle's secrets are encrypted with safeStorage, like model keys; the network process gets them
 * only while it runs, and keeps nothing but blocks.
 */
interface CirclesStoreShape {
  /** Encrypted JSON `{ identitySeed, deviceSeed }`, hex. */
  seeds?: string;
  displayName?: string;
  /** Encrypted JSON `CircleSecrets`, by Circle key. */
  circles: Record<string, string>;
  /** By provider identity (ADR 0034 §3). */
  providers?: Record<string, CircleProviderSettings>;
  /** What this user shares (ADR 0034 §1). */
  sharing?: CircleSharing;
  /** What the user called each invite, by invite id. Stays on this device. */
  inviteLabels?: Record<string, string>;
  /** Codes of invites made on this device and still open, by Circle key and invite id. */
  inviteCodes?: Record<string, Record<string, StoredInviteCode>>;
  /** What members used of this user's models today. Never goes to a Circle's log. */
  servedUsage?: CircleDayUsage;
  /** What members used of this user's services today. Never goes to a Circle's log. */
  servedServiceUsage?: CircleDayUsage;
  /** Encrypted JSON `ServiceGrantsState`: members' keys for this user's services (ADR 0048 §4). */
  serviceGrants?: string;
  /** Encrypted JSON `UsedService[]`: services this user uses from their Circles (ADR 0048 §5). */
  usedServices?: string;
  /** Encrypted JSON `HandedOutKeys[]`: keys providers handed this user (ADR 0072 §7). */
  handedOutKeys?: string;
  /** What this user used of each provider's models today. Never goes to a Circle's log. */
  usedUsage?: CircleDayUsage;
  /** The newest message read in each channel, by Circle key and channel. Never goes to a Circle (ADR 0042 §8). */
  readPositions?: Record<string, Record<string, CircleReadPosition>>;
  /** This device's notification level per Circle key. Never goes to a Circle. */
  notifyPrefs?: Record<string, CircleNotifyPrefs>;
  /** Device-wide notification switches for Circle chats. */
  notifyGlobal?: CircleNotifyGlobal;
  /** The `CIRCLES_DATA_VERSION` this device's Circles were last kept at. */
  dataVersion?: number;
  /** Circles this user left that an admin hasn't confirmed yet, by key. Their secrets stay until then. */
  leavingCircles?: string[];
  /** Encrypted JSON `LocalSharedFolder`: shared folders on this Mac, by folder key (ADR 0049 §8). */
  folders?: Record<string, string>;
}

const store = new Store<CirclesStoreShape>({ name: 'circles', defaults: { circles: {} } });

export interface CircleSeeds {
  identitySeed: string;
  deviceSeed: string;
}

const KEYCHAIN_UNAVAILABLE = 'Circles need the system keychain to keep your identity, and it isn’t available.';

/** The user's seeds, made on first use. Throws when the keychain can't keep or open them. */
export async function loadCircleSeeds(): Promise<CircleSeeds> {
  if (!(await circlesHost().isOsEncryptionAvailable())) throw new Error(KEYCHAIN_UNAVAILABLE);
  const stored = store.get('seeds');
  if (stored) {
    const json = await circlesHost().tryDecryptFromBase64(stored, (next) => store.set('seeds', next));
    if (!json) {
      // Never replace an identity that exists but won't open: it is the user's membership everywhere.
      throw new Error(`Your Circles identity is on ${THIS_HOST} but the keychain won’t open it.`);
    }
    return JSON.parse(json) as CircleSeeds;
  }
  const seeds = { identitySeed: randomBytes(32).toString('hex'), deviceSeed: randomBytes(32).toString('hex') };
  store.set('seeds', await circlesHost().encryptToBase64(JSON.stringify(seeds)));
  return seeds;
}

export function getCirclesDisplayName(): string {
  return store.get('displayName') ?? '';
}

export function setCirclesDisplayName(name: string): void {
  store.set('displayName', name.trim());
}

export function getProviderSettings(): Record<string, CircleProviderSettings> {
  return store.get('providers') ?? {};
}

export function setProviderSettings(identity: string, settings: CircleProviderSettings): void {
  const providers = { ...getProviderSettings() };
  if (!settings.private && !settings.trusted) delete providers[identity];
  else providers[identity] = { private: settings.private, trusted: settings.trusted };
  store.set('providers', providers);
}

export function getInviteLabels(): Record<string, string> {
  return store.get('inviteLabels') ?? {};
}

export function setInviteLabels(labels: Record<string, string>): void {
  store.set('inviteLabels', labels);
}

export function getInviteCodeIds(): string[] {
  return Object.values(store.get('inviteCodes') ?? {}).flatMap((codes) => Object.keys(codes));
}

/** Throws when the keychain can't keep it. */
export async function saveInviteCode(circleKey: string, inviteId: string, code: string, expires: number): Promise<void> {
  if (!(await circlesHost().isOsEncryptionAvailable())) throw new Error('The keychain isn’t available.');
  const sealed = await circlesHost().encryptToBase64(code);
  const all = store.get('inviteCodes') ?? {};
  store.set('inviteCodes', { ...all, [circleKey]: { ...all[circleKey], [inviteId]: { code: sealed, expires } } });
}

/** The invite's code, or null when this device has none or it won't decrypt. */
export async function readInviteCode(circleKey: string, inviteId: string): Promise<string | null> {
  const stored = store.get('inviteCodes')?.[circleKey]?.[inviteId];
  if (!stored) return null;
  return circlesHost().tryDecryptFromBase64(stored.code, (next) => {
    const all = store.get('inviteCodes') ?? {};
    const current = all[circleKey]?.[inviteId];
    if (!current) return;
    store.set('inviteCodes', { ...all, [circleKey]: { ...all[circleKey], [inviteId]: { ...current, code: next } } });
  });
}

export function listInviteCodeIds(circleKey: string): string[] {
  return Object.keys(store.get('inviteCodes')?.[circleKey] ?? {});
}

export function forgetInviteCode(circleKey: string, inviteId: string): void {
  const all = store.get('inviteCodes') ?? {};
  if (!all[circleKey]?.[inviteId]) return;
  const codes = { ...all[circleKey] };
  delete codes[inviteId];
  store.set('inviteCodes', { ...all, [circleKey]: codes });
}

/**
 * Drop codes of invites that expired, or that a Circle's view shows as used or revoked. An invite
 * the view doesn't show yet stays. Returns the ids still kept.
 */
export function pruneInviteCodes(circles: CircleSnapshot[], now = Date.now()): string[] {
  const all = store.get('inviteCodes') ?? {};
  let changed = false;
  const next: Record<string, Record<string, StoredInviteCode>> = {};
  for (const [circleKey, codes] of Object.entries(all)) {
    const invites = circles.find((circle) => circle.key === circleKey)?.invites ?? [];
    next[circleKey] = {};
    for (const [inviteId, stored] of Object.entries(codes)) {
      const invite = invites.find((candidate) => candidate.id === inviteId);
      if (stored.expires <= now || invite?.used || invite?.revoked) changed = true;
      else next[circleKey][inviteId] = stored;
    }
  }
  if (changed) store.set('inviteCodes', next);
  return Object.values(next).flatMap((codes) => Object.keys(codes));
}

export function getServedUsage(): CircleDayUsage | undefined {
  return store.get('servedUsage');
}

export function setServedUsage(usage: CircleDayUsage): void {
  store.set('servedUsage', usage);
}

export function getUsedUsage(): CircleDayUsage | undefined {
  return store.get('usedUsage');
}

export function setUsedUsage(usage: CircleDayUsage): void {
  store.set('usedUsage', usage);
}

export function getServedServiceUsage(): CircleDayUsage | undefined {
  return store.get('servedServiceUsage');
}

export function setServedServiceUsage(usage: CircleDayUsage): void {
  store.set('servedServiceUsage', usage);
}

/**
 * Members' grants and keys for this user's services. Throws when they're stored but won't
 * decrypt: an empty answer would let a save drop keys that are still live in Twenty.
 */
export async function loadServiceGrants(): Promise<StoredServiceGrantsState> {
  const stored = store.get('serviceGrants');
  if (!stored) return { grants: [], revoke: [] };
  const json = await circlesHost().tryDecryptFromBase64(stored, (next) => store.set('serviceGrants', next));
  if (!json) throw new Error(`The keys for what you share are on ${THIS_HOST} but the keychain won’t open them.`);
  const state = JSON.parse(json) as Partial<StoredServiceGrantsState>;
  return { grants: state.grants ?? [], revoke: state.revoke ?? [], ...(state.withdrawn ? { withdrawn: state.withdrawn } : {}) };
}

/** Throws when the keychain can't keep them. */
export async function saveServiceGrants(state: ServiceGrantsState): Promise<void> {
  if (!(await circlesHost().isOsEncryptionAvailable())) throw new Error('The keychain isn’t available.');
  store.set('serviceGrants', await circlesHost().encryptToBase64(JSON.stringify(state)));
}

/**
 * Services this user uses from their Circles. Throws when they're stored but won't decrypt, so a
 * save can't drop listeners the stack still has registered.
 */
export async function loadUsedServices(): Promise<UsedService[]> {
  const stored = store.get('usedServices');
  if (!stored) return [];
  const json = await circlesHost().tryDecryptFromBase64(stored, (next) => store.set('usedServices', next));
  if (!json) throw new Error(`The services you use from your Circles are on ${THIS_HOST} but the keychain won’t open them.`);
  const list = JSON.parse(json) as unknown;
  return Array.isArray(list) ? (list as UsedService[]) : [];
}

/** Throws when the keychain can't keep them. */
export async function saveUsedServices(list: UsedService[]): Promise<void> {
  if (!(await circlesHost().isOsEncryptionAvailable())) throw new Error('The keychain isn’t available.');
  store.set('usedServices', await circlesHost().encryptToBase64(JSON.stringify(list)));
}

/** Keys providers handed this user. Throws when they're stored but won't decrypt. */
export async function loadHandedOutKeys(): Promise<HandedOutKeys[]> {
  const stored = store.get('handedOutKeys');
  if (!stored) return [];
  const json = await circlesHost().tryDecryptFromBase64(stored, (next) => store.set('handedOutKeys', next));
  if (!json) throw new Error(`The keys people handed you are on ${THIS_HOST} but the keychain won’t open them.`);
  const list = JSON.parse(json) as unknown;
  return Array.isArray(list) ? (list as HandedOutKeys[]) : [];
}

/** Throws when the keychain can't keep them. */
export async function saveHandedOutKeys(list: HandedOutKeys[]): Promise<void> {
  if (!(await circlesHost().isOsEncryptionAvailable())) throw new Error('The keychain isn’t available.');
  store.set('handedOutKeys', await circlesHost().encryptToBase64(JSON.stringify(list)));
}

const NOT_SHARING: CircleSharing = { models: [], circles: [], paused: false, away: false };

export function getCircleSharing(): CircleSharing {
  return store.get('sharing') ?? NOT_SHARING;
}

export function setCircleSharing(sharing: CircleSharing): void {
  store.set('sharing', sharing);
}

/**
 * Raised when Circles made by earlier builds can't carry on (ADR 0038). Raising it needs a new
 * migration that clears models from the wiped Circles, like `circles-drop-wiped-references`.
 */
const CIRCLES_DATA_VERSION = 1;

/**
 * Remove Circles made before this data version, along with their blocks. Keeps the identity,
 * display name, provider settings and what the user shares, which aren't tied to a Circle. A
 * failed delete throws and leaves the version unset, so the next start tries again.
 */
export function wipeOutdatedCircles(storageDir: string): void {
  if ((store.get('dataVersion') ?? 0) >= CIRCLES_DATA_VERSION) return;
  rmSync(storageDir, { recursive: true, force: true });
  store.set('circles', {});
  store.set('inviteCodes', {});
  store.set('readPositions', {});
  store.set('sharing', { ...getCircleSharing(), circles: [] });
  store.set('dataVersion', CIRCLES_DATA_VERSION);
}

/**
 * The Circles that outlast the wipe: this device's, or none while the wipe is still to run. Read
 * from the keys, so a Circle whose secrets won't open still counts.
 */
export function circlesKeptByWipe(): Set<string> {
  if ((store.get('dataVersion') ?? 0) < CIRCLES_DATA_VERSION) return new Set();
  return new Set(Object.keys(store.get('circles')));
}

export function hasCircles(): boolean {
  return Object.keys(store.get('circles')).length > 0;
}

/** Every Circle's secrets that still decrypt. One that doesn't is logged and left in place. */
export async function listCircleSecrets(): Promise<CircleSecrets[]> {
  const all = store.get('circles');
  const leaving = new Set(store.get('leavingCircles') ?? []);
  const secrets: CircleSecrets[] = [];
  for (const [key, encrypted] of Object.entries(all)) {
    const json = await circlesHost().tryDecryptFromBase64(encrypted, (next) => store.set(`circles.${key}`, next));
    if (json) secrets.push({ ...(JSON.parse(json) as CircleSecrets), ...(leaving.has(key) ? { leaving: true } : {}) });
    else circlesHost().persistDebugLog('circles', 'a Circle’s secrets did not decrypt', { circle: shortKey(key) });
  }
  return secrets;
}

export async function saveCircleSecrets(secrets: CircleSecrets): Promise<void> {
  if (!secrets.key) throw new Error('A Circle’s secrets need its key.');
  const { leaving: _leaving, ...kept } = secrets;
  setLeaving(secrets.key, false);
  store.set(`circles.${secrets.key}`, await circlesHost().encryptToBase64(JSON.stringify(kept)));
}

function setLeaving(key: string, leaving: boolean): void {
  const others = (store.get('leavingCircles') ?? []).filter((other) => other !== key);
  store.set('leavingCircles', leaving ? [...others, key] : others);
}

/**
 * The Circles this device keeps, by key, without decrypting them, and which of those this user
 * is leaving. A Circle whose secrets won't decrypt still counts as kept.
 */
export function storedCircleKeys(): { kept: string[]; leaving: string[] } {
  return { kept: Object.keys(store.get('circles')), leaving: store.get('leavingCircles') ?? [] };
}

/**
 * This user left a Circle and is waiting for an admin to confirm it. The secrets stay, so the
 * leave reaches an admin after a restart; what only this device used goes now.
 */
export function markCircleLeaving(key: string): void {
  if (store.get('circles')[key]) setLeaving(key, true);
  forgetLocalCircleData(key);
}

export function forgetCircle(key: string): void {
  dropKey('circles', key);
  setLeaving(key, false);
  forgetLocalCircleData(key);
}

/**
 * Fields keyed by Circle that only this device uses, cleared when the user leaves a Circle or it
 * is forgotten. Add a new one here.
 */
const PER_CIRCLE_FIELDS = ['inviteCodes', 'readPositions', 'notifyPrefs'] as const;

function forgetLocalCircleData(key: string): void {
  for (const field of PER_CIRCLE_FIELDS) dropKey(field, key);
  shareOnlyWith((circle) => circle !== key);
}

/**
 * Stop sharing with Circles this device no longer keeps, or that the user is leaving. Earlier
 * builds left a Circle listed after the user left it, so rejoining would have shared again. A
 * Circle whose secrets won't decrypt is still kept, so it stays listed.
 */
export function stopSharingWithGoneCircles(): void {
  const { kept, leaving } = storedCircleKeys();
  shareOnlyWith((circle) => kept.includes(circle) && !leaving.includes(circle));
}

/** Narrow the Circles this user shares with. What they share, and its limits, stay as set. */
function shareOnlyWith(keep: (circle: string) => boolean): void {
  const sharing = getCircleSharing();
  const circles = sharing.circles.filter(keep);
  if (circles.length < sharing.circles.length) setCircleSharing({ ...sharing, circles });
}

/** Remove one key from a field that holds a record. The field is written even when it had no such key. */
function dropKey(field: 'circles' | 'folders' | (typeof PER_CIRCLE_FIELDS)[number], key: string): void {
  const { [key]: _dropped, ...kept } = store.get(field) ?? {};
  store.set(field, kept);
}

/** This device's read positions in a Circle, by channel. */
export function getReadPositions(key: string): Record<string, CircleReadPosition> {
  return store.get('readPositions')?.[key] ?? {};
}

export function setReadPosition(key: string, channel: string, position: CircleReadPosition): void {
  const readPositions = store.get('readPositions') ?? {};
  store.set('readPositions', { ...readPositions, [key]: { ...readPositions[key], [channel]: position } });
}

const DEFAULT_NOTIFY_PREFS: CircleNotifyPrefs = { level: 'default', channelMentions: true };
const DEFAULT_NOTIFY_GLOBAL: CircleNotifyGlobal = { enabled: true, showText: true };

export function getNotifyPrefs(key: string): CircleNotifyPrefs {
  return store.get('notifyPrefs')?.[key] ?? { ...DEFAULT_NOTIFY_PREFS };
}

export function setNotifyPrefs(key: string, prefs: CircleNotifyPrefs): void {
  store.set('notifyPrefs', { ...store.get('notifyPrefs'), [key]: prefs });
}

export function getNotifyGlobal(): CircleNotifyGlobal {
  return store.get('notifyGlobal') ?? { ...DEFAULT_NOTIFY_GLOBAL };
}

export function setNotifyGlobal(next: CircleNotifyGlobal): void {
  store.set('notifyGlobal', next);
}

/** A shared folder on this Mac: its keys, which Circle it's in, and where its copy lives. */
export interface LocalSharedFolder {
  circle: string;
  name: string;
  secrets: FolderSecrets;
  /** The folder on this Mac that mirrors it. */
  root: string;
  /** The Circle's name when this Mac added the folder, for after it leaves. */
  circleName?: string;
  /**
   * Whether this person's role lets them write, as last seen, so the app knows before Circles
   * start. Absent until the folder's view first gives the role.
   */
  writable?: boolean;
  /**
   * When this Mac left the folder's Circle (ADR 0049 §12). The folder no longer syncs; the record
   * stays so its project can say so.
   */
  ended?: number;
}

/** The shared folders on this Mac. One that won't decrypt is left out, not deleted. */
export async function loadSharedFolders(): Promise<LocalSharedFolder[]> {
  const stored = store.get('folders') ?? {};
  const out: LocalSharedFolder[] = [];
  for (const [key, encrypted] of Object.entries(stored)) {
    const json = await circlesHost().tryDecryptFromBase64(encrypted, (next) => store.set(`folders.${key}`, next));
    if (json) out.push(JSON.parse(json) as LocalSharedFolder);
  }
  return out;
}

export async function saveSharedFolder(folder: LocalSharedFolder): Promise<void> {
  store.set(`folders.${folder.secrets.key}`, await circlesHost().encryptToBase64(JSON.stringify(folder)));
}

export function forgetSharedFolder(key: string): void {
  dropKey('folders', key);
}
