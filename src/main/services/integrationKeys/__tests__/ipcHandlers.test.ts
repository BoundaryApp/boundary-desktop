import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  remove: vi.fn(async (_name: string) => ({ removed: true })),
}));

vi.mock('../../../ipc', () => ({
  handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn),
}));
vi.mock('../integrationKeyStore', () => ({
  listIntegrationKeys: () => [
    { name: 'A_KEY', host: 'api.example.com', placement: { kind: 'bearer' }, agent: 'researcher', savedAt: '2026-12-10T00:00:00Z' },
    { name: 'B_KEY', host: 'b.example.com', placement: { kind: 'bearer' }, agent: 'gone', savedAt: '2026-12-10T00:00:00Z' },
  ],
}));
vi.mock('../integrationKeysService', () => ({ removeKeyEverywhere: h.remove }));
vi.mock('../../assistant/hermes/hermesAgentStore', () => ({
  listStoredAgents: () => [{ slug: 'researcher', displayName: 'Researcher', builtIn: false }],
}));

import { registerIntegrationKeyHandlers } from '../ipcHandlers';

beforeEach(() => {
  h.handlers.clear();
  h.remove.mockClear();
  registerIntegrationKeyHandlers();
});

describe('integration key IPC', () => {
  it('lists keys with the asking agent by its display name', async () => {
    const list = (await h.handlers.get('integration-keys:list')!({})) as Array<{ name: string; agent: string | null }>;
    expect(list.map((k) => [k.name, k.agent])).toEqual([
      ['A_KEY', 'Researcher'],
      ['B_KEY', 'gone'],
    ]);
    expect(JSON.stringify(list)).not.toMatch(/bdk_|placeholder|key"/);
  });

  it('removes a key everywhere', async () => {
    expect(await h.handlers.get('integration-keys:remove')!({}, 'A_KEY')).toEqual({ removed: true });
    expect(h.remove).toHaveBeenCalledWith('A_KEY');
  });

  it('refuses a name that is not a string', async () => {
    expect(await h.handlers.get('integration-keys:remove')!({}, 42)).toEqual({ removed: false });
    expect(h.remove).not.toHaveBeenCalled();
  });
});
