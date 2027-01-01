import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pendingChanges } from '../pendingRestart';
import { HOSTED_ONLY, OFF, ON, fakeDeps, pending, scriptRuns } from './twentyInstallerFakes';

vi.mock('../../assistant/AssistantStackService', async () => (await import('./twentyInstallerMocks')).assistantStackServiceMock());
vi.mock('../../assistant/AssistantStackStore', async () => (await import('./twentyInstallerMocks')).storeMock());
vi.mock('../../assistant/resolveAssistantRoot', async () => (await import('./twentyInstallerMocks')).resolveAssistantRootMock());
vi.mock('../../assistant/localStackMode', async () => (await import('./twentyInstallerMocks')).localStackModeMock());
vi.mock('../addonHostFacts', async () => (await import('./twentyInstallerMocks')).addonHostFactsMock());

import { createTwentyInstaller, type TwentyInstallerDeps } from '../twentyInstaller';
import { HOSTED_SETTINGS, LOCAL_SETTINGS, writeTwentyWorkspace, twentyWorkspacesDir } from './twentyStoreFixtures';
import { THIS_HOST } from '../../../thisHost';

describe('Twenty workspaces', () => {
  let tmp: string;
  let dir: string;
  const TURN_OFF = `Turn off ${THIS_HOST}’s Twenty: agents drop crm-main`;

  beforeEach(() => {
    vi.useFakeTimers();
    pending.list = [];
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-workspaces-'));
    dir = twentyWorkspacesDir(tmp);
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const stored = () => fs.readdirSync(path.join(dir, 'instances')).sort();
  const writeLocal = () => writeTwentyWorkspace(dir, 'main', LOCAL_SETTINGS, { keyRw: 'k' });
  const writeHosted = (slug: string) => writeTwentyWorkspace(dir, slug, HOSTED_SETTINGS, { keyRw: 'k' });

  const depsInStack = (overrides: Partial<TwentyInstallerDeps> = {}) =>
    fakeDeps({ stackRoot: tmp, ...overrides });

  it('turnOff with a hosted workspace keeps TWENTY_MCP_ENABLED=1, removes the containers, does not reload, and adds the pending text', async () => {
    writeLocal();
    writeHosted('work');
    writeHosted('sales');
    const { deps, calls, sh } = depsInStack();
    sh.flags = { ...ON };

    await createTwentyInstaller(deps).turnOff();

    expect(stored()).toEqual(['main.json', 'sales.json', 'work.json']);
    expect(scriptRuns(sh)).toEqual(['configure:false', 'enable']);
    expect(sh.flags).toEqual(HOSTED_ONLY);
    expect(calls.map((c) => c.args[2])).toEqual(['rm']);
    expect(deps.reloadHermes).not.toHaveBeenCalled();
    expect(pendingChanges()).toEqual([`${TURN_OFF} and keep crm-sales, crm-work`]);
  });

  it('turnOff with no hosted workspace turns MCP off and adds the pending text', async () => {
    writeLocal();
    const { deps, sh } = depsInStack();
    sh.flags = { ...ON };

    await createTwentyInstaller(deps).turnOff();
    expect(deps.forgetVersion).not.toHaveBeenCalled();

    expect(stored()).toEqual(['main.json']);
    expect(scriptRuns(sh)).toEqual(['configure:false', 'disable']);
    expect(sh.flags).toEqual(OFF);
    expect(deps.reloadHermes).not.toHaveBeenCalled();
    expect(pendingChanges()).toEqual([TURN_OFF]);
  });

  it('undo disables Twenty with no hosted workspace', async () => {
    writeLocal();
    const { deps, sh } = depsInStack({ isInstalled: vi.fn(async () => true) });
    sh.flags = { ...ON };
    await createTwentyInstaller(deps).undo();
    expect(stored()).toEqual(['main.json']);
    expect(scriptRuns(sh)).toEqual(['configure:false', 'disable']);
    expect(sh.flags).toEqual(OFF);
  });

  it('start turns both flags on, reloads at once and clears the pending list', async () => {
    writeLocal();
    pending.list = [`${TURN_OFF}`, 'Connect crm-work (look things up)'];
    const { deps, sh } = depsInStack({ isInstalled: vi.fn(async () => true) });

    await createTwentyInstaller(deps).start();

    expect(scriptRuns(sh)).toEqual(['configure:true', 'enable']);
    expect(sh.flags).toEqual(ON);
    expect(deps.reloadHermes).toHaveBeenCalledTimes(1);
    expect(pending.list).toEqual([]);
  });

  it('start keeps the pending list when the reload fails', async () => {
    pending.list = [TURN_OFF];
    const { deps } = depsInStack({
      isInstalled: vi.fn(async () => true),
      reloadHermes: vi.fn(async () => ({ success: false, error: 'Hermes API did not become healthy' })),
    });
    await expect(createTwentyInstaller(deps).start()).rejects.toThrow('Hermes API did not become healthy');
    expect(pendingChanges()).toEqual([TURN_OFF]);
  });

  it('install leaves the pending list for its restart, which clears it', async () => {
    writeLocal();
    pending.list = ['Disconnect crm-work'];
    const { deps } = depsInStack();
    const installer = createTwentyInstaller(deps);

    await installer.install();
    expect(installer.snapshot()?.error).toBeUndefined();
    expect(pendingChanges()).toEqual(['Disconnect crm-work']);
    await installer.restart();

    expect(pending.list).toEqual([]);
  });

  it('undo clears the pending list after its reload', async () => {
    pending.list = ['Disconnect crm-work'];
    const { deps } = depsInStack({ isInstalled: vi.fn(async () => true) });
    await createTwentyInstaller(deps).undo();
    expect(pending.list).toEqual([]);
  });
});
