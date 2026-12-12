import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCirclesState, setProviderSettings } from '../circlesService';
import { getUsedServices } from '../usedServicesRuntime';
import { setProviderSettingsForServices } from '../servicesView';

vi.mock('../circlesService', () => ({
  getCirclesState: vi.fn(),
  setProviderSettings: vi.fn(),
  getCircleRecords: vi.fn(),
  getSharedServices: vi.fn(),
  onCircleRecord: vi.fn(),
  onCirclesReady: vi.fn(),
  unwrapCirclesResult: vi.fn(),
}));
vi.mock('../usedServicesRuntime', () => ({ getUsedServices: vi.fn() }));
vi.mock('../circlesStore', () => ({ getServedServiceUsage: vi.fn() }));
vi.mock('../awayMode', () => ({ setAwayBlocker: vi.fn() }));
vi.mock('../circlesHost', () => ({
  circlesHost: () => ({ broadcast: vi.fn(), persistDebugLog: vi.fn() }),
  circlesSharing: vi.fn(),
}));

const ada = 'a'.repeat(64);
const applyProviderTrust = vi.fn();

function withProviders(providers: Record<string, { private: boolean; trusted: boolean }>) {
  const state = { providers } as unknown as ReturnType<typeof getCirclesState>;
  vi.mocked(getCirclesState).mockReturnValue(state);
  vi.mocked(setProviderSettings).mockReturnValue({ success: true, state });
}

describe('setProviderSettingsForServices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyProviderTrust.mockResolvedValue(undefined);
    vi.mocked(getUsedServices).mockReturnValue({ applyProviderTrust } as unknown as ReturnType<typeof getUsedServices>);
  });

  it('saves the setting and applies a Trusted change to the services used from that provider', async () => {
    withProviders({});
    const result = await setProviderSettingsForServices(ada, { private: false, trusted: true });
    expect(result.success).toBe(true);
    expect(setProviderSettings).toHaveBeenCalledWith(ada, { private: false, trusted: true });
    expect(applyProviderTrust).toHaveBeenCalledWith(ada);
  });

  it('touches no used service when Trusted didn’t change', async () => {
    withProviders({ [ada]: { private: false, trusted: true } });
    await setProviderSettingsForServices(ada, { private: true, trusted: true });
    expect(applyProviderTrust).not.toHaveBeenCalled();
  });

  it('says the change waits for the next start when the stack can’t take it now', async () => {
    withProviders({ [ada]: { private: false, trusted: true } });
    applyProviderTrust.mockRejectedValueOnce(new Error('An add-on install is already running.'));
    await expect(setProviderSettingsForServices(ada, { private: false, trusted: false })).resolves.toMatchObject({
      success: false,
      error: 'Saved, but your agent’s access to their workspaces changes only when Circles next start.',
    });
    expect(setProviderSettings).toHaveBeenCalled();
  });

  it('returns a refused setting as it is', async () => {
    withProviders({});
    vi.mocked(setProviderSettings).mockReturnValueOnce({ success: false, error: 'That isn’t a member’s identity.', state: getCirclesState() });
    await expect(setProviderSettingsForServices('x', { private: false, trusted: true })).resolves.toMatchObject({ success: false });
    expect(applyProviderTrust).not.toHaveBeenCalled();
  });
});
