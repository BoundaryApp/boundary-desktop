import os from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSlotLlmConnection } from '../../onboarding/OpenAiOnboardingStore';
import { mintMemberKeys, revokeMemberKeys } from '../../addons/twentyMemberKeys';
import { twentyPort } from '../../addons/twentySignIn';
import { tryResolveAssistantRoot } from '../../assistant/resolveAssistantRoot';
import { resolveAssistantStackHome } from '../../assistant/assistantPaths';
import { folderFacts, refuseCodingGrantReason } from '../../assistant/coding/codingGrantRules';
import { getStackEndpoints, stackFilesAt } from '../../stackHost/activeStack';
import { hasStackCapability, requireStackCapability } from '../../stackHost/capabilities';
import { checkAgentRequest, readLimitedBody } from '../../hostBridge/requestGuard';
import { localServiceUpstream } from '../../../../../packages/circles/src/main/sharedServices';
import { APP_NAME } from '../../../../shared/buildIdentity';
import type { TwentyWorkspace } from '../../../../shared/types/addons';
import { listTwentyWorkspaces, readTwentyWorkspaceKeys } from '../../addons/twentyWorkspaces';
import { handle, handleResult, sendEvent } from '../../../host/ipc';
import { getDebugLogPath, persistDebugLog } from '../../../host/log';
import { stopUtilityProcess } from '../../../host/processes';
import { encryptToBase64, isOsEncryptionAvailable, tryDecryptFromBase64 } from '../../../host/storage';
import { broadcast, pickSavePath, showWindowNotification } from '../../../host/windows';
import { circlesHost } from '../../../../../packages/circles/src/main/circlesHost';
import { boundaryCircleSharing, configureCircleSharing, hostedServiceUpstream } from '../circleSharing';

vi.mock('electron', () => ({ app: { getPath: () => '/user-data' } }));
vi.mock('../../onboarding/OpenAiOnboardingStore', () => ({ getSlotLlmConnection: vi.fn() }));
vi.mock('../../addons/twentyMemberKeys', async (importActual) => ({
  ...(await importActual<typeof import('../../addons/twentyMemberKeys')>()),
  mintMemberKeys: vi.fn(),
  revokeMemberKeys: vi.fn(),
}));
vi.mock('../../addons/twentySignIn', () => ({ twentyPort: vi.fn() }));
vi.mock('../../addons/twentyWorkspaces', () => ({
  listTwentyWorkspaces: vi.fn(async () => []),
  readTwentyWorkspaceKeys: vi.fn(),
  removeTwentyWorkspace: vi.fn(),
  setTwentyWorkspaceUrl: vi.fn(),
  twentySlugFree: vi.fn(),
  writeTwentyWorkspace: vi.fn(),
}));
vi.mock('../../addons/addonLock', () => ({ runExclusive: vi.fn() }));
vi.mock('../../addons/pendingRestart', () => ({ addPendingChange: vi.fn() }));
vi.mock('../../assistant/resolveAssistantRoot', () => ({ tryResolveAssistantRoot: vi.fn() }));
vi.mock('../../assistant/assistantPaths', () => ({ resolveAssistantStackHome: vi.fn(() => '/stack-home') }));
vi.mock('../../assistant/coding/codingGrantRules', () => ({
  folderFacts: vi.fn(() => ({ isDirectory: true, isGit: false })),
  refuseCodingGrantReason: vi.fn(() => null),
}));
vi.mock('../../stackHost/activeStack', () => ({ getStackEndpoints: vi.fn(), stackFilesAt: vi.fn((root: string) => ({ root })) }));
vi.mock('../../stackHost/capabilities', () => ({ hasStackCapability: vi.fn(() => true), requireStackCapability: vi.fn() }));

const hosted = (overrides: Partial<TwentyWorkspace> = {}): TwentyWorkspace => ({
  slug: 'acme',
  local: false,
  url: 'https://crm.example.com',
  workspaceUrl: '',
  access: 'read',
  skippedReason: null,
  hasReadKey: true,
  hasWriteKey: true,
  ...overrides,
});

