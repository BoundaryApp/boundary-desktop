import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CirclesSharing } from '../circlesHost';
import { testCirclesHost } from './testHost';

vi.mock('../circlesService', () => ({ fetchSharedService: vi.fn(), sharedProviderNames: vi.fn() }));
vi.mock('../circlesStore', () => ({
  getProviderSettings: vi.fn(() => ({})),
  loadUsedServices: vi.fn(async () => ({ services: [] })),
  saveUsedServices: vi.fn(),
  loadHandedOutKeys: vi.fn(async () => []),
  saveHandedOutKeys: vi.fn(),
}));

async function load() {
  vi.resetModules();
  return {
    runtime: await import('../usedServicesRuntime'),
    config: await import('../circlesHost'),
  };
}

describe('usedServicesRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('getUsedServices() does not read the configuration', async () => {
    const { runtime } = await load();
    expect(() => runtime.getUsedServices()).not.toThrow();
  });

  it('starts no listeners when the stack host has no host callbacks', async () => {
    const { runtime, config } = await load();
    const usedServiceRegistry = vi.fn(() => null);
    config.configureCircles(testCirclesHost({ sharing: { hasHostCallbacks: () => false, usedServiceRegistry } as unknown as CirclesSharing }));
    await expect(runtime.startUsedServices()).resolves.toBeUndefined();
    expect(usedServiceRegistry).not.toHaveBeenCalled();
  });

  it('sends a connection check through the provider’s gateway as the listener does, and reads its status', async () => {
    const { runtime, config } = await load();
    const service = await import('../circlesService');
    const store = await import('../circlesStore');
    const entry = { circle: 'c1', provider: 'p1', service: 'twenty.acme', slug: 's', port: 41000, tokens: { read: 'r', write: 'w' }, access: 'read' };
    vi.mocked(store.loadUsedServices).mockResolvedValue([entry] as never);
    const cancel = vi.fn(async (): Promise<void> => undefined);
    vi.mocked(service.fetchSharedService).mockResolvedValue({ status: 403, body: { cancel } } as unknown as Response);
    config.configureCircles(testCirclesHost({ sharing: { hasHostCallbacks: () => true, usedServiceRegistry: (): null => null } as unknown as CirclesSharing }));

    expect(await runtime.getUsedServices().check('c1', 'p1', 'twenty.acme', 'write')).toEqual({ route: 'listener', outcome: 'refused', status: 403 });
    const [peer, call, signal] = vi.mocked(service.fetchSharedService).mock.calls[0]!;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(peer).toEqual({ circleId: 'c1', providerId: 'p1' });
    expect(call).toMatchObject({ service: 'twenty.acme', level: 'write', method: 'POST', path: '/mcp?mode=meta' });
    expect(JSON.parse(call.body!)).toMatchObject({ method: 'initialize' });
    expect(cancel).toHaveBeenCalled();
  });
});
