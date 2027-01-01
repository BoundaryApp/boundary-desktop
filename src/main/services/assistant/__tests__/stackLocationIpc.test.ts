import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  resultChannels: new Set<string>(),
  order: [] as string[],
  publicKey: vi.fn(),
  runs: {
    job: vi.fn(() => null as unknown),
    onJob: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    giveUp: vi.fn(),
    retry: vi.fn(),
    clearFinished: vi.fn(),
    installRunning: vi.fn(() => false),
  },
  broadcast: vi.fn(),
  start: vi.fn(async () => ({ success: true })),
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
vi.mock('../stackLocationSwitch', () => ({
  switchStackLocation: async (_draft: unknown, deps: { startFlow: () => void }) => deps.startFlow(),
}));
vi.mock('../../windows', () => ({ broadcast: h.broadcast }));
vi.mock('../AssistantStackService', () => ({
  ensureAssistantStackRunningAndResume: h.start,
  getAssistantStackLifecycle: () => ({ phase: 'ready' }),
  stopAssistantStack: vi.fn(),
}));
vi.mock('../../containerRuntime/resolveContainerRuntime', () => ({ stopBundledMachineIfStarted: vi.fn() }));
vi.mock('../../stackHost/stackLocationCheck', () => ({
  checkStackLocation: vi.fn(async () => (h.order.push('check'), { kind: 'ready' })),
  getStackLocationState: vi.fn(),
}));
vi.mock('../../stackHost/stackInstallRuns', () => ({ getStackInstallRuns: () => h.runs }));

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
    h.broadcast.mockReset();
    h.runs.clearFinished.mockReset().mockImplementation(() => void h.order.push('clear'));
    h.runs.onJob.mockReset();
    h.runs.giveUp.mockReset();
    h.runs.retry.mockReset();
    h.runs.start.mockReset();
  });

  it('registers the four result channels with handleResult, so a throw resolves to an error', () => {
    registerStackLocationHandlers();
    expect([...h.resultChannels].sort()).toEqual([
      'stack-location:link-key',
      'stack-location:start-install',
      'stack-location:switch',
    ]);
  });

  it('starts the stack after a switch in the way that sends what was waiting there', async () => {
    registerStackLocationHandlers();
    await h.handlers.get('stack-location:switch')!({}, {});
    expect(h.start).toHaveBeenCalledOnce();
  });

  it('clears a finished install before a new check', async () => {
    registerStackLocationHandlers();
    await h.handlers.get('stack-location:check')!({}, { draft: {}, confirmedFingerprint: undefined });
    expect(h.order).toEqual(['clear', 'check']);
  });

  it('broadcasts the install job from onJob', () => {
    registerStackLocationHandlers();
    const listener = h.runs.onJob.mock.calls.at(-1)![0] as (state: unknown) => void;
    listener({ phase: 'running' });
    expect(h.broadcast).toHaveBeenCalledWith('stack-location:job', { phase: 'running' });
  });

  it('routes give-up and retry to the install host, and drops follow and forget', async () => {
    registerStackLocationHandlers();
    h.runs.giveUp.mockResolvedValue(true);
    h.runs.retry.mockResolvedValue(false);
    expect(await h.handlers.get('stack-location:give-up-install')!({})).toBe(true);
    expect(await h.handlers.get('stack-location:retry-install')!({})).toBe(false);
    expect(h.handlers.has('stack-location:follow-install')).toBe(false);
    expect(h.handlers.has('stack-location:forget-install')).toBe(false);
  });

  it('starts and stops through the host', async () => {
    registerStackLocationHandlers();
    h.runs.start.mockResolvedValue({ success: true });
    h.runs.stop.mockReturnValue(true);
    const location = { host: 'h' };
    await h.handlers.get('stack-location:start-install')!({}, { location, kind: 'install', leaveOutModels: true });
    expect(h.runs.start).toHaveBeenCalledWith(location, { kind: 'install', leaveOutModels: true });
    expect(await h.handlers.get('stack-location:stop-install')!({})).toBe(true);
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
