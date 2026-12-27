import os from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSlotLlmConnection } from '../../onboarding/OpenAiOnboardingStore';
import {
  connectEndpointInstance,
  disconnectInstance,
  listAddonInstances,
  readInstanceSecret,
  setInstanceTrust,
  shareForwardRules,
  shareHandsOut,
  type AddonInstance,
} from '../../addons/addonInstances';
import { reloadHermesForAddons } from '../../assistant/stackRecreate';
import { endpointUsable, readShareableAddons, type ShareableAddon } from '../../addons/addonShare';
import { checkOwnerLogin, createMemberKey, CrmKeyError, ownerStdinAvailable, revokeMemberKey } from '../../addons/crmKeys';
import { isRemoteStackLocation } from '../../stackHost/stackHostLocation';
import type { StackFiles } from '../../stackHost/types';
import { createHostedOwnerLogins, hostedOwnerLogins, type HostedOwnerLogins, type StoredOwnerLogin } from '../hostedOwnerLogins';
import { getAssistantStackAccess } from '../../assistant/stackAccess';
import { tryResolveAssistantRoot } from '../../assistant/resolveAssistantRoot';
import { resolveAssistantStackHome } from '../../assistant/assistantPaths';
import { folderFacts, refuseCodingGrantReason } from '../../assistant/coding/codingGrantRules';
import { getStackEndpoints } from '../../stackHost/activeStack';
import { hasStackCapability, requireStackCapability } from '../../stackHost/capabilities';
import { checkAgentRequest, readLimitedBody } from '../../hostBridge/requestGuard';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { handle, handleResult, sendEvent } from '../../../host/ipc';
import { getDebugLogPath, persistDebugLog } from '../../../host/log';
import { stopUtilityProcess } from '../../../host/processes';
import { encryptToBase64, isOsEncryptionAvailable, tryDecryptFromBase64 } from '../../../host/storage';
import { broadcast, pickSavePath, showWindowNotification } from '../../../host/windows';
import { circlesHost } from '../../../../../packages/circles/src/main/circlesHost';
import { addonAccessChanged, boundaryCircleSharing, configureCircleSharing, instanceUpstream } from '../circleSharing';
import { sharedServiceGrants } from '@boundary/circles/main';
import { instanceAccessChanged } from '../../addons/accessChanges';
import { syncTwentyWorkspaceIdentity } from '../../addons/twentyWorkspaceIdentity';
import { THIS_HOST } from '../../../thisHost';

vi.mock('electron', () => ({ app: { getPath: () => '/user-data' } }));
const actualBudgets = vi.hoisted(() => ({
  shareable: vi.fn(async (): Promise<Array<{ service: string; name: string }>> => []),
  upstream: vi.fn(),
  keys: vi.fn(),
  prepare: vi.fn(),
  afterChange: vi.fn(),
  accessChanged: vi.fn(),
}));
vi.mock('@boundary/circles/main', async (importActual) => ({
  ...(await importActual<typeof import('@boundary/circles/main')>()),
  sharedServiceGrants: vi.fn(async () => []),
}));
vi.mock('../listenerSharing', () => ({ createListenerSharing: () => actualBudgets }));
const shareableAddons = vi.hoisted(() => ({ list: [] as ShareableAddon[] }));
vi.mock('../../addons/addonShare', () => ({ readShareableAddons: vi.fn(async () => shareableAddons.list), endpointUsable: vi.fn(async () => true) }));
vi.mock('../../addons/actualRuntime', () => ({ getActualService: vi.fn() }));
vi.mock('../../addons/actualAddon', () => ({ readActualFlags: vi.fn() }));
vi.mock('../../onboarding/OpenAiOnboardingStore', () => ({ getSlotLlmConnection: vi.fn() }));
vi.mock('../../addons/twentyWorkspaceIdentity', async (importActual) => ({
  ...(await importActual<typeof import('../../addons/twentyWorkspaceIdentity')>()),
  syncTwentyWorkspaceIdentity: vi.fn(async () => 'skipped'),
}));
vi.mock('../../addons/crmKeys', async (importActual) => {
  const actual = await importActual<typeof import('../../addons/crmKeys')>();
  const mocked = {
    ...actual,
    checkOwnerLogin: vi.fn(),
    ownerStdinAvailable: vi.fn(async (_files: StackFiles) => true),
    keyJsonLinesAvailable: vi.fn(async (_files: StackFiles) => true),
    createMemberKey: vi.fn(),
    revokeMemberKey: vi.fn(),
  };
  // The real rule, over the mocked checks the tests set.
  const ownerLoginTransport: typeof actual.ownerLoginTransport = async (files, remote) => {
    const ownerStdin = await mocked.ownerStdinAvailable(files);
    if (!ownerStdin && remote) throw new Error(actual.REMOTE_OWNER_LOGIN_TEXT);
    return { ownerStdin, jsonLines: await mocked.keyJsonLinesAvailable(files) };
  };
  return { ...mocked, ownerLoginTransport };
});
vi.mock('../../../host/log', () => ({ persistDebugLog: vi.fn(), getDebugLogPath: vi.fn() }));
vi.mock('../../stackHost/stackHostLocation', () => ({ isRemoteStackLocation: vi.fn(() => false) }));
vi.mock('../hostedOwnerLogins', async (importActual) => ({
  ...(await importActual<typeof import('../hostedOwnerLogins')>()),
  hostedOwnerLogins: vi.fn(),
}));

/** Sign-ins kept in memory, "encrypted" by a prefix, as the real store keeps them. */
function memoryLogins(initial: Record<string, StoredOwnerLogin> = {}): { logins: HostedOwnerLogins; stored: () => Record<string, StoredOwnerLogin> } {
  let stored = structuredClone(initial);
  const logins = createHostedOwnerLogins({
    read: () => stored,
    write: (next) => {
      stored = next;
    },
    available: async () => true,
    encrypt: async (value) => `enc:${value}`,
    decrypt: async (value) => (value.startsWith('enc:') ? value.slice(4) : null),
  });
  return { logins, stored: () => stored };
}

