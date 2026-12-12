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

  it('drops TODOS_KEY and the names the agent’s own copied todos-<slug> entries reference', async () => {
    const deps = createDefaultVikunjaInstallerDeps();
    dropAgentMcpEnv.mockResolvedValue({ changed: false });
    await deps.afterDisable();
    const [names, refsOf] = dropAgentMcpEnv.mock.calls[0] as [string[], (config: Record<string, unknown> | null) => string[]];
    expect(names).toEqual(['TODOS_KEY']);
    const config = {
      mcp_servers: {
        'todos-main': { url: 'http://vikunja:3456/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_MAIN_KEY}' } },
        'todos-team': { url: 'https://todos.example.com/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_TEAM_KEY}' } },
        // The agent's own server that happens to read a similar name stays.
        'my-api': { url: 'https://api.example.com', headers: { Authorization: 'Bearer ${TODOS_API_KEY}' } },
      },
    };
    expect(refsOf(config)).toEqual(['TODOS_MAIN_KEY', 'TODOS_TEAM_KEY']);
    expect(refsOf(config)).not.toContain('TODOS_API_KEY');
    expect(refsOf(null)).toEqual([]);
    expect(refsOf({})).toEqual([]);
  });
});
