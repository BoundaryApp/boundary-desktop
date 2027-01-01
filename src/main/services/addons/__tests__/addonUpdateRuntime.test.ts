import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StackFiles } from '../../stackHost/types';

const h = vi.hoisted(() => ({
  files: null as StackFiles | null,
  wake: vi.fn(async (_options: unknown) => ({ outcome: 'woken' })),
  entryName: vi.fn(async (): Promise<string | null> => null),
  offer: vi.fn(async (_id: string, _ref?: string) => null),
  setEnv: vi.fn(async (_values: Record<string, string>) => undefined),
}));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../../stackHost/activeStack', () => ({ stackFilesAt: () => h.files }));
vi.mock('../../assistant/resolveAssistantRoot', () => ({ tryResolveAssistantRoot: () => ({ root: '/stack' }) }));
vi.mock('../../assistant/provisionSovereignStack', () => ({ installedStackVersion: () => 'v0.3.25' }));
vi.mock('../../assistant/stackAccess', () => ({ getAssistantStackAccess: vi.fn(), projectEnvAt: () => ({ set: h.setEnv, unset: vi.fn() }) }));
vi.mock('../../assistant/hermes/hermesEndpoints', () => ({
  resolveHermesStackEndpoints: () => ({ apiBaseUrl: 'http://api' }),
  resolveApiServerKey: async () => 'k',
}));
vi.mock('../../hostBridge/hermesWake', () => ({ wakeHermesMcpServer: h.wake }));
vi.mock('../addonComposeState', () => ({ boundaryComposeProfileArgs: vi.fn(), installedAddonsHere: vi.fn() }));
vi.mock('../addonFitCheck', () => ({ checkAddonFit: vi.fn(), parseComposePsRows: vi.fn(), psRowService: vi.fn() }));
vi.mock('../addonOffers', () => ({ currentOffer: h.offer }));
vi.mock('../addonShare', () => ({ readAddonEntryName: h.entryName }));
vi.mock('../twentyWorkspaces', () => ({
  listTwentyWorkspaces: async () => [{ slug: 'main', local: true }, { slug: 'hosted', local: false }],
}));
vi.mock('../vikunjaAddon', () => ({
  readVikunjaInstances: async () => [{ slug: 'main', local: true }, { slug: 'work', local: false }],
}));

import { defaultAddonUpdateDeps, installAtOfferedVersion } from '../addonUpdateRuntime';

beforeEach(() => {
  vi.clearAllMocks();
  h.files = {} as StackFiles;
});

const woken = () => h.wake.mock.calls.map(([options]) => options);

describe('waking an updated add-on’s tools', () => {
  it('wakes Twenty’s entries for workspaces on this computer', async () => {
    await defaultAddonUpdateDeps().wake('twenty');
    expect(woken()).toEqual([{ apiBaseUrl: 'http://api', apiKey: 'k', server: 'crm-main' }]);
  });

  it('wakes Todo lists’ local entry, under the name the stack’s tree gives it', async () => {
    await defaultAddonUpdateDeps().wake('vikunja');
    h.entryName.mockResolvedValue('lists-{slug}');
    await defaultAddonUpdateDeps().wake('vikunja');
    expect(woken()).toMatchObject([{ server: 'todos-main' }, { server: 'lists-main' }]);
  });

  it('wakes nothing for an add-on whose tools run in their own container', async () => {
    for (const id of ['n8n', 'actual', 'lightrag'] as const) await defaultAddonUpdateDeps().wake(id);
    expect(h.wake).not.toHaveBeenCalled();
  });
});

it('Get without an offer leaves `.env` alone', async () => {
  expect(await installAtOfferedVersion('n8n', async () => 'got')).toBe('got');
  expect(h.offer).toHaveBeenCalledWith('n8n');
  expect(h.setEnv).not.toHaveBeenCalled();
});