const OWNER = { email: 'owner@example.com', password: 'owner-password-xyz' };
/** The add-ons stack v0.3.21's `list --json` can share, as readShareableAddons reads them. */
const FORWARD_POST = { methods: ['POST' as const], path: '', query: [] as string[], headers: { request: [] as string[], response: [] as string[] } };
const keyCommands = (script: string) => ({
  create: [script, 'key', 'create', '--json'],
  revoke: [script, 'key', 'revoke', '--json'],
  list: [script, 'key', 'list', '--json'],
});
const TWENTY_ADDON: ShareableAddon = {
  id: 'twenty',
  entryName: 'crm-{slug}',
  levels: ['read', 'write'],
  forward: { ...FORWARD_POST, query: ['mode'] },
  handout: true,
  keys: 'member',
  memberKeys: keyCommands('scripts/crm.sh'),
  listens: false,
};
const ACTUAL_ADDON: ShareableAddon = {
  id: 'actual',
  entryName: 'budget-{slug}',
  levels: ['read', 'write'],
  forward: { methods: ['POST', 'GET', 'DELETE'], path: '', query: [], headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] } },
  handout: false,
  keys: 'instance',
  memberKeys: null,
  listens: true,
};
const VIKUNJA_ADDON: ShareableAddon = {
  id: 'vikunja',
  entryName: 'todos-{slug}',
  levels: ['read', 'write'],
  forward: FORWARD_POST,
  handout: true,
  keys: 'member',
  memberKeys: keyCommands('scripts/todo.sh'),
  listens: false,
};
const keptLogin = (refused = false): StoredOwnerLogin => ({ login: `enc:${JSON.stringify(OWNER)}`, ...(refused ? { refused } : {}) });
vi.mock('../../addons/addonInstances', () => ({
  connectEndpointInstance: vi.fn(),
  disconnectInstance: vi.fn(),
  listAddonInstances: vi.fn(async () => []),
  readInstanceSecret: vi.fn(),
  setInstanceTrust: vi.fn(),
  shareHandsOut: vi.fn(async () => true),
  shareForwardRules: vi.fn(async () => null),
  SHARE_WRITE_BIND: { default: 'rw', browser: 'rw', 'api-server': 'ro' },
}));
vi.mock('../../assistant/stackRecreate', () => ({ reloadHermesForAddons: vi.fn(async () => ({ success: true })) }));
vi.mock('../../assistant/stackAccess', () => ({ getAssistantStackAccess: vi.fn() }));
vi.mock('../../addons/addonLock', () => ({ runExclusive: vi.fn() }));
vi.mock('../../assistant/resolveAssistantRoot', () => ({ tryResolveAssistantRoot: vi.fn() }));
vi.mock('../../assistant/assistantPaths', () => ({ resolveAssistantStackHome: vi.fn(() => '/stack-home') }));
vi.mock('../../assistant/coding/codingGrantRules', () => ({
  folderFacts: vi.fn(() => ({ isDirectory: true, isGit: false })),
  refuseCodingGrantReason: vi.fn(() => null),
}));
vi.mock('../../stackHost/activeStack', () => ({ getStackEndpoints: vi.fn(), getStackFiles: vi.fn(() => ({})) }));
vi.mock('../../stackHost/capabilities', () => ({ hasStackCapability: vi.fn(() => true), requireStackCapability: vi.fn() }));

const instance = (overrides: Partial<AddonInstance> = {}): AddonInstance => ({
  slug: 'acme',
  on: true,
  access: 'read',
  trust: 'trusted',
  url: 'https://crm.example.com/mcp?mode=meta',
  urls: { ro: 'https://crm.example.com/mcp?mode=meta', rw: 'https://crm.example.com/mcp?mode=meta' },
  levels: { ro: true, rw: true },
  endpoint: false,
  ...overrides,
});

const portUrl = (port: number) => `http://127.0.0.1:${port}`;

describe('instanceUpstream (ADR 0072 §2)', () => {
  it('is the instance’s URL with /mcp and no query, however it was stored', () => {
    for (const url of [
      'https://crm.example.com',
      'https://crm.example.com/',
      'https://crm.example.com/mcp',
      'https://crm.example.com/mcp?mode=meta',
      'https://crm.example.com/?x=1#top',
    ]) {
      expect(instanceUpstream(instance({ url }), portUrl)).toEqual({ mcpUrl: 'https://crm.example.com/mcp' });
    }
  });

  it('reaches a URL on the stack host’s loopback through the stack endpoints', () => {
    const remote = (port: number) => `http://localhost:${port + 10000}`;
    expect(instanceUpstream(instance({ slug: 'main', url: 'http://127.0.0.1:3000/mcp?mode=meta' }), remote)).toEqual({
      mcpUrl: 'http://localhost:13000/mcp',
    });
  });

  it('is null with no URL, for a Circle’s workspace, or for a URL that isn’t http or https', () => {
    expect(instanceUpstream(null, portUrl)).toBeNull();
    expect(instanceUpstream(instance({ url: null }), portUrl)).toBeNull();
    expect(instanceUpstream(instance({ endpoint: true, url: 'http://127.0.0.1:41234?mode=meta' }), portUrl)).toBeNull();
    expect(instanceUpstream(instance({ url: 'http://host.docker.internal:41234' }), portUrl)).toBeNull();
    expect(instanceUpstream(instance({ url: 'file:///etc/passwd' }), portUrl)).toBeNull();
    expect(instanceUpstream(instance({ url: 'not a url' }), portUrl)).toBeNull();
  });
});

const endpoints = { portUrl: (port: number) => `http://127.0.0.1:${port}` };

const runScript = vi.fn();

