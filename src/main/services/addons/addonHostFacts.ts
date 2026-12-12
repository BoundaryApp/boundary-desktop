import os from 'node:os';
import type { AddonHostFacts } from '../../../shared/addonFit';
import type { AddonCatalogEntry } from '../../../shared/types/addons';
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
  /** Read after `engineBytes()` settles. */
  runtimeKind(): 'podman' | 'docker';
  /** Memory reserved by what is turned on, by id (ADR 0055 §1). Optional for fakes. */
  reservations?(): Promise<Record<string, number>>;
}

function createDefaultDeps(): AddonHostFactsDeps {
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
    runtimeKind: () => kind,
    reservations: async () => (await import('./engineReservations')).engineReservationsMiB(),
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
 * and the port counts as free, since installing again reuses them.
 */
export async function readAddonHostFacts(
  entry: AddonCatalogEntry,
  deps: AddonHostFactsDeps = createDefaultDeps(),
  options: { leftover?: boolean } = {},
): Promise<AddonHostFacts> {
  const leftover = options.leftover === true;
  // The engine, its disk and ports are on a host Boundary doesn't control: nothing to measure here.
  if (!hasStackCapability('engineControl')) {
    return { engineMiB: 0, usedMiB: 0, hostMiB: 0, diskFreeBytes: 0, portInUse: false, engineResizable: false, measured: false };
  }
  const [engine, used, diskFreeBytes, portInUse] = await Promise.all([
    deps.engineBytes(),
    orZero('stack container usage', () => deps.stackContainersUsageBytes(leftover ? entry.services : [])),
    orZero('disk free', () => deps.diskFreeBytes()),
    entry.port && !leftover
      ? deps.portInUse(entry.port.default).catch((error: unknown) => {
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
    engineResizable: deps.runtimeKind() === 'podman',
    reservedMiB: await reservedOtherThan(entry.id, deps),
  };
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