describe('hostedServiceUpstream (ADR 0072 §2)', () => {
  it('is the workspace’s URL with /mcp, however the URL was stored', () => {
    for (const url of [
      'https://crm.example.com',
      'https://crm.example.com/',
      'https://crm.example.com/mcp',
      'https://crm.example.com/mcp?mode=meta',
      'https://crm.example.com/?x=1#top',
    ]) {
      expect(hostedServiceUpstream('twenty.acme', [hosted({ url })])).toEqual({ mcpUrl: 'https://crm.example.com/mcp' });
    }
  });

  it('is null for this Mac’s Twenty, an unknown slug, another add-on, or a workspace the stack skips', () => {
    expect(hostedServiceUpstream('twenty.main', [hosted({ slug: 'main', local: true, url: 'http://twenty-server:3000' })])).toBeNull();
    expect(hostedServiceUpstream('twenty.other', [hosted()])).toBeNull();
    expect(hostedServiceUpstream('actual.acme', [hosted()])).toBeNull();
    expect(hostedServiceUpstream('twenty.acme', [hosted({ skippedReason: 'access must be read or write' })])).toBeNull();
  });

  it('never shares on a Circle’s workspace or a URL that isn’t http or https', () => {
    expect(hostedServiceUpstream('twenty.acme', [hosted({ url: 'http://host.docker.internal:41234' })])).toBeNull();
    expect(hostedServiceUpstream('twenty.acme', [hosted({ url: 'file:///etc/passwd' })])).toBeNull();
    expect(hostedServiceUpstream('twenty.acme', [hosted({ url: 'not a url' })])).toBeNull();
  });
});

const endpoints = { portUrl: (port: number) => `http://127.0.0.1:${port}` };