describe("Boundary's Circles sharing pieces", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getStackEndpoints).mockReturnValue(endpoints as unknown as ReturnType<typeof getStackEndpoints>);
    vi.mocked(getAssistantStackAccess).mockReturnValue({
      runScript,
      scriptEnv: async () => ({ PATH: '/usr/bin' }),
    } as unknown as ReturnType<typeof getAssistantStackAccess>);
    vi.mocked(listAddonInstances).mockResolvedValue([]);
    vi.mocked(isRemoteStackLocation).mockReturnValue(false);
    vi.mocked(ownerStdinAvailable).mockResolvedValue(true);
    vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins().logins);
    shareableAddons.list = [TWENTY_ADDON, ACTUAL_ADDON];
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

    it('refuses to mint or revoke keys with no_stack', async () => {
      const { services } = boundaryCircleSharing();
      await expect(services.mintKeys('twenty.main', 'Ada', 'read')).rejects.toMatchObject({
        name: 'CrmKeyError',
        reason: 'no_stack',
        message: `The agent stack isn’t on ${THIS_HOST}.`,
      });
      await expect(services.revokeKeys('twenty.main', ['k1'])).rejects.toMatchObject({ reason: 'no_stack' });
      expect(createMemberKey).not.toHaveBeenCalled();
      expect(revokeMemberKey).not.toHaveBeenCalled();
    });

    it('refuses another add-on’s keys with no_stack, never through Twenty’s keys', async () => {
      const { services } = boundaryCircleSharing();
      await expect(services.mintKeys('vikunja.main', 'Ada', 'read')).rejects.toMatchObject({ name: 'MemberKeyError', reason: 'no_stack' });
      await expect(services.revokeKeys('vikunja.main', ['11'])).rejects.toMatchObject({ name: 'MemberKeyError', reason: 'no_stack' });
      expect(createMemberKey).not.toHaveBeenCalled();
      expect(revokeMemberKey).not.toHaveBeenCalled();
    });

    it('has no upstream and offers only this Mac’s Twenty', async () => {
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.main')).resolves.toBeNull();
      await expect(boundaryCircleSharing().services.shareable()).resolves.toEqual([{ service: 'twenty.main', name: 'Twenty' }]);
      expect(listAddonInstances).not.toHaveBeenCalled();
    });

    it('has no registry for used services', () => {
      expect(boundaryCircleSharing().usedServiceRegistry()).toBeNull();
    });
  });

  describe('with the agent stack at /stack', () => {
    const stackScripts = expect.objectContaining({ env: { PATH: '/usr/bin' } });

    beforeEach(() => {
      vi.mocked(tryResolveAssistantRoot).mockReturnValue({ root: '/stack' });
    });

    it("mints a read and a write key on this Mac's Twenty for a write grant", async () => {
      vi.mocked(createMemberKey)
        .mockResolvedValueOnce({ id: 'r1', token: 'read-token' })
        .mockResolvedValueOnce({ id: 'w1', token: 'write-token' });
      await expect(boundaryCircleSharing().services.mintKeys('twenty.main', 'Ada · Team', 'write')).resolves.toEqual({
        read: { id: 'r1', token: 'read-token' },
        write: { id: 'w1', token: 'write-token' },
      });
      expect(createMemberKey).toHaveBeenNthCalledWith(1, stackScripts, { jsonLines: true, name: 'Ada · Team', access: 'read' });
      expect(createMemberKey).toHaveBeenNthCalledWith(2, stackScripts, { jsonLines: true, name: 'Ada · Team', access: 'write' });
    });

    it('mints only a read key for a read grant', async () => {
      vi.mocked(createMemberKey).mockResolvedValueOnce({ id: 'r1', token: 'read-token' });
      await expect(boundaryCircleSharing().services.mintKeys('twenty.main', 'Ada', 'read')).resolves.toEqual({ read: { id: 'r1', token: 'read-token' } });
      expect(createMemberKey).toHaveBeenCalledTimes(1);
    });

    it('revokes the read key when the write key fails', async () => {
      vi.mocked(createMemberKey).mockResolvedValueOnce({ id: 'r1', token: 'read-token' }).mockRejectedValueOnce(new CrmKeyError('no_role'));
      vi.mocked(revokeMemberKey).mockResolvedValue(undefined);
      await expect(boundaryCircleSharing().services.mintKeys('twenty.main', 'Ada', 'write')).rejects.toMatchObject({ reason: 'no_role' });
      expect(revokeMemberKey).toHaveBeenCalledWith(stackScripts, { jsonLines: true, id: 'r1' });
    });

    it('revokes each key by id, counting one Twenty no longer has as revoked', async () => {
      vi.mocked(revokeMemberKey).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new CrmKeyError('not_found'));
      await boundaryCircleSharing().services.revokeKeys('twenty.main', ['k1', 'k2']);
      expect(revokeMemberKey).toHaveBeenCalledWith(stackScripts, { jsonLines: true, id: 'k1' });
      expect(revokeMemberKey).toHaveBeenCalledWith(stackScripts, { jsonLines: true, id: 'k2' });
      vi.mocked(revokeMemberKey).mockRejectedValueOnce(new CrmKeyError('local_off'));
      await expect(boundaryCircleSharing().services.revokeKeys('twenty.main', ['k3'])).rejects.toMatchObject({ reason: 'local_off' });
    });

    it("points this Mac's Twenty's upstream at the URL the stack reports", async () => {
      vi.mocked(listAddonInstances).mockResolvedValue([instance({ slug: 'main', url: 'http://127.0.0.1:3000/mcp?mode=meta' })]);
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.main')).resolves.toEqual({ mcpUrl: 'http://127.0.0.1:3000/mcp' });
      expect(listAddonInstances).toHaveBeenCalledWith(stackScripts, 'twenty');
    });

    it('points a hosted workspace’s upstream at its URL', async () => {
      vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.acme')).resolves.toEqual({
        mcpUrl: 'https://crm.example.com/mcp',
      });
    });

    it('gives the gateway Twenty’s forward rules from its manifest', async () => {
      vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
      vi.mocked(shareForwardRules).mockResolvedValueOnce({
        methods: ['POST'],
        path: '',
        query: ['mode'],
        headers: { request: ['X-Trace'], response: [] },
      });
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.acme')).resolves.toEqual({
        mcpUrl: 'https://crm.example.com/mcp',
        forward: { methods: ['POST'], path: '', query: ['mode'], headers: { request: ['x-trace'], response: [] } },
      });
      expect(shareForwardRules).toHaveBeenCalledWith(stackScripts, 'twenty');
    });

    it('leaves the rules out, so the gateway uses Twenty’s built-in ones, when the manifest’s are unreadable or invalid', async () => {
      vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
      vi.mocked(shareForwardRules).mockRejectedValueOnce(new Error('addon.sh list exited with code 1'));
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.acme')).resolves.toEqual({ mcpUrl: 'https://crm.example.com/mcp' });
      vi.mocked(shareForwardRules).mockResolvedValueOnce({ methods: ['GET'] });
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.acme')).resolves.toEqual({ mcpUrl: 'https://crm.example.com/mcp' });
    });

    it('has no upstream when the stack can’t list instances', async () => {
      vi.mocked(listAddonInstances).mockRejectedValue(new Error('addon.sh instances twenty exited with code 1'));
      await expect(boundaryCircleSharing().services.upstreamFor('twenty.main')).resolves.toBeNull();
    });

    it('gives a hosted workspace’s own keys for the levels it has, and none for this Mac’s Twenty', async () => {
      vi.mocked(listAddonInstances).mockResolvedValue([instance({ levels: { ro: true, rw: false } })]);
      vi.mocked(readInstanceSecret).mockResolvedValue('ro-key');
      await expect(boundaryCircleSharing().services.instanceKeys('twenty.acme')).resolves.toEqual({ read: 'ro-key' });
      expect(readInstanceSecret).toHaveBeenCalledTimes(1);
      expect(readInstanceSecret).toHaveBeenCalledWith(stackScripts, 'twenty', 'acme', 'ro');
      await expect(boundaryCircleSharing().services.instanceKeys('twenty.main')).resolves.toBeNull();
    });

    it('routes an Actual budget’s upstream, keys and readying to Actual’s sharing, and only Actual changes to its follow-up', async () => {
      const { services } = boundaryCircleSharing();
      actualBudgets.upstream.mockResolvedValue({ mcpUrl: 'http://127.0.0.1:5007/home/mcp', writeMcpUrl: null });
      actualBudgets.keys.mockResolvedValue({ read: 'token-ro' });
      await expect(services.upstreamFor('actual.home')).resolves.toEqual({ mcpUrl: 'http://127.0.0.1:5007/home/mcp', writeMcpUrl: null });
      await expect(services.instanceKeys('actual.home')).resolves.toEqual({ read: 'token-ro' });
      await services.prepare!('actual.home', ['read', 'write']);
      await services.prepare!('twenty.acme', ['read']);
      expect(actualBudgets.upstream).toHaveBeenCalledWith('home');
      expect(actualBudgets.keys).toHaveBeenCalledWith('home');
      expect(actualBudgets.prepare).toHaveBeenCalledTimes(1);
      expect(actualBudgets.prepare).toHaveBeenCalledWith('home', ['read', 'write']);
      const grants = [{ service: 'twenty.acme', level: 'read' as const }];
      await services.afterChange!(['twenty.acme'], grants);
      expect(actualBudgets.afterChange).not.toHaveBeenCalled();
      await services.afterChange!(['actual.home'], grants);
      expect(actualBudgets.afterChange).toHaveBeenCalledWith(grants);
      // A sync's tidy-up names nothing changed; Actual checks for leftovers then too.
      await services.afterChange!([], grants);
      expect(actualBudgets.afterChange).toHaveBeenCalledTimes(2);
      expect(listAddonInstances).not.toHaveBeenCalled();
    });

    it('still turns Actual’s listeners off after a change when the add-on list can’t be read', async () => {
      vi.mocked(readShareableAddons).mockRejectedValue(new Error('addon.sh list --json timed out'));
      const grants: Array<{ service: string; level: 'read' | 'write' }> = [];
      try {
        await boundaryCircleSharing().services.afterChange!(['actual.home'], grants);
        await boundaryCircleSharing().services.afterChange!([], grants);
      } finally {
        vi.mocked(readShareableAddons).mockImplementation(async () => shareableAddons.list);
      }
      expect(actualBudgets.afterChange).toHaveBeenCalledTimes(2);
      expect(actualBudgets.afterChange).toHaveBeenCalledWith(grants);
    });

    it('readies an Actual budget again after its own access changes, with every grant, and logs a failure instead of throwing', async () => {
      shareableAddons.list = [TWENTY_ADDON, ACTUAL_ADDON];
      const grants = [{ service: 'actual.home', level: 'write' as const }];
      vi.mocked(sharedServiceGrants).mockResolvedValue(grants);
      await addonAccessChanged('actual', 'home');
      expect(actualBudgets.accessChanged).toHaveBeenCalledWith('home', grants);
      actualBudgets.accessChanged.mockRejectedValueOnce(new Error('Turn Actual on before you share a budget.'));
      await expect(addonAccessChanged('actual', 'home')).resolves.toBeUndefined();
      expect(persistDebugLog).toHaveBeenCalledWith('circles', 'readying after access change failed', { addon: 'actual', slug: 'home', error: 'Error' });
      // An add-on without listeners has nothing to ready.
      actualBudgets.accessChanged.mockClear();
      await addonAccessChanged('twenty', 'main');
      expect(actualBudgets.accessChanged).not.toHaveBeenCalled();
    });

    it('offers Actual’s budgets after Twenty’s workspaces', async () => {
      actualBudgets.shareable.mockResolvedValue([{ service: 'actual.home', name: 'Actual (home)' }]);
      await expect(boundaryCircleSharing().services.shareable()).resolves.toEqual([
        { service: 'twenty.main', name: 'Twenty' },
        { service: 'actual.home', name: 'Actual (home)' },
      ]);
      actualBudgets.shareable.mockResolvedValue([]);
    });

    it('offers this Mac’s Twenty and each hosted workspace, never a Circle’s or one without a URL', async () => {
      vi.mocked(listAddonInstances).mockResolvedValue([
        instance({ slug: 'main', url: 'http://127.0.0.1:3000/mcp?mode=meta' }),
        instance(),
        instance({ slug: 'ada-team', endpoint: true, url: 'http://127.0.0.1:41234?mode=meta' }),
        instance({ slug: 'budget', url: null }),
      ]);
      await expect(boundaryCircleSharing().services.shareable()).resolves.toEqual([
        { service: 'twenty.main', name: 'Twenty' },
        { service: 'twenty.acme', name: 'Twenty (acme)', handout: false },
      ]);
      expect(shareHandsOut).not.toHaveBeenCalled();
    });

    describe('Works while I’m offline (ADR 0072 §7)', () => {
      it('hands keys out for a hosted workspace with a kept sign-in when the manifest allows it', async () => {
        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins({ acme: keptLogin() }).logins);
        vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
        await expect(boundaryCircleSharing().services.handout('twenty.acme')).resolves.toEqual({ url: 'https://crm.example.com/mcp' });
        await expect(boundaryCircleSharing().services.shareable()).resolves.toContainEqual({
          service: 'twenty.acme',
          name: 'Twenty (acme)',
          handout: true,
        });
        expect(shareHandsOut).toHaveBeenCalledWith(stackScripts, 'twenty');
      });

      it('won’t for this Mac’s Twenty, without a sign-in, without share.handout, or at a URL a member can’t reach', async () => {
        vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
        await expect(boundaryCircleSharing().services.handout('twenty.main')).resolves.toBeNull();
        await expect(boundaryCircleSharing().services.handout('twenty.acme')).resolves.toBeNull();

        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins({ acme: keptLogin() }).logins);
        vi.mocked(shareHandsOut).mockResolvedValueOnce(false);
        await expect(boundaryCircleSharing().services.handout('twenty.acme')).resolves.toBeNull();
        vi.mocked(shareHandsOut).mockRejectedValueOnce(new Error('addon.sh list exited with code 1'));
        await expect(boundaryCircleSharing().services.handout('twenty.acme')).resolves.toBeNull();

        vi.mocked(listAddonInstances).mockResolvedValue([instance({ url: 'http://192.168.1.5:3000/mcp?mode=meta' })]);
        await expect(boundaryCircleSharing().services.handout('twenty.acme')).resolves.toBeNull();
      });
    });

    describe('member keys for a hosted workspace (ADR 0072 §3)', () => {
      it('mints and revokes in the workspace with the owner’s kept sign-in', async () => {
        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins({ acme: keptLogin() }).logins);
        vi.mocked(createMemberKey).mockResolvedValueOnce({ id: 'r1', token: 'read-token' });
        await expect(boundaryCircleSharing().services.mintKeys('twenty.acme', 'Ada · Team', 'read')).resolves.toEqual({
          read: { id: 'r1', token: 'read-token' },
        });
        expect(createMemberKey).toHaveBeenCalledWith(stackScripts, { slug: 'acme', owner: OWNER, ownerStdin: true, jsonLines: true, name: 'Ada · Team', access: 'read' });
        await boundaryCircleSharing().services.revokeKeys('twenty.acme', ['r1']);
        expect(revokeMemberKey).toHaveBeenCalledWith(stackScripts, { slug: 'acme', owner: OWNER, ownerStdin: true, jsonLines: true, id: 'r1' });
      });

      it('marks the sign-in refused when Twenty refuses it, and asks for it again when none is kept', async () => {
        const { logins, stored } = memoryLogins({ acme: keptLogin() });
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        vi.mocked(revokeMemberKey).mockRejectedValueOnce(new CrmKeyError('login_refused'));
        await expect(boundaryCircleSharing().services.revokeKeys('twenty.acme', ['r1'])).rejects.toMatchObject({ reason: 'login_refused' });
        expect(stored().acme.refused).toBe(true);
        expect(boundaryCircleSharing().services.ownerSignIn('twenty.acme')).toBe('refused');

        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins().logins);
        await expect(boundaryCircleSharing().services.mintKeys('twenty.beta', 'Ada', 'read')).rejects.toThrow('Sign in to this workspace');
        expect(createMemberKey).not.toHaveBeenCalled();
      });

      it('mints on a remote stack with the login on stdin (CR 0025 R4)', async () => {
        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins({ acme: keptLogin() }).logins);
        vi.mocked(isRemoteStackLocation).mockReturnValue(true);
        vi.mocked(createMemberKey).mockResolvedValueOnce({ id: 'r1', token: 'read-token' });
        await boundaryCircleSharing().services.mintKeys('twenty.acme', 'Ada', 'read');
        expect(createMemberKey).toHaveBeenCalledWith(stackScripts, { slug: 'acme', owner: OWNER, ownerStdin: true, jsonLines: true, name: 'Ada', access: 'read' });
        expect(boundaryCircleSharing().services.ownerSignIn('twenty.beta')).toBe('askable');
      });

      it('refuses on a remote stack without --owner-stdin, where the password would reach the host’s command line', async () => {
        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins({ acme: keptLogin() }).logins);
        vi.mocked(isRemoteStackLocation).mockReturnValue(true);
        vi.mocked(ownerStdinAvailable).mockResolvedValue(false);
        await expect(boundaryCircleSharing().services.mintKeys('twenty.acme', 'Ada', 'read')).rejects.toThrow('agent stack v0.3.20 or later');
        await expect(boundaryCircleSharing().services.setOwnerLogin('twenty.acme', OWNER)).rejects.toThrow('agent stack v0.3.20 or later');
        expect(createMemberKey).not.toHaveBeenCalled();
        expect(checkOwnerLogin).not.toHaveBeenCalled();
        expect(boundaryCircleSharing().services.ownerSignIn('twenty.acme')).toBe('saved');
      });

      it('passes the login in the environment to a stack on this Mac without --owner-stdin', async () => {
        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins({ acme: keptLogin() }).logins);
        vi.mocked(ownerStdinAvailable).mockResolvedValue(false);
        await boundaryCircleSharing().services.revokeKeys('twenty.acme', ['r1']);
        expect(revokeMemberKey).toHaveBeenCalledWith(stackScripts, { slug: 'acme', owner: OWNER, ownerStdin: false, jsonLines: true, id: 'r1' });
      });

      it('says where each workspace stands: none for this Mac’s Twenty, askable until a sign-in is kept', () => {
        vi.mocked(hostedOwnerLogins).mockReturnValue(memoryLogins({ acme: keptLogin(), beta: keptLogin(true) }).logins);
        const { services } = boundaryCircleSharing();
        expect(services.ownerSignIn('twenty.main')).toBeNull();
        expect(services.ownerSignIn('twenty.acme')).toBe('saved');
        expect(services.ownerSignIn('twenty.beta')).toBe('refused');
        expect(services.ownerSignIn('twenty.gamma')).toBe('askable');
      });

      it('checks a sign-in with the stack before keeping it, and keeps nothing it refuses', async () => {
        const { logins, stored } = memoryLogins({ acme: keptLogin(true) });
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
        vi.mocked(checkOwnerLogin).mockRejectedValueOnce(new CrmKeyError('no_permission'));
        await expect(boundaryCircleSharing().services.setOwnerLogin('twenty.acme', OWNER)).rejects.toThrow(
          'That account can’t manage roles or API keys in this workspace.'
        );
        expect(stored().acme.refused).toBe(true);

        vi.mocked(checkOwnerLogin).mockResolvedValueOnce(undefined);
        await boundaryCircleSharing().services.setOwnerLogin('twenty.acme', OWNER);
        expect(checkOwnerLogin).toHaveBeenLastCalledWith(stackScripts, { slug: 'acme', owner: OWNER, ownerStdin: true, jsonLines: true });
        expect(stored().acme).toEqual({ login: `enc:${JSON.stringify(OWNER)}` });
        expect(persistDebugLog).toHaveBeenCalledWith('circles', 'hosted owner sign-in saved', { service: 'twenty.acme' });
        expect(JSON.stringify(vi.mocked(persistDebugLog).mock.calls)).not.toContain(OWNER.password);
      });

      it('checks a sign-in without reading the workspace first, and says to connect again when the stack can’t pick it', async () => {
        const { logins, stored } = memoryLogins({});
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
        vi.mocked(checkOwnerLogin).mockRejectedValueOnce(new CrmKeyError('ambiguous_workspace'));
        await expect(boundaryCircleSharing().services.setOwnerLogin('twenty.acme', OWNER)).rejects.toThrow(
          'can’t tell which one is crm-acme. Connect crm-acme again'
        );
        expect(syncTwentyWorkspaceIdentity).not.toHaveBeenCalled();
        expect(stored().acme).toBeUndefined();
      });

      it('won’t keep a sign-in for this Mac’s Twenty or a workspace the stack doesn’t share', async () => {
        await expect(boundaryCircleSharing().services.setOwnerLogin('twenty.main', OWNER)).rejects.toThrow('hosted workspace');
        vi.mocked(listAddonInstances).mockResolvedValue([instance({ endpoint: true })]);
        await expect(boundaryCircleSharing().services.setOwnerLogin('twenty.acme', OWNER)).rejects.toThrow('isn’t connected');
        expect(checkOwnerLogin).not.toHaveBeenCalled();
      });

      it('forgets a sign-in once the workspace is shared nowhere, or the stack no longer has it', async () => {
        const { logins, stored } = memoryLogins({ acme: keptLogin(), beta: keptLogin() });
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        await boundaryCircleSharing().services.unshared('twenty.acme');
        expect(Object.keys(stored())).toEqual(['beta']);

        vi.mocked(listAddonInstances).mockRejectedValueOnce(new Error('addon.sh instances twenty exited with code 1'));
        await boundaryCircleSharing().services.shareable();
        expect(Object.keys(stored())).toEqual(['beta']);

        vi.mocked(listAddonInstances).mockResolvedValue([instance()]);
        await boundaryCircleSharing().services.shareable();
        expect(stored()).toEqual({});
      });
    });

    describe('an add-on with member keys other than Twenty (ADR 0076): Vikunja', () => {
      const vikunjaMain = instance({ slug: 'main', url: 'http://127.0.0.1:3456/api/v2/mcp' });
      const vikunjaWork = instance({ slug: 'work', url: 'https://todo.example.com/api/v2/mcp' });
      const KEPT = { username: 'owner', password: 'owner-password-xyz' };
      /** The stack's answers: each `todo.sh key` call gets one done line, read then write. */
      const keyLines = (...lines: Record<string, unknown>[]) => {
        const calls: Array<{ script: string; args: string[]; input?: string }> = [];
        runScript.mockImplementation(async (script: string, args: string[], options: { input?: string; onStdout?: (line: string) => void }) => {
          calls.push({ script, args, input: options.input });
          options.onStdout?.(JSON.stringify({ phase: 'done', ...lines[calls.length - 1] }));
          return 0;
        });
        return calls;
      };

      beforeEach(() => {
        shareableAddons.list = [TWENTY_ADDON, ACTUAL_ADDON, VIKUNJA_ADDON];
        vi.mocked(listAddonInstances).mockImplementation(async (_stack, sid) => (sid === 'vikunja' ? [vikunjaMain, vikunjaWork] : []));
      });

      it('offers the stack’s own Vikunja, and one on another server whose owner must sign in first', async () => {
        const offered = await boundaryCircleSharing().services.shareable();
        expect(offered).toContainEqual({ service: 'vikunja.main', name: 'Todo lists (main)', handout: false });
        // No hand-out until the sign-in is kept: Boundary can't make the member's key before then.
        expect(offered).toContainEqual({ service: 'vikunja.work', name: 'Todo lists (work)', handout: false });
        expect(readShareableAddons).toHaveBeenCalledWith(stackScripts, {});
        const { services } = boundaryCircleSharing();
        expect(services.ownerSignIn('vikunja.main')).toBeNull();
        expect(services.ownerSignIn('vikunja.work')).toBe('required');
        expect(services.mintsMemberKeys!('vikunja.main')).toBe(true);
        expect(services.mintsMemberKeys!('vikunja.work')).toBe(true);
        await expect(services.instanceKeys('vikunja.work')).resolves.toBeNull();
      });

      it('refuses to mint on another server before its owner signs in, without marking a sign-in refused', async () => {
        const { logins, stored } = memoryLogins({});
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        await expect(boundaryCircleSharing().services.mintKeys('vikunja.work', 'Ada', 'read')).rejects.toThrow(
          'Sign in to this list as its owner first.'
        );
        expect(runScript).not.toHaveBeenCalled();
        expect(stored()).toEqual({});
        expect(boundaryCircleSharing().services.ownerSignIn('vikunja.work')).toBe('required');
      });

      it('tells the Circles view what each add-on’s owner signs in with', () => {
        const { services } = boundaryCircleSharing();
        expect([services.ownerField!('twenty'), services.ownerField!('vikunja'), services.ownerField!('actual')]).toEqual(['email', 'username', null]);
      });

      it('mints each member a read and a write key with todo.sh key create --json', async () => {
        const calls = keyLines({ id: '11', token: 'read-token' }, { id: '12', token: 'write-token' });
        await expect(boundaryCircleSharing().services.mintKeys('vikunja.main', 'Ada · Team', 'write')).resolves.toEqual({
          read: { id: '11', token: 'read-token' },
          write: { id: '12', token: 'write-token' },
        });
        expect(calls.map((call) => [call.script, ...call.args])).toEqual([
          ['scripts/todo.sh', 'key', 'create', '--json', '--name', 'Ada.Team', '--access', 'read', '--slug', 'main'],
          ['scripts/todo.sh', 'key', 'create', '--json', '--name', 'Ada.Team', '--access', 'write', '--slug', 'main'],
        ]);
        expect(createMemberKey).not.toHaveBeenCalled();
      });

      it('revokes by id, counting a key Vikunja no longer has as revoked', async () => {
        runScript.mockImplementation(async (_script: string, _args: string[], options: { onStdout?: (line: string) => void }) => {
          options.onStdout?.(JSON.stringify({ phase: 'error', error: 'not_found', message: 'gone' }));
          return 2;
        });
        await expect(boundaryCircleSharing().services.revokeKeys('vikunja.main', ['11'])).resolves.toBeUndefined();
      });

      it('points the gateway at the instance’s URL with Vikunja’s forward rules', async () => {
        await expect(boundaryCircleSharing().services.upstreamFor('vikunja.main')).resolves.toEqual({
          mcpUrl: 'http://127.0.0.1:3456/api/v2/mcp',
          forward: FORWARD_POST,
        });
      });

      it('checks and keeps a remote owner’s sign-in under the service id, then offers and mints there', async () => {
        const { logins, stored } = memoryLogins({ acme: keptLogin() });
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        const calls = keyLines({ keys: [] }, { id: '21', token: 'read-token' });
        await boundaryCircleSharing().services.setOwnerLogin('vikunja.work', { email: KEPT.username, password: KEPT.password });
        expect(calls[0].args).toEqual(['key', 'list', '--json', '--name', 'Boundary-sign-in-check', '--slug', 'work', '--owner-stdin']);
        expect(JSON.parse(calls[0].input ?? '')).toEqual(KEPT);
        expect(Object.keys(stored())).toEqual(['acme', 'vikunja.work']);
        expect(boundaryCircleSharing().services.ownerSignIn('vikunja.work')).toBe('saved');
        await expect(boundaryCircleSharing().services.shareable()).resolves.toContainEqual({
          service: 'vikunja.work',
          name: 'Todo lists (work)',
          handout: true,
        });
        await boundaryCircleSharing().services.mintKeys('vikunja.work', 'Ada', 'read');
        expect(calls[1].args).toContain('--owner-stdin');
      });

      it('marks a remote sign-in refused when Vikunja refuses it, and forgets it once unshared', async () => {
        const { logins, stored } = memoryLogins({ 'vikunja.work': { login: `enc:${JSON.stringify({ email: 'owner', password: 'pw-1234' })}` } });
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        runScript.mockImplementation(async (_script: string, _args: string[], options: { onStdout?: (line: string) => void }) => {
          options.onStdout?.(JSON.stringify({ phase: 'error', error: 'login_refused', message: 'no' }));
          return 4;
        });
        await expect(boundaryCircleSharing().services.mintKeys('vikunja.work', 'Ada', 'read')).rejects.toMatchObject({ reason: 'login_refused' });
        expect(stored()['vikunja.work'].refused).toBe(true);
        await boundaryCircleSharing().services.unshared('vikunja.work');
        expect(stored()).toEqual({});
      });

      it('leaves Twenty’s kept sign-ins alone when it forgets disconnected workspaces', async () => {
        const { logins, stored } = memoryLogins({ 'vikunja.work': keptLogin() });
        vi.mocked(hostedOwnerLogins).mockReturnValue(logins);
        await boundaryCircleSharing().services.shareable();
        expect(Object.keys(stored())).toEqual(['vikunja.work']);
      });
    });

    it('registers used services with the stack’s Twenty instances', async () => {
      const registry = boundaryCircleSharing().usedServiceRegistry()!;
      vi.mocked(listAddonInstances).mockResolvedValue([
        instance({ slug: 'ada-family', endpoint: true, trust: 'untrusted', url: 'http://127.0.0.1:41000?mode=meta' }),
      ]);
      await expect(registry.list()).resolves.toEqual([{ slug: 'ada-family', endpoint: true, access: 'read', trust: 'untrusted' }]);
      expect(listAddonInstances).toHaveBeenCalledWith(stackScripts, 'twenty');

      const values = { access: 'read' as const, trust: 'untrusted' as const, ro: 'r', rw: 'w' };
      await registry.register('ada-family', 'http://host.docker.internal:41000', values, true);
      expect(connectEndpointInstance).toHaveBeenCalledWith(stackScripts, 'twenty', 'ada-family', 'http://host.docker.internal:41000', values, true);
      await registry.unregister('ada-family');
      expect(disconnectInstance).toHaveBeenCalledWith(stackScripts, 'twenty', 'ada-family');
      await registry.setTrust('ada-family', 'trusted');
      expect(setInstanceTrust).toHaveBeenCalledWith(stackScripts, 'twenty', 'ada-family', 'trusted');
      await registry.reload();
      expect(reloadHermesForAddons).toHaveBeenCalledTimes(1);
    });

    describe('used services of any add-on (ADR 0076)', () => {
      const values = { access: 'write' as const, trust: 'untrusted' as const, ro: 'r', rw: 'w' };
      const BIND = { default: 'rw', browser: 'rw', 'api-server': 'ro' };

      it('registers a write grant of another add-on with the write bind, and Twenty’s as before', async () => {
        shareableAddons.list = [TWENTY_ADDON, ACTUAL_ADDON, VIKUNJA_ADDON];
        await boundaryCircleSharing().usedServiceRegistry('vikunja')!.register('ada-team', 'http://host.docker.internal:41000', values, true);
        expect(connectEndpointInstance).toHaveBeenCalledWith(stackScripts, 'vikunja', 'ada-team', 'http://host.docker.internal:41000', { ...values, bind: BIND }, true);
        const read = { ...values, access: 'read' as const };
        await boundaryCircleSharing().usedServiceRegistry('vikunja')!.register('ada-team', 'http://host.docker.internal:41000', read, false);
        expect(connectEndpointInstance).toHaveBeenLastCalledWith(stackScripts, 'vikunja', 'ada-team', 'http://host.docker.internal:41000', read, false);
        await boundaryCircleSharing().usedServiceRegistry('twenty')!.register('ada-crm', 'http://host.docker.internal:41001', values, false);
        expect(connectEndpointInstance).toHaveBeenLastCalledWith(stackScripts, 'twenty', 'ada-crm', 'http://host.docker.internal:41001', values, false);
      });

      it('refuses a shared budget on a stack that can’t register it by endpoint, registering nothing', async () => {
        vi.mocked(endpointUsable).mockResolvedValueOnce(false);
        await expect(
          boundaryCircleSharing().usedServiceRegistry('actual')!.register('ada-home', 'http://host.docker.internal:41000', values, false)
        ).rejects.toThrow('Using a shared budget needs a newer agent stack.');
        expect(connectEndpointInstance).not.toHaveBeenCalled();
      });

      it('reports a failed add-on list as itself, not as an old stack', async () => {
        vi.mocked(readShareableAddons).mockRejectedValueOnce(new Error('addon.sh list --json timed out'));
        await expect(
          boundaryCircleSharing().usedServiceRegistry('actual')!.register('ada-home', 'http://host.docker.internal:41000', values, false)
        ).rejects.toThrow('addon.sh list --json timed out');
        expect(connectEndpointInstance).not.toHaveBeenCalled();
      });

      it('refuses an add-on the stack doesn’t share', async () => {
        await expect(
          boundaryCircleSharing().usedServiceRegistry('caldav')!.register('x', 'http://host.docker.internal:41000', values, false)
        ).rejects.toThrow('newer agent stack');
        expect(connectEndpointInstance).not.toHaveBeenCalled();
      });

      it('lists, removes and trusts that add-on’s instances, and names the add-ons to sweep', async () => {
        const registry = boundaryCircleSharing().usedServiceRegistry('actual')!;
        await registry.list();
        expect(listAddonInstances).toHaveBeenCalledWith(stackScripts, 'actual');
        await registry.unregister('ada-home');
        expect(disconnectInstance).toHaveBeenCalledWith(stackScripts, 'actual', 'ada-home');
        await registry.setTrust('ada-home', 'trusted');
        expect(setInstanceTrust).toHaveBeenCalledWith(stackScripts, 'actual', 'ada-home', 'trusted');
        await expect(boundaryCircleSharing().usedServiceKinds!()).resolves.toEqual(['twenty', 'actual']);
      });

      it('names each add-on’s agent entry for the page', async () => {
        await expect(boundaryCircleSharing().services.entryNames!()).resolves.toEqual({ twenty: 'crm-{slug}', actual: 'budget-{slug}' });
      });
    });

    it('throws when the reload after a trust change fails', async () => {
      vi.mocked(reloadHermesForAddons).mockResolvedValueOnce({ success: false, error: 'hermes didn’t start' });
      await expect(boundaryCircleSharing().usedServiceRegistry()!.reload()).rejects.toThrow('hermes didn’t start');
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
    expect(folders.refuseMessage('/x')).toBe(`That folder holds ${APP_NAME}’s own data, which stays on ${THIS_HOST}.`);
    vi.mocked(refuseCodingGrantReason).mockReturnValueOnce('contains-boundary-data');
    expect(folders.refuseMessage('/x')).toBe(`That folder holds ${APP_NAME}’s own data, which stays on ${THIS_HOST}.`);
  });
});

describe('configureCircleSharing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tryResolveAssistantRoot).mockReturnValue({ root: '/stack' });
    vi.mocked(getAssistantStackAccess).mockReturnValue({
      runScript,
      scriptEnv: async () => ({ PATH: '/usr/bin' }),
    } as unknown as ReturnType<typeof getAssistantStackAccess>);
  });

  it('readies a shared instance again whenever an add-on reports an access change', async () => {
    shareableAddons.list = [ACTUAL_ADDON];
    vi.mocked(sharedServiceGrants).mockResolvedValue([{ service: 'actual.home', level: 'write' }]);
    configureCircleSharing();
    await instanceAccessChanged('actual', 'home');
    expect(actualBudgets.accessChanged).toHaveBeenCalledWith('home', [{ service: 'actual.home', level: 'write' }]);
  });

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
