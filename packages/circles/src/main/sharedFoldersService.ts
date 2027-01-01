/**
 * Shared folders wired to the running app (ADR 0049): the manager in sharedFolderManager.ts with
 * the real Circles network, store, coding-folder rules and Trash. Main calls these; the renderer
 * reaches them through IPC.
 */

import { cp } from 'node:fs/promises';
import { shell } from 'electron';
import type { CirclesResult,
  FolderScan,
  ShareFolderInput,
  SharedFolderChange,
  SharedFolderConflict,
  SharedFolderFile,
  SharedFolderListing,
  SharedFolderOnMac,
  SharedFolderProblem } from '../shared';
import {
  deleteCircleRecord,
  folderRequest,
  getCircleRecords,
  circlesResult,
  getCirclesState,
  onCircleRecord,
  onCircleRemoved,
  onCirclesReady,
  onCirclesSnapshot,
  onSharedFolderChange,
  setCircleRecord,
  unwrapCirclesResult,
} from './circlesService';
import { forgetSharedFolder, loadSharedFolders, saveSharedFolder, storedCircleKeys } from './circlesStore';
import { scanFolder } from './folderScan';
import { circlesHost, circlesSharing } from './circlesHost';
import type { FolderRole } from './folderOps';
import { FOLDER_JOINS_APP, FOLDER_OFFERS_APP, SharedFolderManager } from './sharedFolderManager';
import { THIS_HOST } from './thisHost';

const manager = new SharedFolderManager({
  request: folderRequest,
  circles: () => getCirclesState().snapshot.circles,
  keptCircles: () => storedCircleKeys().kept,
  identity: () => getCirclesState().snapshot.identity,
  setRecord: async (circle, app, record, value, keep) => {
    await unwrapCirclesResult(setCircleRecord(circle, app, 'member', record, value, { keep }));
  },
  deleteRecord: async (circle, app, record) => {
    await unwrapCirclesResult(deleteCircleRecord(circle, app, 'member', record));
  },
  listRecords: async (circle, app) => (await unwrapCirclesResult(getCircleRecords(circle, app))).records,
  load: loadSharedFolders,
  save: saveSharedFolder,
  forget: forgetSharedFolder,
  // The app's folder rules, worded by the app.
  refuse: (hostPath) => circlesSharing().folders.refuseMessage(hostPath),
  isGitRepo: (hostPath) => circlesSharing().folders.facts(hostPath).isGit,
  isDirectory: (hostPath) => circlesSharing().folders.facts(hostPath).isDirectory,
  copy: (from, to) => cp(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true }),
  moveToTrash: (hostPath) => shell.trashItem(hostPath),
  scan: (hostPath) => scanFolder(hostPath),
  log: (message, data) => circlesHost().persistDebugLog('circles', message, data),
});

let listening = false;

/** Start shared folders: reopen this Mac's folders whenever Circles start, and act as a manager. */
export function listenForSharedFolders(): void {
  if (listening) return;
  listening = true;
  onCircleRecord(FOLDER_JOINS_APP, (change) => manager.onJoinRecord(change));
  // A new or withdrawn offer changes a Circle's Folders list.
  onCircleRecord(FOLDER_OFFERS_APP, (change) => circlesHost().broadcast('circles:folder-changed', { key: change.key }));
  onSharedFolderChange((key) => {
    circlesHost().broadcast('circles:folder-changed', { key });
    void manager.reconcile(key);
  });
  onCircleRemoved((circle) => {
    void manager.onCircleRemoved(circle).then(() => circlesHost().broadcast('circles:folder-changed', { key: '' }));
  });
  onCirclesSnapshot(() => {
    for (const key of manager.localKeys()) void manager.reconcile(key);
  });
  onCirclesReady(() => {
    void manager.start().then(() => {
      for (const key of manager.localKeys()) void manager.reconcile(key);
    });
  });
}

export function listSharedFolders(circle: string): Promise<CirclesResult<{ folders: SharedFolderListing[] }>> {
  return circlesResult(async () => ({ folders: await manager.list(circle) }));
}

