import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { persistDebugLog } from '../../persistDebugLog';
import { broadcast } from '../windows';
import { HostCallAttribution } from './hostCallAttribution';
import { HostChanges } from './hostChanges';
import type { HostAccessLevel } from '../../../shared/types/hostBridge';
import { currentEffectiveHostLevel, localStackPaths } from './hostAccess';
import { floorDenyPaths, standardDenyPaths } from './hostRunPaths';
import { protectedPathReason } from './hostRunPredict';
import { RestoreArea } from './restoreArea';

/**
 * The restore area, the change ledger and the call attribution, built on first use under
 * `userData/host-bridge/`. Nothing touches disk until a change is recorded or read.
 */

const EXPIRE_EVERY_MS = 60 * 60 * 1000;

let restoreArea: RestoreArea | null = null;
let changes: HostChanges | null = null;
let attribution: HostCallAttribution | null = null;

function bridgeDir(): string {
  return path.join(app.getPath('userData'), 'host-bridge');
}

/**
 * What `host_run` can't read or write at a level, unresolved: the floor always, and the Standard
 * list unless Full access is in effect (phase 4).
 */
export function hostRunDenyPathsFor(state: {
  effective: HostAccessLevel;
  home: string;
  userData: string;
  stack: { root: string; dataRoot: string } | null;
  platform: NodeJS.Platform;
}): string[] {
  return [
    ...(state.effective === 'full' ? [] : standardDenyPaths(state.home, state.platform)),
    ...floorDenyPaths({
      userData: state.userData,
      stackRoot: state.stack?.root,
      stackData: state.stack?.dataRoot,
      home: state.home,
      platform: state.platform,
    }),
  ];
}

/** The deny list for `effective`, each entry resolved to its real path where it exists, because Seatbelt matches real paths. */
export function hostRunDenyPathsAt(effective: HostAccessLevel): string[] {
  const paths = hostRunDenyPathsFor({
    effective,
    home: os.homedir(),
    userData: app.getPath('userData'),
    stack: localStackPaths(),
    platform: process.platform,
  });
  return [
    ...new Set(
      paths.map((entry) => {
        try {
          return fs.realpathSync.native(entry);
        } catch {
          return entry;
        }
      })
    ),
  ];
}

/**
 * What `host_run` can't read or write, and Undo won't write to, at the level in effect now. The
 * level is checked on every call, so a revoked Full Disk Access grant counts from the next call.
 */
export function hostRunDenyPaths(): string[] {
  return hostRunDenyPathsAt(currentEffectiveHostLevel());
}

export function getHostRestoreArea(): RestoreArea {
  restoreArea ??= new RestoreArea(path.join(bridgeDir(), 'restore'));
  return restoreArea;
}

export function getHostChanges(): HostChanges {
  changes ??= new HostChanges({
    file: path.join(bridgeDir(), 'changes.json'),
    restore: getHostRestoreArea(),
    log: (message, data) => persistDebugLog('host-changes', message, data),
    onChange: () => broadcast('host-bridge:changes-changed'),
    // A change kept at Full is checked against the floor only, so Undo still works after the level
    // drops to Standard; anything else against the level in effect now.
    protectedPath: (p, tree, keptAt) =>
      protectedPathReason(p, tree, {
        home: os.homedir(),
        denyPaths: keptAt === 'full' ? hostRunDenyPathsAt('full') : hostRunDenyPaths(),
      }) !== null,
    levelNow: currentEffectiveHostLevel,
  });
  return changes;
}

export function getHostCallAttribution(): HostCallAttribution {
  attribution ??= new HostCallAttribution(os.homedir());
  return attribution;
}

/** Drops entries past 7 days now and every hour; returns the stop function. */
export function startHostChangeExpiry(): () => void {
  const run = (): void => void getHostChanges().expire(Date.now()).catch((): void => undefined);
  // Only here, before any call can be keeping originals: it removes folders that have no manifest yet.
  void getHostChanges()
    .recoverPending()
    .catch((): void => undefined)
    .then(() => getHostRestoreArea().sweepOrphans())
    .then(async () => {
      // Settled folders only: one whose keep just finished may not have its ledger entry yet.
      await getHostChanges().dropUnreferenced(await getHostRestoreArea().settledEntries());
    })
    .catch((): void => undefined)
    .then(run);
  const timer = setInterval(run, EXPIRE_EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
