import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDeps } from './twentyInstallerFakes';
import { runExclusive } from '../addonLock';

vi.mock('../../assistant/AssistantStackService', async () => (await import('./twentyInstallerMocks')).assistantStackServiceMock());
vi.mock('../../assistant/AssistantStackStore', async () => (await import('./twentyInstallerMocks')).storeMock());
vi.mock('../../assistant/resolveAssistantRoot', async () => (await import('./twentyInstallerMocks')).resolveAssistantRootMock());
vi.mock('../../assistant/localStackMode', async () => (await import('./twentyInstallerMocks')).localStackModeMock());
vi.mock('../addonHostFacts', async () => (await import('./twentyInstallerMocks')).addonHostFactsMock());

import {
  createTwentyInstaller,
  readOwnerName,
  type TwentyInstallerDeps,
} from '../twentyInstaller';

describe('runExclusive', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('refuses other work while an install runs, and an install while other work runs', async () => {
    const { deps, sh } = fakeDeps();
    sh.holdAt = 'start';
    const installer = createTwentyInstaller(deps);
    const first = installer.install();
    await vi.advanceTimersByTimeAsync(0);
    await expect(runExclusive(async () => 'connected')).rejects.toThrow('An add-on install is already running.');
    installer.cancel();
    await first;

    let release!: () => void;
    const held = runExclusive(() => new Promise<void>((resolve) => (release = resolve)));
    await expect(installer.install()).rejects.toThrow('An add-on install is already running.');
    release();
    await held;
    await expect(runExclusive(async () => 'connected')).resolves.toBe('connected');
  });
});

describe('readOwnerName', () => {
  const run = (stdout: string) => vi.fn(async () => ({ stdout }));

  it('splits id -F at the first space', async () => {
    const execFile = run('Ada King Lovelace\n');
    expect(await readOwnerName(execFile)).toEqual({ first: 'Ada', last: 'King Lovelace' });
    expect(execFile).toHaveBeenCalledWith('id', ['-F']);
    expect(await readOwnerName(run('Ada\n'))).toEqual({ first: 'Ada', last: '' });
  });

  it('falls back to Owner when id fails or prints nothing', async () => {
    expect(await readOwnerName(run('  \n'))).toEqual({ first: 'Owner', last: '' });
    const failing = vi.fn(async () => {
      throw new Error('id: illegal option');
    });
    expect(await readOwnerName(failing)).toEqual({ first: 'Owner', last: '' });
  });
});

describe('Twenty data folders before enable', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-data-dirs-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Records whether both bind sources exist when `addon.sh enable` runs `up`. */
  function depsSeeingDirs(overrides: Partial<TwentyInstallerDeps> = {}) {
    const atUp: boolean[] = [];
    const made = fakeDeps({ stackRoot: dir, ...overrides });
    const script = vi.mocked(made.deps.addonScript);
    const base = script.getMockImplementation()!;
    script.mockImplementation(async (args, opts) => {
      if (args[0] === 'enable') {
        atUp.push(['db', 'storage'].every((sub) => fs.existsSync(path.join(dir, 'data', 'twenty', sub))));
      }
      return base(args, opts);
    });
    return { ...made, atUp };
  }

  it('creates data/twenty/db and data/twenty/storage before enable in the managed stack', async () => {
    const { deps, atUp } = depsSeeingDirs();
    await createTwentyInstaller(deps).install();
    expect(atUp).toEqual([true]);
  });

  it("leaves a local checkout's folders to the stack's own scripts", async () => {
    const { deps, atUp } = depsSeeingDirs({ isLocalStack: vi.fn(() => true) });
    await createTwentyInstaller(deps).install();
    expect(atUp).toEqual([false]);
    expect(fs.existsSync(path.join(dir, 'data', 'twenty'))).toBe(false);
  });

  it('stops at start without running addon.sh when a folder cannot be made', async () => {
    fs.writeFileSync(path.join(dir, 'data'), 'a file where the data folder goes');
    const made = depsSeeingDirs();
    const { deps, atUp } = made;
    const installer = createTwentyInstaller(deps);
    await installer.install();
    expect(atUp).toEqual([]);
    expect(made.sh.calls).toEqual([]);
    expect(installer.snapshot()?.error?.step).toBe('start');
    expect(installer.snapshot()?.error?.message).toBe("Twenty CRM's data folders couldn't be created.");
  });
});