export function checkFolderToShare(hostPath: string): { problem: SharedFolderProblem | null } {
  return { problem: manager.checkFolder(hostPath) };
}

/** This Mac's shared folders, from Circles it left too, for the project screen. */
export function sharedFoldersOnMac(): Promise<CirclesResult<{ folders: SharedFolderOnMac[] }>> {
  return circlesResult(async () => ({ folders: await manager.onMac() }));
}

/**
 * Where this Mac keeps read-only copies: folders this person is a reader of, or whose role isn't
 * known yet. Reads the store, so it answers before Circles start. A folder from a Circle this Mac
 * left no longer syncs and is an ordinary folder.
 */
export async function readOnlySharedFolderRoots(): Promise<string[]> {
  return (await loadSharedFolders())
    .filter((folder) => !folder.ended && !folder.writable)
    .map((folder) => folder.root);
}

export function sharedFolderHistory(key: string, path?: string): Promise<CirclesResult<{ history: SharedFolderChange[] }>> {
  return circlesResult(async () => ({ history: await manager.history(key, path) }));
}

export function restoreSharedFolderVersion(key: string, path: string, seq: number): Promise<CirclesResult> {
  return circlesResult(async () => {
    await manager.restore(key, path, seq);
    return {};
  });
}

export function compareSharedFolderConflict(key: string, copy: string): Promise<CirclesResult<{ conflict: SharedFolderConflict }>> {
  return circlesResult(async () => ({ conflict: await manager.compare(key, copy) }));
}

export function resolveSharedFolderConflict(key: string, copy: string, keep: 'original' | 'copy' | 'both'): Promise<CirclesResult> {
  return circlesResult(async () => {
    await manager.resolve(key, copy, keep);
    return {};
  });
}

export function scanFolderToShare(hostPath: string): Promise<FolderScan> {
  return scanFolder(hostPath);
}

export function sharedFolderFiles(key: string): Promise<CirclesResult<{ files: SharedFolderFile[] }>> {
  return circlesResult(async () => ({ files: await manager.files(key) }));
}

/** Opens this Mac's copy in Finder; only a folder this Mac added, so the renderer can't name a path. */
export function revealSharedFolder(key: string): Promise<CirclesResult> {
  return circlesResult(async () => {
    const root = manager.rootOf(key);
    if (!root) throw new Error(`That folder isn’t on ${THIS_HOST}.`);
    const failed = await shell.openPath(root);
    if (failed) throw new Error(failed);
    return {};
  });
}

/** Where `folderName` from `circleName` lives by default; with no folder name, the Circle's folder. */
export function defaultSharedFolderRoot(circleName: string, folderName?: string): string {
  return folderName === undefined ? manager.circleRoot(circleName) : manager.defaultRoot(circleName, folderName);
}

export function shareFolder({ key, ...input }: ShareFolderInput): Promise<CirclesResult<{ key: string; root: string }>> {
  return circlesResult(() => manager.share(key, input));
}

export function addSharedFolder(circle: string, key: string, root: string): Promise<CirclesResult> {
  return circlesResult(async () => {
    await manager.add(circle, key, root);
    return {};
  });
}

export function removeSharedFolder(key: string, opts: { trash: boolean }): Promise<CirclesResult> {
  return circlesResult(async () => {
    await manager.remove(key, opts);
    return {};
  });
}

/** Pause this Mac's sync of a shared folder; its changes still replicate but aren't written or downloaded. */
export function pauseSharedFolder(key: string): Promise<CirclesResult> {
  return circlesResult(async () => {
    await manager.pause(key);
    return {};
  });
}

/** Resume this Mac's sync of a paused shared folder. */
export function resumeSharedFolder(key: string): Promise<CirclesResult> {
  return circlesResult(async () => {
    await manager.resume(key);
    return {};
  });
}

export function setSharedFolderRole(key: string, identity: string, role: FolderRole, name?: string): Promise<CirclesResult> {
  return circlesResult(async () => {
    await manager.setRole(key, identity, role, name);
    return {};
  });
}
