import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countedReservations, holdEngineFloor, resetEngineSizeRecordForTests } from '../engineSizeRecord';
import { getContainerRuntime, resetContainerRuntimeCache, resolvedContainerRuntime } from '../resolveContainerRuntime';

const h = vi.hoisted(() => ({ sizes: [] as unknown[], reservations: async (): Promise<Record<string, number>> => ({}) }));

vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>();
  return { ...real, default: { ...real, totalmem: () => 32 * 1024 ** 3 } };
});
vi.mock('../PodmanMachineService', () => ({
  PodmanMachineService: class {},
  createPodmanMachineService: (...args: unknown[]) => {
    h.sizes.push(args[3]);
    return { ensureRunning: async () => ({ apiEndpoint: 'unix:///tmp/b.sock', dockerHost: 'unix:///tmp/b.sock' }) };
  },
}));
vi.mock('../engineCreateRuns', () => ({ getEngineCreateRuns: () => ({}) }));
vi.mock('../bundledPaths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../bundledPaths')>()),
  bundledRuntimeAssetsPresent: () => true,
}));
vi.mock('../../addons/engineReservations', () => ({ engineReservationsMiB: () => h.reservations() }));
vi.mock('../../addons/engineMakeRoom', () => ({ pendingEngineFloorMiB: () => 0 }));

/** Resolves a runtime with no Docker, so the bundled machine is sized and "started". */
function start(root: string) {
  const at = (...parts: string[]) => path.join(root, ...parts);
  return getContainerRuntime({
    execFile: (async () => ({ stdout: '1.0.0\n', stderr: '' })) as never,
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    homeDir: root,
    pingDocker: () => Promise.reject(new Error('no docker')),
    readLoginShellPath: async () => null,
    findDockerCli: () => null,
    resolveBundledPaths: () => ({
      root,
      binDir: at('bin'),
      helperDir: at('bin'),
      libDir: at('lib'),
      firmwarePath: at('fw'),
      podmanPath: at('bin', 'podman'),
      composePath: at('bin', 'docker-compose'),
      machineImagePath: null,
      stateDir: at('state'),
      containersConfPath: at('state', 'containers.conf'),
    }),
  });
}

describe('sizing the bundled engine', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-size-'));
    h.sizes.length = 0;
    h.reservations = async () => ({ lightrag: 3072 });
    resetContainerRuntimeCache();
    resetEngineSizeRecordForTests();
  });
  afterEach(() => {
    resetContainerRuntimeCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('records what the size counts, and shows the runtime without starting one', async () => {
    expect(resolvedContainerRuntime()).toBeNull();
    await start(root);
    expect(h.sizes).toEqual([8192]);
    expect(countedReservations()).toEqual(['lightrag']);
    expect(resolvedContainerRuntime()).toMatchObject({ origin: 'bundled', kind: 'podman' });
  });

  it('keeps a size held after a smaller start failed', async () => {
    h.reservations = async () => ({});
    holdEngineFloor(8192);
    await start(root);
    expect(h.sizes).toEqual([8192]);
  });

  it('records nothing when the reservations are unreadable', async () => {
    h.reservations = () => Promise.reject(new Error('unreadable'));
    await start(root);
    expect(countedReservations()).toBeNull();
  });
});
