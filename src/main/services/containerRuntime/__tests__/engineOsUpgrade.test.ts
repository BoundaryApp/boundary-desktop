import { describe, expect, it, vi } from 'vitest';
import type { EngineNotice } from '../../../../shared/types/engineNotice';
import {
  createEngineOsUpgrade,
  UPGRADE_FREE_BYTES,
  type EngineOsUpgradeDeps,
  type UpgradableEngine,
  type UpgradeState,
} from '../engineOsUpgrade';

const DISK = '/m/boundary-arm64.raw';
const CLONE = `${DISK}.before-upgrade`;

interface Disk {
  version: string;
  volumes: string[];
  boots: boolean;
}

/** A machine whose system and volumes live in its disk file, so a rename puts an old one back. */
function world(options: { server?: string; client?: string; state?: UpgradeState; running?: boolean } = {}) {
  const files = new Map<string, Disk>([[DISK, { version: options.server ?? '6.0.2', volumes: ['logins', 'drafts'], boots: true }]]);
  const steps: string[] = [];
  const notices: EngineNotice[] = [];
  const stages: string[] = [];
  let state: UpgradeState = options.state ?? {};
  let on = options.running ?? true;
  /** The system the next boot switches to. */
  let staged: Disk | null = null;
  const next: Disk = { version: '6.2.1', volumes: ['logins', 'drafts'], boots: true };
  const disk = () => files.get(DISK)!;

  const engine = {
    versions: vi.fn(async () => ({ client: options.client ?? '6.2.1', server: disk().version })),
    volumes: vi.fn(async () => disk().volumes),
    busy: vi.fn(async () => false),
    diskPath: vi.fn(async () => DISK),
    upgradeOs: vi.fn(async (_signal: AbortSignal) => {
      steps.push('upgrade');
      staged = { ...next };
    }),
    stop: vi.fn(async () => {
      steps.push('stop');
      on = false;
      if (staged) files.set(DISK, staged);
      staged = null;
    }),
    start: vi.fn(async () => {
      steps.push('start');
      if (!disk().boots) throw new Error('krunkit exited unexpectedly');
      on = true;
    }),
  } satisfies UpgradableEngine;

  const deps = {
    load: vi.fn(async () => state),
    save: vi.fn(async (value: UpgradeState) => {
      state = value;
    }),
    clone: vi.fn(async (from: string, to: string) => {
      expect(on).toBe(false);
      steps.push('clone');
      files.set(to, { ...files.get(from)! });
    }),
    remove: vi.fn(async (file: string) => {
      files.delete(file);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      expect(on).toBe(false);
      steps.push('restore');
      files.set(to, files.get(from)!);
      files.delete(from);
    }),
    exists: vi.fn(async (file: string) => files.has(file)),
    freeBytes: vi.fn(async () => UPGRADE_FREE_BYTES),
    registryReachable: vi.fn(async () => true),
    appVersion: () => '0.0.3',
    notice: (notice: EngineNotice) => notices.push(notice),
    log: vi.fn(),
  } satisfies EngineOsUpgradeDeps;

  let host = createEngineOsUpgrade(deps);
  const report = (_message: string, stage?: string) => {
    if (stage) stages.push(stage);
  };
  return {
    engine, deps, files, steps, notices, stages, next,
    follow: () => host.follow(engine, report),
    skip: () => host.skip(),
    quit: () => host.suspendForQuit(),
    nextLaunch: () => {
      host = createEngineOsUpgrade(deps);
      steps.length = 0;
    },
    recover: () => host.recoverFailedStart(engine, report),
    /** Sets the new system for the next boot, as the command does. */
    stage: () => {
      staged = { ...next };
    },
    state: () => state,
    isOn: () => on,
    kinds: () => notices.map((n) => n.kind),
  };
}

/** Holds the download open until its signal ends it. */
function hangingDownload(w: ReturnType<typeof world>): Promise<void> {
  return new Promise((started) => {
    w.engine.upgradeOs.mockImplementation(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
          started();
        })
    );
  });
}

