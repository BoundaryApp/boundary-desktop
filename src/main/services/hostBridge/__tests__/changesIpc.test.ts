import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  available: true,
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  turns: vi.fn((_id: string) => [{ turnKey: 'r1' }]),
  undoTurn: vi.fn(async (_id: string, _key: string, _force: string[]) => ({ restored: [], conflicts: [] })),
}));

vi.mock('../../../ipc', () => ({
  handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn),
  handleResult: vi.fn(),
}));
vi.mock('../hostChangeServices', () => ({
  getHostChanges: () => ({
    entries: () => [
      { id: 'a', sessionId: 'stored-1' },
      { id: 'b', sessionId: 'other' },
    ],
    turns: h.turns,
    undoTurn: h.undoTurn,
  }),
  getHostRestoreArea: () => ({ copiedBytes: async () => 0, capBytes: () => 10 }),
  startHostChangeExpiry: vi.fn(),
}));
vi.mock('../../assistant/hermes/hermesSessionIds', () => ({
  storedIdFor: (id: string) => (id === 'runtime-1' ? 'stored-1' : id),
}));
vi.mock('../hostAccess', () => ({
  watchHostAccessFlags: vi.fn(),
  getHostAccessView: vi.fn(),
  setHostAccessLevel: vi.fn(),
  hostChangesAvailable: () => h.available,
}));
vi.mock('../agentAppSource', () => ({ agentAppSource: vi.fn(), noteAppScreen: vi.fn() }));
vi.mock('../approvals', () => ({ listPendingHostBridgeApprovals: vi.fn(), respondToHostBridgeApproval: vi.fn() }));
vi.mock('../hostBridgeStore', () => ({
  listHostBridgeGrants: vi.fn(),
  revokeAllHostBridgeGrants: vi.fn(),
  revokeHostBridgeGrant: vi.fn(),
}));
vi.mock('../bridgeReadiness', () => ({ getHostToolsState: vi.fn() }));
vi.mock('../hostToolDeps', () => ({ setAgentAppSource: vi.fn() }));

import { registerHostBridgeHandlers } from '../ipcHandlers';

describe('host change IPC with a runtime session id', () => {
  beforeEach(() => {
    h.available = true;
    h.handlers.clear();
    h.turns.mockClear();
    h.undoTurn.mockClear();
    registerHostBridgeHandlers();
  });

  it('lists the entries and turns noted under the stored id', async () => {
    const listing = (await h.handlers.get('host-bridge:changes-list')!({}, 'runtime-1')) as {
      entries: { id: string }[];
    };
    expect(listing.entries.map((e) => e.id)).toEqual(['a']);
    expect(h.turns).toHaveBeenCalledWith('stored-1');
  });

  it('undoes under the stored id', async () => {
    await h.handlers.get('host-bridge:changes-undo-turn')!({}, 'runtime-1', 'r1', ['/x']);
    expect(h.undoTurn).toHaveBeenCalledWith('stored-1', 'r1', ['/x']);
  });

  it('lists nothing and undoes nothing while host access is unavailable', async () => {
    h.available = false;
    const listing = await h.handlers.get('host-bridge:changes-list')!({}, 'runtime-1');
    expect(listing).toEqual({ entries: [], turns: [], copiedBytes: 0, capBytes: 10 });
    expect(await h.handlers.get('host-bridge:changes-undo-turn')!({}, 'runtime-1', 'r1')).toEqual({ restored: [], conflicts: [] });
    expect(await h.handlers.get('host-bridge:changes-undo-entry')!({}, 'a')).toEqual({ restored: [], conflicts: [] });
    expect(h.turns).not.toHaveBeenCalled();
    expect(h.undoTurn).not.toHaveBeenCalled();
  });
});
