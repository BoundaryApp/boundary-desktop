import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonId } from '../../../../shared/types/addons';

const installed = vi.fn<() => Promise<AddonId[]>>();

vi.mock('../../addons/addonComposeState', async () => ({
  ...(await (await import('./addonComposeStateStub')).addonComposeStateStub()),
  installedAddonsHere: () => installed(),
}));

import {
  currentOrSeededServices,
  getAssistantStackLifecycle,
  lifecycleTestHooks,
  seedInstalledServices,
} from '../stackLifecycle';

const names = (services: { containerName: string }[]) => services.map((s) => s.containerName);

describe('service cards and installed add-ons', () => {
  beforeEach(() => {
    installed.mockReset();
    lifecycleTestHooks.resetSnapshot();
  });

  it('starts idle with the core cards only, before any add-on read', () => {
    const idle = names(getAssistantStackLifecycle().services);
    expect(idle).toContain('boundary-hermes');
    expect(idle).not.toContain('boundary-n8n');
    expect(idle).not.toContain('boundary-lightrag');
    expect(idle).not.toContain('boundary-lightrag-neo4j');
  });

  it('seeds a card for each installed add-on’s containers', async () => {
    installed.mockResolvedValue(['n8n']);
    const seeded = names(await seedInstalledServices());
    expect(seeded).toContain('boundary-n8n');
    expect(seeded).not.toContain('boundary-lightrag');
  });

  it('adds installed add-ons’ cards to the idle cards and keeps the idle cards’ state', async () => {
    installed.mockResolvedValue(['lightrag']);
    const services = await currentOrSeededServices();
    expect(names(services)).toEqual(expect.arrayContaining(['boundary-lightrag', 'boundary-lightrag-neo4j']));
    expect(names(services)).not.toContain('boundary-n8n');
    expect(services.find((s) => s.containerName === 'boundary-hermes')?.phase).toBe('idle');
  });
});
