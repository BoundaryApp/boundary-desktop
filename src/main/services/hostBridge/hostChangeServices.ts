import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { persistDebugLog } from '../../persistDebugLog';
import { broadcast } from '../windows';
import { HostCallAttribution } from './hostCallAttribution';
import { HostChanges } from './hostChanges';
import { localStackPaths } from './hostAccess';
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
 * What `host_run` can't read or write, and Undo won't write to: the Standard list and the floor,
 * each resolved to its real path where it exists, because Seatbelt matches real paths.
 */
export function hostRunDenyPaths(): string[] {
  const stack = localStackPaths();
  const paths = [
    ...standardDenyPaths(os.homedir()),
    ...floorDenyPaths({ userData: app.getPath('userData'), stackRoot: stack?.root, stackData: stack?.dataRoot, home: os.homedir() }),
  ];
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
    protectedPath: (p, tree) => protectedPathReason(p, tree, { home: os.homedir(), denyPaths: hostRunDenyPaths() }) !== null,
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
