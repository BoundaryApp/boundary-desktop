import { ipcMain } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StackHostCapabilities } from '../../../../../shared/stackCapabilities';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';

const h = vi.hoisted(() => ({
  persistDebugLog: vi.fn(),
  gatewayList: vi.fn(),
  remote: false,
  capabilities: {
    hostFolders: true,
    hostCallbacks: true,
    provision: true,
    engineControl: true,
  } as StackHostCapabilities,
}));

vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: h.persistDebugLog }));

vi.mock('../../../stackHost/capabilities', async () =>
  (await import('../../../stackHost/fakeStackHost')).fakeCapabilitiesModule(() => h.capabilities)
);

vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    listProjects: () => h.gatewayList(),
  }),
}));

// An SSH stack has no folder on this computer: resolving one throws, as it does in the app.
vi.mock('../../resolveAssistantRoot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../resolveAssistantRoot')>();
  return {
    ...actual,
    resolveActiveAssistantRoot: () => {
      if (h.remote) {
        throw new actual.AssistantRootError('The agent stack is on mini.local, so it has no folder on this computer.');
      }
      return '/stack';
    },
  };
});

import { registerProjectHandlers } from '../hermesProjectsIpc';
import {
  getActiveHermesProjectId,
  listStoredHermesProjects,
  resetHermesProjectsStoreForTests,
  setActiveHermesProjectId,
  upsertStoredHermesProject,
} from '../hermesProjectStore';

type Registered = (event: unknown, ...args: unknown[]) => Promise<unknown>;

function registered(channel: string): Registered {
  const call = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!call) throw new Error(`nothing registered for ${channel}`);
  return call[1] as Registered;
}

const garden: HermesProjectRecord = {
  id: 'garden-id',
  name: 'Garden',
  hostPath: '/Users/me/garden',
  containerPath: '/opt/projects/garden',
  slug: 'garden',
  kind: 'host-folder',
  hermesProjectId: 'p_garden',
  inference: { mode: 'inherit' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.mocked(ipcMain.handle).mockClear();
  h.persistDebugLog.mockClear();
  h.gatewayList.mockReset().mockResolvedValue({ projects: [], activeId: null });
  resetHermesProjectsStoreForTests();
  upsertStoredHermesProject(garden);
  setActiveHermesProjectId(garden.id);
  registerProjectHandlers();
});

describe('hermes-projects:list on a stack without host folders', () => {
  beforeEach(() => {
    h.remote = true;
    h.capabilities = { ...h.capabilities, hostFolders: false };
  });

  it('answers with no projects instead of throwing', async () => {
    const result = await registered('hermes-projects:list')({});

    expect(result).toEqual({ success: true, projects: [], activeId: null, connecting: false });
    expect(h.persistDebugLog).not.toHaveBeenCalled();
    expect(h.gatewayList).not.toHaveBeenCalled();
  });

  it("keeps this computer's projects for when the stack comes back here", async () => {
    await registered('hermes-projects:list')({});

    expect(listStoredHermesProjects()).toEqual([garden]);
    expect(getActiveHermesProjectId()).toBe(garden.id);
  });
});

describe('hermes-projects:list on this computer', () => {
  beforeEach(() => {
    h.remote = false;
    h.capabilities = { ...h.capabilities, hostFolders: true };
  });

  it('lists the stored projects', async () => {
    h.gatewayList.mockRejectedValue(new Error('gateway down'));

    const result = (await registered('hermes-projects:list')({})) as {
      success: boolean;
      projects: HermesProjectRecord[];
      activeId: string | null;
    };

    expect(result.success).toBe(true);
    expect(result.projects.map((p) => p.id)).toEqual([garden.id]);
    expect(result.activeId).toBe(garden.id);
  });
});
