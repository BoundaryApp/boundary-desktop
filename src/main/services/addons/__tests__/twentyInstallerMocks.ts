import { vi } from 'vitest';
import type { AddonId } from '../../../../shared/types/addons';

/**
 * The module mocks the Twenty installer tests (and addonRouter.test.ts) share. They live apart
 * from twentyInstallerFakes.ts because a `vi.mock` factory imports this file while the module
 * under test loads, and twentyInstallerFakes.ts imports the add-on host, which imports the
 * modules being mocked: a factory that imported it would wait on itself.
 *
 *   vi.mock('../../assistant/AssistantStackStore', async () => (await import('./twentyInstallerMocks')).storeMock());
 */

/** The stack store's pending-change list, which `pendingRestart` reads and writes. */
export const pending = { list: [] as string[] };

export const assistantStackServiceMock = () => ({
  getAssistantStackAccess: vi.fn(),
  reloadHermesForAddons: vi.fn(),
});

export const storeMock = () => ({
  getInstalledAddons: (): AddonId[] => [],
  setAddonInstalled: vi.fn(),
  getPendingAddonChanges: () => pending.list,
  setPendingAddonChanges: (_root: string, list: string[]) => {
    pending.list = list;
  },
});

export const resolveAssistantRootMock = () => ({ tryResolveAssistantRoot: () => ({ root: '/stacks/test' }) });

export const localStackModeMock = () => ({ isLocalAssistantStackMode: vi.fn(() => false) });

export const addonHostFactsMock = () => ({ readAddonHostFacts: vi.fn() });
