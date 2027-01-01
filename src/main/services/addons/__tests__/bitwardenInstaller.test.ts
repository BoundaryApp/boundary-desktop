import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonFit } from '../../../../shared/addonFit';
import type { AddonInstallSnapshot } from '../../../../shared/types/addons';
import { createBitwardenService, type BitwardenService } from '../bitwardenAddon';
import { createBitwardenInstaller, type BitwardenInstaller } from '../bitwardenInstaller';
import { memoryStore } from 'durable-runs/memory';
import type { RunStore } from 'durable-runs';
import { createBitwardenFakeStack, type BitwardenFakeStack } from './bitwardenFake';
import { createTestAddonRuns } from './addonRunsFake';

let stack: BitwardenFakeStack;
let service: BitwardenService;
let installer: BitwardenInstaller;
let local: boolean;
let snapshots: AddonInstallSnapshot[];
let host: ReturnType<typeof createTestAddonRuns>;

const fits: AddonFit = { verdict: 'ok', memory: 'ok', disk: 'ok', port: 'ok', freeMiB: 4096, suggestedEngineMiB: null };

beforeEach(() => {
  stack = createBitwardenFakeStack();
  local = false;
  snapshots = [];
  host = createTestAddonRuns();
  const deps = {
    paths: () => ({ root: stack.root, dataRoot: stack.dataRoot }),
    files: stack.files,
    run: stack.run,
    exclusive: <T,>(work: () => Promise<T>): Promise<T> => work(),
    ensureFolders: async (): Promise<void> => undefined,
    log: (): void => undefined,
  };
  service = createBitwardenService({ ...deps, runJson: stack.runJson });
  installer = createBitwardenInstaller({ ...deps, service, runs: host.runs, checkFit: async () => fits, isLocalStack: () => local });
  installer.onChange((s) => snapshots.push(s));
});

afterEach(() => stack.cleanup());

const statuses = (s: AddonInstallSnapshot | null) => s?.steps.map((step) => `${step.id}:${step.status}`);

/** A second installer over the same fake stack, as the next launch builds it, on a host over `store`. */
function relaunch(store: RunStore) {
  const next = createTestAddonRuns(store);
  const again = createBitwardenInstaller({
    service,
    run: stack.run,
    paths: () => ({ root: stack.root, dataRoot: stack.dataRoot }),
    checkFit: async () => fits,
    isLocalStack: () => false,
    exclusive: (work) => work(),
    log: (): void => undefined,
    runs: next.runs,
  });
  return { host: next, installer: again };
}

const connectManual = (slug: string) =>
  service.connect({
    slug,
    server: { kind: 'us' },
    scope: 'folder:Agent',
    unlock: 'manual',
    clientId: 'id',
    clientSecret: 'secret',
    replace: false,
  });