describe('engine system upgrade', () => {
  it('upgrades a machine behind the bundled Podman, with its volumes, and drops the copy', async () => {
    const w = world();
    await w.follow();
    expect(w.steps).toEqual(['stop', 'clone', 'start', 'upgrade', 'stop', 'start']);
    expect(w.files.get(DISK)).toMatchObject({ version: '6.2.1', volumes: ['logins', 'drafts'] });
    expect(w.files.has(CLONE)).toBe(false);
    expect(w.state()).toEqual({});
    expect(w.isOn()).toBe(true);
    expect(new Set(w.stages)).toEqual(new Set(['upgrade']));
    expect(w.notices).toEqual([]);
  });

  it.each([
    ['the same version', '6.2.1'],
    ['a patch behind', '6.2.0'],
    ['newer than the app, after a downgrade', '6.3.0'],
    ['a newer major', '7.0.0'],
  ])('leaves an engine that is %s alone', async (_name, server) => {
    const w = world({ server });
    await w.follow();
    expect(w.steps).toEqual([]);
    expect(w.stages).toEqual([]);
    expect(w.notices).toEqual([]);
  });

  it('never stops an engine with containers running in it', async () => {
    const w = world();
    w.engine.busy.mockResolvedValue(true);
    await w.follow();
    expect(w.steps).toEqual([]);
  });

  it.each([
    ['offline', 'engine-offline', (w: ReturnType<typeof world>) => w.deps.registryReachable.mockResolvedValue(false)],
    ['short of space', 'engine-low-disk', (w: ReturnType<typeof world>) => w.deps.freeBytes.mockResolvedValue(UPGRADE_FREE_BYTES - 1)],
    ['unable to find the disk', 'engine-failed', (w: ReturnType<typeof world>) => w.engine.diskPath.mockRejectedValue(new Error('no'))],
  ])('carries on without a restart when %s', async (_name, kind, arrange) => {
    const w = world();
    arrange(w);
    await w.follow();
    expect(w.steps).toEqual([]);
    expect(w.kinds()).toEqual([kind]);
    expect(w.isOn()).toBe(true);
  });

  it('starts the old engine again when the disk cannot be copied', async () => {
    const w = world();
    w.deps.clone.mockRejectedValue(new Error('hfs cannot clone files'));
    await w.follow();
    expect(w.steps).toEqual(['stop', 'start']);
    expect(w.engine.upgradeOs).not.toHaveBeenCalled();
    expect(w.kinds()).toEqual(['engine-failed']);
    expect(w.isOn()).toBe(true);
  });

  it('carries on with the old engine when the command fails, and tries again next launch', async () => {
    const w = world();
    w.engine.upgradeOs.mockRejectedValueOnce(new Error('manifest unknown'));
    await w.follow();
    expect(w.files.get(DISK)?.version).toBe('6.0.2');
    expect(w.files.has(CLONE)).toBe(false);
    expect(w.isOn()).toBe(true);
    expect(w.kinds()).toEqual(['engine-failed']);
    w.steps.length = 0;
    await w.follow();
    expect(w.steps).toEqual([]);
    w.nextLaunch();
    await w.follow();
    expect(w.files.get(DISK)?.version).toBe('6.2.1');
  });

  it('does not download again for this app version when the command worked and changed nothing', async () => {
    const w = world();
    w.engine.upgradeOs.mockResolvedValue(undefined);
    await w.follow();
    expect(w.state()).toEqual({ blockedFor: '0.0.3' });
    w.nextLaunch();
    await w.follow();
    expect(w.steps).toEqual([]);
  });

  it('ends the download when skipped and starts the old engine', async () => {
    const w = world();
    const started = hangingDownload(w);
    const done = w.follow();
    await started;
    w.skip();
    await done;
    expect(w.kinds()).toEqual(['engine-skipped']);
    expect(w.files.get(DISK)?.version).toBe('6.0.2');
    expect(w.files.has(CLONE)).toBe(false);
    expect(w.isOn()).toBe(true);
  });

  it.each([
    ['does not start', (next: Disk) => { next.boots = false; }],
    ['lost a volume', (next: Disk) => { next.volumes = ['logins']; }],
  ])('puts the old engine back when the new one %s, and does not retry it', async (_name, breakIt) => {
    const w = world();
    breakIt(w.next);
    await w.follow();
    expect(w.files.get(DISK)).toMatchObject({ version: '6.0.2', volumes: ['logins', 'drafts'] });
    expect(w.isOn()).toBe(true);
    expect(w.kinds()).toEqual(['engine-undone']);
    expect(w.state()).toEqual({ blockedFor: '0.0.3' });
    w.nextLaunch();
    await w.follow();
    expect(w.steps).toEqual([]);
  });

  it('tries an undone upgrade again once the app has changed', async () => {
    const w = world({ state: { blockedFor: '0.0.2' } });
    await w.follow();
    expect(w.files.get(DISK)?.version).toBe('6.2.1');
  });

  it('keeps the copy through quit, and checks a new system set for the next boot under it', async () => {
    const w = world();
    w.next.boots = false;
    // The download is ended, but the new system was already set.
    w.engine.upgradeOs.mockImplementation(async () => {
      w.stage();
      w.quit();
      throw new Error('aborted');
    });
    await expect(w.follow()).rejects.toThrow('quitting');
    expect(w.steps).toEqual(['stop', 'clone', 'start']);
    // Teardown resolves the engine again.
    await w.follow();
    expect(w.files.has(CLONE)).toBe(true);
    expect(w.state().guard).toBeDefined();

    w.nextLaunch();
    await w.follow();
    expect(w.files.get(DISK)).toMatchObject({ version: '6.0.2', volumes: ['logins', 'drafts'] });
    expect(w.isOn()).toBe(true);
    expect(w.kinds()).toEqual(['engine-undone']);
  });

  it('finishes on the next launch when the app died with the new system set', async () => {
    const w = world({ state: { guard: { disk: DISK, clone: CLONE, volumes: ['logins', 'drafts'] } } });
    w.files.set(CLONE, { version: '6.0.2', volumes: ['logins', 'drafts'], boots: true });
    w.stage();
    await w.follow();
    expect(w.steps).toEqual(['stop', 'start']);
    expect(w.files.get(DISK)?.version).toBe('6.2.1');
    expect(w.files.has(CLONE)).toBe(false);
    expect(w.state()).toEqual({});
  });

  it('honours a skip pressed before the download begins', async () => {
    const w = world();
    w.deps.clone.mockImplementationOnce(async (from: string, to: string) => {
      w.files.set(to, { ...w.files.get(from)! });
      w.skip();
    });
    await w.follow();
    expect(w.engine.upgradeOs).not.toHaveBeenCalled();
    expect(w.kinds()).toEqual(['engine-skipped']);
    expect(w.isOn()).toBe(true);
    expect(w.files.has(CLONE)).toBe(false);
  });

  it('tries again next launch when the old system failed to restart before the download', async () => {
    const w = world();
    w.engine.start.mockRejectedValueOnce(new Error('only one VM can be active at a time'));
    await w.follow();
    expect(w.kinds()).toEqual(['engine-failed']);
    expect(w.state()).toEqual({});
    w.nextLaunch();
    await w.follow();
    expect(w.files.get(DISK)?.version).toBe('6.2.1');
  });

  it('moves the disk an undo replaces aside, and finishes an undo that was cut off', async () => {
    const w = world({ state: { guard: { disk: DISK, clone: CLONE, volumes: ['logins'] } }, running: false });
    w.files.set(CLONE, { version: '6.0.2', volumes: ['logins'], boots: true });
    w.files.set(DISK, { version: '6.2.1', volumes: ['logins', 'newer'], boots: false });
    w.deps.rename.mockImplementationOnce(async (from: string, to: string) => {
      w.files.set(to, w.files.get(from)!);
      w.files.delete(from);
      throw new Error('power loss');
    });
    await expect(w.recover()).rejects.toThrow('power loss');
    w.nextLaunch();
    await expect(w.recover()).resolves.toBe(true);
    expect(w.files.get(DISK)?.version).toBe('6.0.2');
    expect(w.files.get(`${DISK}.replaced`)?.volumes).toEqual(['logins', 'newer']);
  });

  it('starts no upgrade once the app is quitting', async () => {
    const w = world();
    w.quit();
    await w.follow();
    expect(w.steps).toEqual([]);
  });

  const guard = { disk: DISK, clone: CLONE, volumes: ['logins', 'drafts'] };

  it('drops the copy when the last launch was cut off after the new system came up', async () => {
    const w = world({ server: '6.2.1', state: { guard } });
    w.files.set(CLONE, { version: '6.0.2', volumes: ['logins', 'drafts'], boots: true });
    await w.follow();
    expect(w.files.has(CLONE)).toBe(false);
    expect(w.state()).toEqual({});
    expect(w.steps).toEqual([]);
  });

  it('puts the old engine back when a cut-off upgrade no longer starts', async () => {
    const w = world({ state: { guard }, running: false });
    w.files.set(DISK, { version: '6.2.1', volumes: [], boots: false });
    w.files.set(CLONE, { version: '6.0.2', volumes: ['logins', 'drafts'], boots: true });
    await expect(w.recover()).resolves.toBe(true);
    expect(w.files.get(DISK)?.version).toBe('6.0.2');
    expect(w.isOn()).toBe(true);
  });

  it('never uses a copy that no unfinished upgrade recorded', async () => {
    const w = world({ running: false });
    w.files.set(CLONE, { version: '6.0.2', volumes: [], boots: true });
    await expect(w.recover()).resolves.toBe(false);
    expect(w.steps).toEqual([]);
  });

  it('drops an old copy before letting the stack start on an engine it will not upgrade', async () => {
    const w = world({ state: { guard } });
    w.files.set(CLONE, { version: '6.0.2', volumes: [], boots: true });
    w.engine.busy.mockResolvedValue(true);
    await w.follow();
    expect(w.files.has(CLONE)).toBe(false);
    expect(w.state()).toEqual({});
  });

  it('refuses to go on when neither the copy nor its record can be cleared', async () => {
    const w = world({ server: '6.2.1', state: { guard } });
    w.files.set(CLONE, { version: '6.0.2', volumes: ['logins', 'drafts'], boots: true });
    w.deps.remove.mockRejectedValue(new Error('EPERM'));
    w.deps.save.mockRejectedValue(new Error('ENOSPC'));
    await expect(w.follow()).rejects.toThrow('ENOSPC');
  });
});
