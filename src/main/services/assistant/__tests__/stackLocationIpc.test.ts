import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  resultChannels: new Set<string>(),
  order: [] as string[],
  publicKey: vi.fn(),
}));

vi.mock('electron', () => ({ dialog: { showOpenDialog: h.showOpenDialog }, BrowserWindow: { getAllWindows: (): unknown[] => [] } }));
vi.mock('../../../ipc', () => {
  const register = (channel: string, handler: (...args: unknown[]) => unknown) => h.handlers.set(channel, handler);
  return {
    handle: register,
    handleResult: (channel: string, handler: (...args: unknown[]) => unknown) => {
      h.resultChannels.add(channel);
      register(channel, handler);
    },
  };
});
vi.mock('../../windows', () => ({ broadcast: vi.fn() }));
vi.mock('../AssistantStackService', () => ({
  ensureAssistantStackRunning: vi.fn(),
  getAssistantStackLifecycle: () => ({ phase: 'ready' }),
  stopAssistantStack: vi.fn(),
}));
vi.mock('../../containerRuntime/resolveContainerRuntime', () => ({ stopBundledMachineIfStarted: vi.fn() }));
vi.mock('../../stackHost/stackLocationCheck', () => ({
  checkStackLocation: vi.fn(async () => (h.order.push('check'), { kind: 'ready' })),
  getStackLocationState: vi.fn(),
}));
vi.mock('../../stackHost/stackInstallJob', () => ({
  clearFinishedStackInstallJob: vi.fn(() => void h.order.push('clear')),
  getStackInstallJob: vi.fn(),
  setStackInstallJobListener: vi.fn(),
  startStackInstall: vi.fn(),
  stopStackInstall: vi.fn(),
}));

vi.mock('../../stackHost/link/stackLinkKey', async () => {
  const { StackLinkKeyError } = await import('../../stackHost/link/linkErrors');
  return { stackLinkPublicKey: h.publicKey, StackLinkKeyError };
});
vi.mock('node:os', async (orig) => {
  const real = await orig<typeof import('node:os')>();
  return { ...real, default: { ...real, hostname: () => "Sam's Mac" } };
});

import { StackLinkKeyError } from '../../stackHost/link/linkErrors';
import { pickStackKeyFile, registerStackLocationHandlers } from '../stackLocationIpc';

describe('stack location IPC', () => {
  beforeEach(() => {
    h.showOpenDialog.mockReset();
    h.order.length = 0;
  });

  it('registers the four result channels with handleResult, so a throw resolves to an error', () => {
    registerStackLocationHandlers();
    expect([...h.resultChannels].sort()).toEqual([
      'stack-location:follow-install',
      'stack-location:link-key',
      'stack-location:start-install',
      'stack-location:switch',
    ]);
  });

  it('clears a finished install before a new check', async () => {
    registerStackLocationHandlers();
    await h.handlers.get('stack-location:check')!({}, { draft: {}, confirmedFingerprint: undefined });
    expect(h.order).toEqual(['clear', 'check']);
  });

  it('returns null when the key picker is cancelled, and the path otherwise', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await pickStackKeyFile()).toBeNull();
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/Users/sam/.ssh/id_ed25519'] });
    expect(await pickStackKeyFile()).toBe('/Users/sam/.ssh/id_ed25519');
    expect(h.showOpenDialog.mock.calls[0][0].properties).toContain('showHiddenFiles');
  });

  it('link-key returns the public key and command', async () => {
    registerStackLocationHandlers();
    const key = 'cd'.repeat(32);
    h.publicKey.mockResolvedValue(key);
    expect(await h.handlers.get('stack-location:link-key')!({})).toEqual({
      success: true,
      publicKey: key,
      allowCommand: `~/.local/bin/sovereign-ssh-listener allow ${key} --name 'Boundary on Sam'\\''s Mac'`,
    });
  });

  it('link-key returns the keychain message', async () => {
    registerStackLocationHandlers();
    h.publicKey.mockRejectedValue(new StackLinkKeyError('The keychain is not available.'));
    expect(await h.handlers.get('stack-location:link-key')!({})).toEqual({
      success: false,
      error: 'The keychain is not available.',
    });
  });
});
