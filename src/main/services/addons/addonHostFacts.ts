import os from 'node:os';
import type { AddonHostFacts } from '../../../shared/addonFit';
import type { AddonCatalogEntry, AddonId } from '../../../shared/types/addons';
import { persistDebugLog } from '../../persistDebugLog';
import { portInUse } from '../../portInUse';
import { getContainerRuntime } from '../containerRuntime/resolveContainerRuntime';
import { getDockerClient } from '../containerRuntime/dockerClient';
import {
  readPodmanMachineReservedBytes,
  sampleStackContainersMemoryBytes,
} from '../resources/HostResourceAttribution';
import { userDataVolumeStats } from '../userDataVolume';
import { hasStackCapability } from '../stackHost/capabilities';
import { getStackFiles } from '../stackHost/activeStack';
import { readAddonPort } from './addonPort';
import { errorText } from '../../../shared/utils/errorText';

const MIB = 1024 * 1024;

export interface AddonHostFactsDeps {
  /** Memory the container engine can use, or null when the engine is down. */
  engineBytes(): Promise<number | null>;
  /** Memory in use by the running containers of the assistant stack, less `excludeServices`. */
  stackContainersUsageBytes(excludeServices: readonly string[]): Promise<number>;
  hostBytes(): number;
  diskFreeBytes(): Promise<number>;
  portInUse(port: number): Promise<boolean>;
  /** The port the add-on publishes on, read from the stack's `.env` (`readAddonPort`). */
  addonPort(port: NonNullable<AddonCatalogEntry['port']>): Promise<number>;
  /** Read after `engineBytes()` settles. */
  runtimeKind(): 'podman' | 'docker';
  /** Memory reserved by what is turned on, by id (ADR 0055 §1). Optional for fakes. */
  reservations?(): Promise<Record<string, number>>;
}

/** With `installed`, reservations count those add-ons instead of reading the store and stack again. */
function createDefaultDeps(installed?: readonly AddonId[]): AddonHostFactsDeps {
  // Not resizable until the runtime resolves, so an unresolved engine never offers a resize.
  let kind: 'podman' | 'docker' = 'docker';
  return {
    engineBytes: async () => {
      try {
        const runtime = await getContainerRuntime();
        kind = runtime.kind;
        if (runtime.kind === 'podman') return await readPodmanMachineReservedBytes();
        const info = await (await getDockerClient())?.info();
        return typeof info?.MemTotal === 'number' && info.MemTotal > 0 ? info.MemTotal : null;
      } catch {
        return null;
      }
    },
    stackContainersUsageBytes: sampleStackContainersMemoryBytes,
    hostBytes: () => os.totalmem(),
    diskFreeBytes: async () => {
      const stats = await userDataVolumeStats();
      return Number(stats.bavail) * Number(stats.bsize);
    },
    portInUse,
    addonPort: (port) => readAddonPort(getStackFiles(), port),
    runtimeKind: () => kind,
    reservations: async () =>
      (await import('./engineReservations')).engineReservationsMiB(installed ? { addons: async () => [...installed] } : {}),
  };
}

async function orZero<T extends number>(what: string, read: () => Promise<T>): Promise<number> {
  try {
    return await read();
  } catch (error) {
    persistDebugLog('addons', `${what} failed`, {
      error: errorText(error),
    });
    return 0;
  }
}

/**
 * Collects the engine, disk and port facts `assessAddonFit` compares with an add-on's footprint.
 * With `leftover`, the add-on's own containers already run: their memory isn't counted as used
 * and the port counts as free, since installing again reuses them. `installed`, the add-ons
 * installed here as the caller read them, applies only to the default deps.
 */
export async function readAddonHostFacts(
  entry: AddonCatalogEntry,
  givenDeps?: AddonHostFactsDeps,
  options: { leftover?: boolean; installed?: readonly AddonId[] } = {},
): Promise<AddonHostFacts> {
  const deps = givenDeps ?? createDefaultDeps(options.installed);
  const leftover = options.leftover === true;
  // The engine, its disk and ports are on a host Boundary doesn't control: nothing to measure here.
  if (!hasStackCapability('engineControl')) {
    return { engineMiB: 0, usedMiB: 0, hostMiB: 0, diskFreeBytes: 0, portInUse: false, engineResizable: false, measured: false };
  }
  const port = entry.port ? await publishedPort(entry.port, deps) : undefined;
  const [engine, used, diskFreeBytes, portInUse] = await Promise.all([
    deps.engineBytes(),
    orZero('stack container usage', () => deps.stackContainersUsageBytes(leftover ? entry.services : [])),
    orZero('disk free', () => deps.diskFreeBytes()),
    port !== undefined && !leftover
      ? deps.portInUse(port).catch((error: unknown) => {
          persistDebugLog('addons', 'port probe failed', {
            error: errorText(error),
          });
          return false;
        })
      : Promise.resolve(false),
  ]);
  return {
    engineMiB: engine === null ? 0 : Math.floor(engine / MIB),
    usedMiB: Math.floor(used / MIB),
    hostMiB: Math.floor(deps.hostBytes() / MIB),
    diskFreeBytes,
    portInUse,
    ...(port !== undefined ? { port } : {}),
    engineResizable: deps.runtimeKind() === 'podman',
    reservedMiB: await reservedOtherThan(entry.id, deps),
  };
}

/** The port from the stack's `.env`, or the catalog default when that can't be read. */
async function publishedPort(port: NonNullable<AddonCatalogEntry['port']>, deps: AddonHostFactsDeps): Promise<number> {
  try {
    return await deps.addonPort(port);
  } catch (error) {
    persistDebugLog('addons', 'add-on port read failed', {
      error: errorText(error),
    });
    return port.default;
  }
}

/** What is reserved by everything turned on except `id`, which the fit check adds itself. */
async function reservedOtherThan(id: string, deps: AddonHostFactsDeps): Promise<number> {
  if (!deps.reservations) return 0;
  try {
    const reserved = await deps.reservations();
    return Object.entries(reserved).reduce((sum, [key, mib]) => (key === id ? sum : sum + mib), 0);
  } catch (error) {
    persistDebugLog('addons', 'engine reservations failed', {
      error: errorText(error),
    });
    return 0;
  }
}