describe("Boundary's Circles sharing pieces", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getStackEndpoints).mockReturnValue(endpoints as unknown as ReturnType<typeof getStackEndpoints>);
    vi.mocked(twentyPort).mockResolvedValue(3000);
  });

  it('shares the local model slot', async () => {
    const local = { endpointUrl: 'http://127.0.0.1:1234/v1', modelId: 'qwen3-8b' };
    vi.mocked(getSlotLlmConnection).mockResolvedValue(local as Awaited<ReturnType<typeof getSlotLlmConnection>>);
    await expect(boundaryCircleSharing().localModel()).resolves.toBe(local);
    expect(getSlotLlmConnection).toHaveBeenCalledWith('local');
  });

  describe('without the agent stack on this Mac', () => {
    beforeEach(() => {
      vi.mocked(tryResolveAssistantRoot).mockReturnValue({ root: null });
    });

    it('refuses to mint or revoke keys with no-login', async () => {
      const { services } = boundaryCircleSharing();
      await expect(services.mintKeys('Ada', 'read')).rejects.toMatchObject({
        name: 'TwentyKeyError',
        reason: 'no-login',
        message: 'The agent stack isn’t on this Mac.',
      });
      await expect(services.revokeKeys(['k1'])).rejects.toMatchObject({ reason: 'no-login' });
      expect(mintMemberKeys).not.toHaveBeenCalled();
      expect(revokeMemberKeys).not.toHaveBeenCalled();
    });

    it('gives the upstream no Twenty URL', async () => {
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.main')).resolves.toEqual(
        localServiceUpstream('twenty.main', null)
      );
    });

    it('has no workspace store', () => {
      expect(boundaryCircleSharing().workspaces()).toBeNull();
    });
  });

  describe('with the agent stack at /stack', () => {
    beforeEach(() => {
      vi.mocked(tryResolveAssistantRoot).mockReturnValue({ root: '/stack' });
    });

    it("mints keys against this Mac's Twenty", async () => {
      await boundaryCircleSharing().services.mintKeys('Ada', 'write');
      expect(stackFilesAt).toHaveBeenCalledWith('/stack');
      expect(mintMemberKeys).toHaveBeenCalledWith({ root: '/stack', port: 3000, endpoints }, 'Ada', 'write');
    });

    it("points the upstream at this Mac's Twenty", async () => {
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.main')).resolves.toEqual(
        localServiceUpstream('twenty.main', 'http://127.0.0.1:3000')
      );
    });

    it('points a hosted workspace’s upstream at its URL', async () => {
      vi.mocked(listTwentyWorkspaces).mockResolvedValue([hosted()]);
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.acme')).resolves.toEqual({
        mcpUrl: 'https://crm.example.com/mcp',
      });
    });

    it('gives a hosted workspace’s own keys by level, and none for this Mac’s Twenty', async () => {
      vi.mocked(listTwentyWorkspaces).mockResolvedValue([hosted()]);
      vi.mocked(readTwentyWorkspaceKeys).mockResolvedValue({ ro: 'ro', rw: null });
      await expect(boundaryCircleSharing().services.instanceKeys('twenty.acme')).resolves.toEqual({ read: 'ro' });
      expect(readTwentyWorkspaceKeys).toHaveBeenCalledWith({ root: '/stack' }, 'acme');
      await expect(boundaryCircleSharing().services.instanceKeys('twenty.main')).resolves.toBeNull();
    });

    it('has a workspace store', () => {
      expect(boundaryCircleSharing().workspaces()).not.toBeNull();
    });
  });

  it("refuses the home folder and Boundary's data folders", () => {
    boundaryCircleSharing().folders.refuseMessage('/x');
    expect(refuseCodingGrantReason).toHaveBeenCalledWith('/x', {
      home: os.homedir(),
      boundaryDataPaths: ['/user-data', resolveAssistantStackHome()],
    });
    expect(boundaryCircleSharing().folders.facts('/x')).toEqual({ isDirectory: true, isGit: false });
    expect(folderFacts).toHaveBeenCalledWith('/x');
  });

  it('asks the stack host about host callbacks', () => {
    const sharing = boundaryCircleSharing();
    vi.mocked(hasStackCapability).mockReturnValue(false);
    expect(sharing.hasHostCallbacks()).toBe(false);
    expect(hasStackCapability).toHaveBeenCalledWith('hostCallbacks');
    sharing.requireHostCallbacks();
    expect(requireStackCapability).toHaveBeenCalledWith('hostCallbacks');
  });

  it("uses the host bridge's agent request guard", () => {
    const { agentGuard } = boundaryCircleSharing();
    expect(agentGuard.check).toBe(checkAgentRequest);
    expect(agentGuard.readBody).toBe(readLimitedBody);
  });

  it('words a refused folder for the person sharing it', () => {
    const { folders } = boundaryCircleSharing();
    vi.mocked(refuseCodingGrantReason).mockReturnValueOnce(null);
    expect(folders.refuseMessage('/x')).toBeNull();
    vi.mocked(refuseCodingGrantReason).mockReturnValueOnce('missing');
    expect(folders.refuseMessage('/x')).toBeNull();
    vi.mocked(refuseCodingGrantReason).mockReturnValueOnce('home');
    expect(folders.refuseMessage('/x')).toBe('Your home folder is too broad to share. Choose a folder inside it.');
    vi.mocked(refuseCodingGrantReason).mockReturnValueOnce('boundary-data');
    expect(folders.refuseMessage('/x')).toBe(`That folder holds ${APP_NAME}’s own data, which stays on this Mac.`);
    vi.mocked(refuseCodingGrantReason).mockReturnValueOnce('contains-boundary-data');
    expect(folders.refuseMessage('/x')).toBe(`That folder holds ${APP_NAME}’s own data, which stays on this Mac.`);
  });
});

describe('configureCircleSharing', () => {
  it("gives Circles the app's host", () => {
    configureCircleSharing();
    const host = circlesHost();
    expect(host.appName).toBe(APP_NAME);
    expect(host.handle).toBe(handle);
    expect(host.handleResult).toBe(handleResult);
    expect(host.sendEvent).toBe(sendEvent);
    expect(host.broadcast).toBe(broadcast);
    expect(host.persistDebugLog).toBe(persistDebugLog);
    expect(host.getDebugLogPath).toBe(getDebugLogPath);
    expect(host.showWindowNotification).toBe(showWindowNotification);
    expect(host.pickSavePath).toBe(pickSavePath);
    expect(host.isOsEncryptionAvailable).toBe(isOsEncryptionAvailable);
    expect(host.encryptToBase64).toBe(encryptToBase64);
    expect(host.tryDecryptFromBase64).toBe(tryDecryptFromBase64);
    expect(host.stopUtilityProcess).toBe(stopUtilityProcess);
    expect(host.sharing.agentGuard.check).toBe(checkAgentRequest);
  });
});
