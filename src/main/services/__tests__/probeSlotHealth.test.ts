import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveredLocalLlm, LlmSlotHealth } from '../../../shared/types/onboarding';

const broadcast = vi.fn();
vi.mock('../windows', () => ({ broadcast: (...args: unknown[]) => broadcast(...args) }));

const health = new Map<string, LlmSlotHealth>();
const status = { configured: true, encryptionAvailable: true, appDefault: 'local', slots: {} };
vi.mock('../onboarding/OpenAiOnboardingStore', () => ({
  getOpenAiOnboardingStatus: async () => status,
  getSlotConnectionMaterial: async (slot: string) =>
    slot === 'local'
      ? { endpointUrl: 'http://127.0.0.1:11434/v1' }
      : slot === 'openrouter'
        ? { endpointUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-test', provider: 'openrouter' }
        : slot === 'provider:huggingface'
          ? { endpointUrl: 'https://router.huggingface.co/v1', apiKey: 'hf-key', provider: 'huggingface' }
          : null,
  getSlotHealth: (slot: string) => health.get(slot),
  setSlotHealth: (slot: string, next: LlmSlotHealth) => health.set(slot, next),
  markSlotLastSeen: vi.fn(),
}));
vi.mock('../onboarding/LocalLlmDiscovery', () => ({ discoverLocalLlms: vi.fn() }));
const listEndpointModels = vi.hoisted(() => vi.fn());
vi.mock('../onboarding/ModelListingService', () => ({ listEndpointModels }));

import { probeSlotHealth, recordLocalSlotHealth } from '../onboarding/probeSlotHealth';

const ollama: DiscoveredLocalLlm = {
  runtime: 'ollama',
  displayName: 'Ollama',
  baseUrl: 'http://127.0.0.1:11434/v1',
  models: [{ id: 'llama3:latest', loaded: true }],
};

describe('recordLocalSlotHealth', () => {
  beforeEach(() => {
    broadcast.mockClear();
    health.clear();
  });

  it('pushes the status when the local slot goes unreachable or comes back, not on repeats', async () => {
    expect(await recordLocalSlotHealth([ollama])).toMatchObject({ health: 'reachable' });
    expect(broadcast).toHaveBeenLastCalledWith('onboarding:status', status);

    await recordLocalSlotHealth([ollama]);
    expect(broadcast).toHaveBeenCalledTimes(1);

    expect(await recordLocalSlotHealth([])).toMatchObject({ health: 'unreachable' });
    expect(broadcast).toHaveBeenCalledTimes(2);
  });
});

describe('probeSlotHealth', () => {
  beforeEach(() => {
    broadcast.mockClear();
    health.clear();
    listEndpointModels.mockReset();
  });

  function listingFails(httpStatus: number | undefined, error: string) {
    listEndpointModels.mockResolvedValue({
      success: false,
      models: [],
      error,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
  }

  it('reads 401 as unauthorized and passes the error text through', async () => {
    listingFails(401, 'HTTP 401: bad key');
    expect(await probeSlotHealth('openrouter')).toMatchObject({
      success: true,
      health: 'unauthorized',
      error: 'HTTP 401: bad key',
    });
  });

  it('reads 403 as unauthorized', async () => {
    listingFails(403, 'HTTP 403: forbidden');
    expect(await probeSlotHealth('openrouter')).toMatchObject({ health: 'unauthorized' });
  });

  it('goes by the status, not a body that mentions HTTP 401', async () => {
    listingFails(500, 'HTTP 500: upstream said HTTP 401');
    expect(await probeSlotHealth('openrouter')).toMatchObject({ health: 'unreachable' });
  });

  it('reads a failure with no status as unreachable', async () => {
    listingFails(undefined, 'fetch failed');
    expect(await probeSlotHealth('openrouter')).toMatchObject({ health: 'unreachable' });
  });

  it.each([401, 403])('reads %i on a catalog slot as unauthorized and stores it', async (code) => {
    listingFails(code, `HTTP ${code}: {"error":"body text"}`);
    expect(await probeSlotHealth('provider:huggingface')).toMatchObject({
      success: true,
      health: 'unauthorized',
    });
    expect(health.get('provider:huggingface')).toBe('unauthorized');
  });

  it('reads 402 on a catalog slot as unreachable, the generic non-ok health', async () => {
    listingFails(402, 'HTTP 402: {"error":"body text"}');
    expect(await probeSlotHealth('provider:huggingface')).toMatchObject({ health: 'unreachable' });
  });
});
