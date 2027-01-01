/**
 * Keeps the bundled engine's operating system on the bundled Podman's version
 * (docs/updates-plan.md decision 10). `PodmanMachineService.ensureRunning` calls it once the
 * machine answers, before anything runs in it.
 *
 * `podman machine os upgrade` changes the machine in place and keeps its volumes. A clone of the
 * disk is held for the length of the upgrade, so a new system that doesn't start can be undone.
 *
 * The clone may only ever be put back while nothing has run in the engine since it was made. So
 * every path that lets the stack start drops it first, and only a recorded one (`guard`) is used.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';
import { compareMajorMinor } from '../../../shared/utils/versions';
import type { EngineNotice } from '../../../shared/types/engineNotice';
import type { RuntimeProvisionStage } from '../../../shared/types/capability';
import { errorText } from '../../../shared/utils/errorText';
import { writeFileAtomic } from '../../fsAtomic';
import { persistDebugLog } from '../../persistDebugLog';
import { volumeOf } from '../hostBridge/volumes';
import { createQuitSuspension, QUITTING_TEXT } from '../runs/runHostKit';
import type { UnlistedRunHost } from '../runs/runHosts';
import { getContainerRuntimeStateDir } from './bundledPaths';
import { setEngineNotice } from './engineNotice';
import { ContainerRuntimeUnavailableError } from './types';

/**
 * Free space on the Mac before an upgrade starts. The image is about 900 MB compressed; the rest
 * is a margin for unpacking it and for what the clone keeps, not a measurement.
 */
export const UPGRADE_FREE_BYTES = 8 * 1024 ** 3;
const UPGRADE_TIMEOUT_MS = 30 * 60_000;
const REGISTRY_URL = 'https://quay.io/v2/';
const UPGRADE_TEXT = 'Updating the container engine…';

/** What the upgrade needs of the machine. */
export interface UpgradableEngine {
  /** The bundled Podman's version and the machine's. */
  versions(): Promise<{ client: string; server: string }>;
  volumes(): Promise<string[]>;
  /** Whether any container is running in it. */
  busy(): Promise<boolean>;
  /** The machine's disk image on the Mac. */
  diskPath(): Promise<string>;
  /** `podman machine os upgrade`. The new system takes effect at the next start. */
  upgradeOs(signal: AbortSignal): Promise<void>;
  /** Resolves once the machine is off; rejects when it isn't. */
  stop(): Promise<void>;
  /** Starts the machine and waits until it answers. */
  start(): Promise<void>;
}

export type UpgradeReport = (message: string, stage?: RuntimeProvisionStage) => void;

export interface EngineFollower {
  /** Upgrades an engine older than the bundled Podman. Leaves it running unless it rejects. */
  follow(engine: UpgradableEngine, report: UpgradeReport): Promise<void>;
  /** After a failed start: puts the disk from before an unfinished upgrade back and starts it. False when there is none. */
  recoverFailedStart(engine: UpgradableEngine, report: UpgradeReport): Promise<boolean>;
}

interface Guard {
  disk: string;
  clone: string;
  /** Volumes the engine had before the upgrade. */
  volumes: string[];
}

export interface UpgradeState {
  guard?: Guard;
  /** An upgrade that was undone or changed nothing isn't tried again by this app version. */
  blockedFor?: string;
}