/** Lets promise chains that don't wait on time run out. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('Get', () => {
  it('turns the broker on through addon.sh enable, with no restart step', async () => {
    await installer.install();
    expect(stack.enabled()).toBe(true);
    expect(statuses(installer.snapshot())).toEqual(['check:done', 'start:done', 'setup:done']);
    expect(installer.snapshot()?.done).toBe(true);
    // The reload line named the setup step while it ran.
    expect(snapshots.some((s) => s.steps.find((x) => x.id === 'setup')?.status === 'running')).toBe(true);
  });

  it('stops at the fit check when it doesn’t fit', async () => {
    const over = createBitwardenInstaller({
      service,
      run: stack.run,
      paths: () => ({ root: stack.root, dataRoot: stack.dataRoot }),
      checkFit: async (): Promise<AddonFit> => ({ ...fits, verdict: 'over' }),
      isLocalStack: () => false,
      exclusive: (work) => work(),
      log: (): void => undefined,
      runs: createTestAddonRuns().runs,
    });
    await over.install();
    expect(over.snapshot()?.error?.step).toBe('check');
    expect(stack.calls.some((c) => c.args[0] === 'enable')).toBe(false);
  });
});

describe('Get when memory is short', () => {
  it('makes room when asked, then turns the broker on', async () => {
    let fit: AddonFit = { ...fits, verdict: 'over', memory: 'over', suggestedEngineMiB: 10240 };
    const makeRoom = vi.fn(async () => void (fit = fits));
    const made = createBitwardenInstaller({
      service,
      run: stack.run,
      paths: () => ({ root: stack.root, dataRoot: stack.dataRoot }),
      checkFit: async () => fit,
      makeRoom,
      isLocalStack: () => false,
      exclusive: (work) => work(),
      log: (): void => undefined,
      runs: createTestAddonRuns().runs,
    });
    await made.install({ makeRoom: true });
    expect(makeRoom).toHaveBeenCalledTimes(1);
    expect(stack.enabled()).toBe(true);
  });
});

describe('Turn off', () => {
  it('runs disable and keeps the accounts', async () => {
    await service.connect({
      slug: 'home',
      server: { kind: 'us' },
      scope: 'folder:Agent',
      unlock: 'manual',
      clientId: 'id',
      clientSecret: 'secret',
      replace: false,
    });
    await installer.turnOff();
    expect(stack.enabled()).toBe(false);
    expect(stack.stored()).toEqual(['home']);
  });
});

describe('Remove and delete data', () => {
  it('disconnects each account Boundary can, turns Bitwarden off, then removes its data', async () => {
    await service.connect({
      slug: 'home',
      server: { kind: 'us' },
      scope: 'folder:Agent',
      unlock: 'manual',
      clientId: 'id',
      clientSecret: 'secret',
      replace: false,
    });
    stack.addTerminalAccount('old', {});
    await installer.remove();
    const s = installer.snapshot();
    expect(statuses(s)).toEqual(['disconnect:done', 'stop:done', 'delete-data:done']);
    expect(s?.steps.at(-1)?.detail).toBe('One account added at the terminal stayed. Remove them there.');
    expect(stack.calls.filter((c) => c.script === 'addon.sh').map((c) => c.args.slice(0, 2).join(' ')).slice(-3)).toEqual([
      'disconnect bitwarden',
      'disable bitwarden',
      'remove bitwarden',
    ]);
    expect(stack.accounts.has('home')).toBe(false);
  });

  it('is refused in a local stack', async () => {
    local = true;
    await expect(installer.remove()).rejects.toThrow();
    expect(await host.store.list({})).toEqual([]);
  });
});

describe('after a quit or crash', () => {
  it('a Get cut off by quit finishes on the next host', async () => {
    const store = memoryStore();
    const first = relaunch(store);
    const held = stack.holdNext('enable');
    void first.installer.install();
    await held.reached;
    first.host.runs.suspendForQuit();
    held.release();
    await flush();

    const next = relaunch(store);
    next.host.runs.open();
    await next.host.runs.settled();
    expect(stack.enabled()).toBe(true);
    expect(statuses(next.installer.snapshot())).toEqual(['check:done', 'start:done', 'setup:done']);
    expect(next.installer.snapshot()?.done).toBe(true);
  });

  it('a resumed removal disconnects the planned accounts', async () => {
    await connectManual('home');
    await connectManual('work');
    stack.addTerminalAccount('old', {});
    const store = memoryStore();
    const first = relaunch(store);
    const held = stack.holdNext('disconnect');
    void first.installer.remove();
    await held.reached;
    first.host.runs.suspendForQuit();
    await connectManual('late');
    stack.addTerminalAccount('older', {});
    held.release();
    await flush();

    const next = relaunch(store);
    next.host.runs.open();
    await next.host.runs.settled();
    const disconnected = stack.calls
      .filter((c) => c.script === 'addon.sh' && c.args[0] === 'disconnect')
      .map((c) => c.args[c.args.indexOf('--instance') + 1]);
    expect(new Set(disconnected)).toEqual(new Set(['home', 'work']));
    expect(stack.accounts.has('late')).toBe(true);
    const s = next.installer.snapshot();
    expect(statuses(s)).toEqual(['disconnect:done', 'stop:done', 'delete-data:done']);
    expect(s?.steps.at(-1)?.detail).toBe('One account added at the terminal stayed. Remove them there.');
  });

  it('Turn off gives up a waiting Get', async () => {
    const waiting = createTestAddonRuns(memoryStore(), { ready: false });
    const off = createBitwardenInstaller({
      service,
      run: stack.run,
      paths: () => ({ root: stack.root, dataRoot: stack.dataRoot }),
      checkFit: async () => fits,
      isLocalStack: () => false,
      exclusive: (work) => work(),
      log: (): void => undefined,
      runs: waiting.runs,
    });
    await off.install();
    const [row] = await waiting.store.list({});
    expect(row?.status).toBe('waiting');
    await off.turnOff();
    expect((await waiting.store.get(row!.id))?.run.status).toBe('interrupted');
    waiting.setStackReady(true);
    await waiting.runs.settled();
    expect(stack.calls.some((c) => c.args[0] === 'enable')).toBe(false);
  });
});
