import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Deps {
  afterDisable(): Promise<void>;
  forgetVersion(): Promise<void>;
  atOfferedVersion<T>(work: () => Promise<T>): Promise<T>;
}

const forgetAddonVersionHere = vi.hoisted(() => vi.fn(async (_id: string) => undefined));
const composeOnStack = vi.hoisted(() => vi.fn(async (_args: string[], _options?: { profiles?: string[]; timeoutMs?: number }) => ''));
const serviceStub = vi.hoisted(() => ({}));
const installerArgs = vi.hoisted(() => [] as Array<{ id: string; deps: Deps }>);

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../../assistant/localStackMode', () => ({ isLocalAssistantStackMode: () => true }));
const installAtOfferedVersion = vi.hoisted(() => vi.fn((_id: string, work: () => Promise<unknown>) => work()));
vi.mock('../addonUpdateRuntime', () => ({ installAtOfferedVersion }));
vi.mock('../addonVersionRuntime', () => ({ forgetAddonVersionHere }));
vi.mock('../addonFitCheck', () => ({ checkAddonFit: vi.fn() }));
vi.mock('../stackScripts', () => ({ composeOnStack, runOnStack: vi.fn(), stackPaths: () => ({ root: '/stack', dataRoot: '/stack/data' }) }));
vi.mock('../builtinAddons', () => ({
  createBuiltinAddonService: () => serviceStub,
  createBuiltinAddonInstaller: (id: string, _name: string, deps: Deps) => {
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

it.each(['n8n', 'lightrag'])('forgets %s’s installed version, not the other’s', async (id) => {
  forgetAddonVersionHere.mockClear();
  await installerArgs.find((entry) => entry.id === id)!.deps.forgetVersion();
  expect(forgetAddonVersionHere.mock.calls).toEqual([[id]]);
});

it.each(['n8n', 'lightrag'])('Get of %s runs at its own offered version', async (id) => {
  const work = async () => 'done';
  expect(await installerArgs.find((entry) => entry.id === id)!.deps.atOfferedVersion(work)).toBe('done');
  expect(installAtOfferedVersion).toHaveBeenLastCalledWith(id, work);
});