export interface EngineOsUpgradeDeps {
  load(): Promise<UpgradeState>;
  save(state: UpgradeState): Promise<void>;
  /** An instant copy-on-write copy. Rejects where the volume can't make one. */
  clone(from: string, to: string): Promise<void>;
  /** Removes a file; one that isn't there is fine. */
  remove(file: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  exists(file: string): Promise<boolean>;
  freeBytes(file: string): Promise<number>;
  registryReachable(): Promise<boolean>;
  appVersion(): string;
  notice(notice: EngineNotice): void;
  log(message: string, data: Record<string, unknown>): void;
}

export interface EngineOsUpgrade extends EngineFollower, UnlistedRunHost {
  /** Ends a download under way; the stack then starts on the engine as it was. */
  skip(): void;
}

/** Where the disk an undo replaced is kept. */
const replacedDisk = (disk: string): string => `${disk}.replaced`;

export function createEngineOsUpgrade(deps: EngineOsUpgradeDeps): EngineOsUpgrade {
  const { log } = deps;
  const quit = new AbortController();
  const { suspended, suspendForQuit } = createQuitSuspension(log, () => quit.abort());
  let skipping: AbortController | null = null;
  /** One try per launch: resizing the engine later in the session comes through here again. */
  let tried = false;

  /** Quit stops the machine itself. What is left to do is read again on the next launch. */
  function stopIfQuitting(): void {
    if (suspended()) throw new ContainerRuntimeUnavailableError(QUITTING_TEXT);
  }

  async function dropGuard(guard: Guard, blockedFor?: string): Promise<void> {
    let removed = true;
    await deps.remove(guard.clone).catch((error: unknown) => {
      removed = false;
      log('engine disk copy not removed', { error: errorText(error) });
    });
    try {
      await deps.save(blockedFor ? { blockedFor } : {});
    } catch (error) {
      log('engine upgrade state not saved', { error: errorText(error) });
      // Either is enough to stop the copy being used later; with neither, nothing may run in the engine.
      if (!removed) throw error;
    }
  }

  /**
   * Puts the copy back. The disk it replaces is moved aside, never overwritten, and stays until the
   * next upgrade. `block` stops this app version from trying again.
   */
  async function undo(
    engine: UpgradableEngine,
    guard: Guard,
    reason: string,
    report: UpgradeReport,
    block = true
  ): Promise<void> {
    stopIfQuitting();
    log('engine upgrade undone', { reason, replacedDisk: replacedDisk(guard.disk) });
    report('Putting the container engine back as it was…', 'upgrade');
    await engine.stop();
    // Missing when an earlier undo was cut off between these two moves.
    if (await deps.exists(guard.disk)) await deps.rename(guard.disk, replacedDisk(guard.disk));
    await deps.rename(guard.clone, guard.disk);
    await deps.save(block ? { blockedFor: deps.appVersion() } : {}).catch((error: unknown) =>
      log('engine upgrade state not saved', { error: errorText(error) })
    );
    await engine.start();
    deps.notice({ kind: block ? 'engine-undone' : 'engine-failed' });
  }

  /** What is wrong with the engine's volumes after an upgrade, or null when they are all there. */
  async function volumeProblem(engine: UpgradableEngine, before: string[]): Promise<string | null> {
    try {
      const now = new Set(await engine.volumes());
      const missing = before.filter((name) => !now.has(name)).length;
      return missing > 0 ? `${missing} volumes missing` : null;
    } catch (error) {
      return `volumes unreadable: ${errorText(error)}`;
    }
  }

  /** Whether the engine is older than Podman; null when either version can't be read. */
  async function isBehind(engine: UpgradableEngine): Promise<boolean | null> {
    try {
      const { client, server } = await engine.versions();
      log('engine versions', { client, server });
      return compareMajorMinor(server, client) < 0;
    } catch (error) {
      log('engine versions unreadable', { error: errorText(error) });
      return null;
    }
  }

  /**
   * Restarts the engine while the copy exists, so a system set for the next boot is switched to
   * here and not at some later stop, then checks it. Undoes the upgrade when it doesn't hold up.
   */
  async function restartAndCheck(
    engine: UpgradableEngine,
    guard: Guard,
    report: UpgradeReport
  ): Promise<'current' | 'behind' | 'undone'> {
    report('Restarting the container engine…', 'upgrade');
    try {
      await engine.stop();
      stopIfQuitting();
      await engine.start();
      const behind = await isBehind(engine);
      if (behind === null) throw new Error('the engine does not answer');
      const problem = await volumeProblem(engine, guard.volumes);
      if (problem) throw new Error(problem);
      return behind ? 'behind' : 'current';
    } catch (error) {
      await undo(engine, guard, errorText(error), report);
      return 'undone';
    }
  }

  /** Settles an upgrade an earlier launch didn't finish. True when it was undone. */
  async function settle(engine: UpgradableEngine, guard: Guard, behind: boolean | null, report: UpgradeReport): Promise<boolean> {
    // Running containers mean the stack has used this disk since, so the copy is out of date.
    const used = await engine.busy().catch((): boolean => false);
    if (!used && (await deps.exists(guard.clone))) {
      if (behind !== false) {
        // The old system can be running with the new one set for the next boot.
        if ((await restartAndCheck(engine, guard, report)) === 'undone') return true;
      } else {
        const problem = await volumeProblem(engine, guard.volumes);
        if (problem) {
          await undo(engine, guard, problem, report);
          return true;
        }
      }
    }
    await dropGuard(guard);
    return false;
  }

  /** The checks that need no restart. Null, with its notice set, when the upgrade can't start now. */
  async function prepare(engine: UpgradableEngine): Promise<Guard | null> {
    const disk = await engine.diskPath();
    if ((await deps.freeBytes(disk)) < UPGRADE_FREE_BYTES) {
      deps.notice({ kind: 'engine-low-disk', neededBytes: UPGRADE_FREE_BYTES });
      return null;
    }
    if (!(await deps.registryReachable())) {
      deps.notice({ kind: 'engine-offline' });
      return null;
    }
    return { disk, clone: `${disk}.before-upgrade`, volumes: await engine.volumes() };
  }

  async function upgrade(engine: UpgradableEngine, report: UpgradeReport): Promise<void> {
    let guard: Guard | null;
    try {
      guard = await prepare(engine);
    } catch (error) {
      log('engine upgrade not started', { error: errorText(error) });
      deps.notice({ kind: 'engine-failed' });
      return;
    }
    if (!guard) return;
    stopIfQuitting();
    // From here on, because the start-up screen counts its minute from this report.
    const skip = new AbortController();
    skipping = skip;
    try {
      report(UPGRADE_TEXT, 'upgrade');
      await runUpgrade(engine, guard, skip.signal, report);
    } finally {
      skipping = null;
    }
  }

  async function runUpgrade(
    engine: UpgradableEngine,
    guard: Guard,
    skip: AbortSignal,
    report: UpgradeReport
  ): Promise<void> {
    try {
      await engine.stop();
    } catch (error) {
      stopIfQuitting();
      log('engine did not stop for its upgrade', { error: errorText(error) });
      // Nothing was changed. Carry on if it still answers.
      await engine.versions();
      deps.notice({ kind: 'engine-failed' });
      return;
    }
    stopIfQuitting();
    try {
      await deps.remove(guard.clone);
      await deps.remove(replacedDisk(guard.disk));
      // Recorded first, so a crash can't leave a copy nothing knows about.
      await deps.save({ guard });
      await deps.clone(guard.disk, guard.clone);
    } catch (error) {
      log('engine disk not copied; not upgrading', { error: errorText(error) });
      await dropGuard(guard);
      await engine.start();
      deps.notice({ kind: 'engine-failed' });
      return;
    }
    stopIfQuitting();
    try {
      await engine.start();
    } catch (error) {
      // Still the old system, so this says nothing about the new one.
      await undo(engine, guard, errorText(error), report, false);
      return;
    }
    stopIfQuitting();
    if (skip.aborted) {
      await dropGuard(guard);
      deps.notice({ kind: 'engine-skipped' });
      return;
    }

    let commandWorked = false;
    try {
      await engine.upgradeOs(AbortSignal.any([skip, quit.signal, AbortSignal.timeout(UPGRADE_TIMEOUT_MS)]));
      commandWorked = true;
    } catch (error) {
      log('engine upgrade command failed', { skipped: skip.aborted, error: errorText(error) });
    }
    stopIfQuitting();

    // Also after a failure: the command can end with the new system already set for the next boot.
    const outcome = await restartAndCheck(engine, guard, report);
    log('engine upgrade finished', { outcome, commandWorked });
    if (outcome === 'undone') return;
    const behind = outcome === 'behind';
    await dropGuard(guard, behind && commandWorked ? deps.appVersion() : undefined);
    if (behind) deps.notice({ kind: skip.aborted ? 'engine-skipped' : 'engine-failed' });
  }

  return {
    async follow(engine, report) {
      // Quit can resolve the engine again to stop its containers. An unfinished upgrade and its copy
      // wait for the next launch.
      if (suspended()) return;
      const state = await deps.load();
      let behind = await isBehind(engine);
      if (state.guard) {
        if (await settle(engine, state.guard, behind, report)) return;
        behind = await isBehind(engine);
      }
      if (!behind || tried || state.blockedFor === deps.appVersion()) return;
      try {
        if (await engine.busy()) {
          log('engine upgrade put off; containers are running', {});
          return;
        }
      } catch (error) {
        log('engine upgrade put off; containers unreadable', { error: errorText(error) });
        return;
      }
      tried = true;
      await upgrade(engine, report);
    },

    async recoverFailedStart(engine, report) {
      const { guard } = await deps.load();
      if (!guard || !(await deps.exists(guard.clone))) return false;
      await undo(engine, guard, 'the engine did not start after an unfinished upgrade', report);
      return true;
    },

    skip: () => skipping?.abort(),
    suspendForQuit,
    progress: () => null,
  };
}

const run = promisify(execFile);
const stateFile = () => path.join(getContainerRuntimeStateDir(), 'engine-upgrade.json');

const defaultDeps: EngineOsUpgradeDeps = {
  async load() {
    let text: string;
    try {
      text = await fs.readFile(stateFile(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      // Not taken as empty: the stack would run with a recorded copy left behind, which a later
      // launch could put back over newer data.
      throw error;
    }
    try {
      return JSON.parse(text) as UpgradeState;
    } catch (error) {
      persistDebugLog('runtime', 'engine upgrade state unreadable', { error: errorText(error) });
      return {};
    }
  },
  save: async (state) => {
    await fs.mkdir(path.dirname(stateFile()), { recursive: true });
    await writeFileAtomic(stateFile(), JSON.stringify(state));
  },
  async clone(from, to) {
    // Off APFS, `cp -c` would copy the whole 100 GB disk.
    const { fsType } = await volumeOf(from);
    if (fsType !== 'apfs') throw new Error(`${fsType} can't clone files`);
    // Renamed once whole, so a cut-off copy never has the name an undo looks for.
    const partial = `${to}.partial`;
    await fs.rm(partial, { force: true });
    await run('/bin/cp', ['-c', from, partial], { timeout: 60_000 });
    // eslint-disable-next-line no-restricted-syntax -- A clone of the disk, not a file written from data.
    await fs.rename(partial, to);
  },
  remove: (file) => fs.rm(file, { force: true }),
  rename: (from, to) => fs.rename(from, to),
  exists: (file) => fs.access(file).then(() => true, () => false),
  async freeBytes(file) {
    const stats = await fs.statfs(path.dirname(file));
    return Number(stats.bavail) * Number(stats.bsize);
  },
  // Any answer will do: the registry replies 401 to a request with no token.
  registryReachable: () =>
    fetch(REGISTRY_URL, { signal: AbortSignal.timeout(10_000) }).then(() => true, () => false),
  appVersion: () => app.getVersion(),
  notice: setEngineNotice,
  log: (message, data) => persistDebugLog('runtime', message, data),
};

let shared: EngineOsUpgrade | null = null;

/** The app's engine upgrade, for the one bundled engine. */
export function getEngineOsUpgrade(): EngineOsUpgrade {
  shared ??= createEngineOsUpgrade(defaultDeps);
  return shared;
}
