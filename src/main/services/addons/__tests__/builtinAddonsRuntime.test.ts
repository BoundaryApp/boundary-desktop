import { beforeEach, describe, expect, it, vi } from 'vitest';

const composeOnStack = vi.hoisted(() => vi.fn(async (_args: string[], _options?: { profiles?: string[]; timeoutMs?: number }) => ''));
const serviceStub = vi.hoisted(() => ({}));
const installerArgs = vi.hoisted(() => [] as Array<{ id: string; deps: { afterDisable(): Promise<void> } }>);

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../../assistant/localStackMode', () => ({ isLocalAssistantStackMode: () => true }));
vi.mock('../addonFitCheck', () => ({ checkAddonFit: vi.fn() }));
vi.mock('../stackScripts', () => ({ composeOnStack, runOnStack: vi.fn(), stackPaths: () => ({ root: '/stack', dataRoot: '/stack/data' }) }));
vi.mock('../builtinAddons', () => ({
  createBuiltinAddonService: () => serviceStub,
  createBuiltinAddonInstaller: (id: string, _name: string, deps: { afterDisable(): Promise<void> }) => {
    installerArgs.push({ id, deps });
    return { id };
  },
}));

import { createBuiltinAddonInstallers } from '../builtinAddonsRuntime';

const afterDisable = (id: string) => installerArgs.find((entry) => entry.id === id)!.deps.afterDisable;

beforeEach(() => {
  composeOnStack.mockReset().mockResolvedValue('');
  installerArgs.length = 0;
  createBuiltinAddonInstallers();
});

describe('LightRAG disable', () => {
  it('stops Neo4j under the rag profile, which the disable script leaves running', async () => {
    await afterDisable('lightrag')();
    expect(composeOnStack).toHaveBeenCalledWith(['stop', 'neo4j'], { profiles: ['rag'], timeoutMs: 120_000 });
  });

  it('does not throw when the stop fails', async () => {
    composeOnStack.mockRejectedValue(new Error('compose down'));
    await expect(afterDisable('lightrag')()).resolves.toBeUndefined();
  });

  it('leaves Neo4j alone when n8n is disabled', async () => {
    await afterDisable('n8n')();
    expect(composeOnStack).not.toHaveBeenCalled();
  });
});
