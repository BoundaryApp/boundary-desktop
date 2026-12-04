import { beforeEach, describe, expect, it, vi } from 'vitest';

const syncAgentMcpServers = vi.hoisted(() => vi.fn());
const dropAgentMcpEnv = vi.hoisted(() => vi.fn());

const store = vi.hoisted(() => ({ list: [] as string[] }));

vi.mock('../../assistant/resolveAssistantRoot', () => ({ tryResolveAssistantRoot: () => ({ root: '/stack' }) }));
vi.mock('../../assistant/AssistantStackStore', () => ({
  getPendingAddonChanges: () => store.list,
  setPendingAddonChanges: (_root: string, next: string[]) => {
    store.list = next;
  },
}));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../../assistant/AssistantStackService', () => ({ syncAgentMcpServers, dropAgentMcpEnv }));
vi.mock('../../assistant/localStackMode', () => ({ isLocalAssistantStackMode: () => true }));
vi.mock('../addonFitCheck', () => ({ checkAddonFit: vi.fn() }));
vi.mock('../vikunjaAddon', () => ({ createVikunjaService: () => ({}) }));
vi.mock('../stackScripts', () => ({ runOnStack: vi.fn(), runPlainOnStack: vi.fn(), stackPaths: () => ({ root: '/stack', dataRoot: '/stack/data' }) }));

import { pendingChanges } from '../pendingRestart';
import { createDefaultVikunjaInstallerDeps } from '../vikunjaRuntime';

const PENDING = 'Agents get Todo lists after the assistant restarts.';
const GONE = 'Agents stop trying Todo lists after the assistant restarts.';

beforeEach(() => {
  store.list = [];
  syncAgentMcpServers.mockReset();
  dropAgentMcpEnv.mockReset();
});

describe('Todo lists pending-restart lines', () => {
  it('leaves only the enable line when Todo lists turn on after being turned off', async () => {
    const deps = createDefaultVikunjaInstallerDeps();
    dropAgentMcpEnv.mockResolvedValue({ changed: true });
    syncAgentMcpServers.mockResolvedValue({ changed: true });
    await deps.afterDisable();
    expect(pendingChanges()).toEqual([GONE]);
    await deps.afterEnable();
    expect(pendingChanges()).toEqual([PENDING]);
  });

  it('leaves only the gone line when Todo lists turn off after being turned on', async () => {
    const deps = createDefaultVikunjaInstallerDeps();
    dropAgentMcpEnv.mockResolvedValue({ changed: true });
    syncAgentMcpServers.mockResolvedValue({ changed: true });
    await deps.afterEnable();
    expect(pendingChanges()).toEqual([PENDING]);
    await deps.afterDisable();
    expect(pendingChanges()).toEqual([GONE]);
  });

  it('adds no line when the profiles did not change, and swallows a failure', async () => {
    const deps = createDefaultVikunjaInstallerDeps();
    syncAgentMcpServers.mockResolvedValue({ changed: false });
    await deps.afterEnable();
    dropAgentMcpEnv.mockRejectedValue(new Error('boom'));
    await expect(deps.afterDisable()).resolves.toBeUndefined();
    expect(pendingChanges()).toEqual([]);
  });
});
