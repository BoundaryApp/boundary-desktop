/**
 * Boundary's side of Circles: the host functions Circles calls, and what it shares (which model,
 * Twenty and its workspaces, the coding-folder rules and the host bridge's guard). Circles reads
 * these through its configuration point.
 */
import os from 'node:os';
import { app } from 'electron';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { CodingGrantRefuseReason } from '../../../shared/types/codingFolders';
import { handle, handleResult, sendEvent } from '../../host/ipc';
import { getDebugLogPath, persistDebugLog } from '../../host/log';
import { stopUtilityProcess } from '../../host/processes';
import { encryptToBase64, isOsEncryptionAvailable, tryDecryptFromBase64 } from '../../host/storage';
import { broadcast, pickSavePath, showWindowNotification } from '../../host/windows';
import { runExclusive } from '../addons/addonLock';
import { addPendingChange } from '../addons/pendingRestart';
import { mintMemberKeys, revokeMemberKeys, TwentyKeyError, type TwentyKeyDeps } from '../addons/twentyMemberKeys';
import { twentyPort } from '../addons/twentySignIn';
import type { TwentyWorkspace } from '../../../shared/types/addons';
import { LOCAL_TWENTY_SERVICE, twentyServiceId, twentySlugOf } from '@boundary/circles/shared';
import {
  listTwentyWorkspaces,
  readTwentyWorkspaceKeys,
  removeTwentyWorkspace,
  setTwentyWorkspaceUrl,
  twentySlugFree,
  writeTwentyWorkspace,
} from '../addons/twentyWorkspaces';
import { resolveAssistantStackHome } from '../assistant/assistantPaths';
import { folderFacts, refuseCodingGrantReason } from '../assistant/coding/codingGrantRules';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { localServiceUpstream, configureCircles, type CirclesSharing, type ServiceUpstream, type WorkspaceStore } from '@boundary/circles/main';
import { checkAgentRequest, readLimitedBody } from '../hostBridge/requestGuard';
import { getSlotLlmConnection } from '../onboarding/OpenAiOnboardingStore';
import { getStackEndpoints, stackFilesAt } from '../stackHost/activeStack';
import { hasStackCapability, requireStackCapability } from '../stackHost/capabilities';

/** Reaches this Mac's Twenty as its owner, for members' keys. */
async function twentyKeyDeps(): Promise<TwentyKeyDeps> {
  const { root } = tryResolveAssistantRoot();
  if (!root) throw new TwentyKeyError('no-login', 'The agent stack isn’t on this Mac.');
  return { root, port: await twentyPort(stackFilesAt(root)), endpoints: getStackEndpoints() };
}

/**
 * A hosted workspace that can be shared, from its slug: connected, with an `http` or `https`
 * URL. A workspace that is itself a Circle's shared one points at `host.docker.internal`, which
 * this Mac can't reach, and is never shared on.
 */
function shareableHostedWorkspace(service: string, workspaces: TwentyWorkspace[]): TwentyWorkspace | null {
  const slug = twentySlugOf(service);
  const workspace = slug === null ? undefined : workspaces.find((w) => w.slug === slug);
  if (!workspace || workspace.local || workspace.skippedReason) return null;
  let url: URL;
  try {
    url = new URL(workspace.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.hostname === 'host.docker.internal') return null;
  return workspace;
}

/**
 * Where the gateway reaches a hosted workspace's MCP endpoint (ADR 0072 §2): its URL with
 * `/mcp`, as `crm.sh add` stores it without one.
 */
export function hostedServiceUpstream(service: string, workspaces: TwentyWorkspace[]): ServiceUpstream | null {
  const workspace = shareableHostedWorkspace(service, workspaces);
  if (!workspace) return null;
  const url = new URL(workspace.url);
  url.search = '';
  url.hash = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '')}/mcp`;
  return { mcpUrl: url.toString() };
}

async function serviceUpstream(service: string): Promise<ServiceUpstream | null> {
  const { root } = tryResolveAssistantRoot();
  if (!root) return null;
  const files = stackFilesAt(root);
  if (service === LOCAL_TWENTY_SERVICE) {
    return localServiceUpstream(service, getStackEndpoints().portUrl(await twentyPort(files)));
  }
  return hostedServiceUpstream(service, await listTwentyWorkspaces(files));
}

/** A hosted workspace's own keys, for a grant that uses them (ADR 0072 §3). */
async function instanceKeys(service: string): Promise<{ read?: string; write?: string } | null> {
  const { root } = tryResolveAssistantRoot();
  if (!root) return null;
  const files = stackFilesAt(root);
  const workspace = shareableHostedWorkspace(service, await listTwentyWorkspaces(files));
  if (!workspace) return null;
  const keys = await readTwentyWorkspaceKeys(files, workspace.slug);
  return { ...(keys.ro ? { read: keys.ro } : {}), ...(keys.rw ? { write: keys.rw } : {}) };
}

/**
 * The workspaces this Mac can share: its own Twenty, and each connected hosted workspace that
 * isn't one a Circle shares with this user.
 */
async function shareable(): Promise<Array<{ service: string; name: string }>> {
  const local = { service: LOCAL_TWENTY_SERVICE, name: 'Twenty' };
  const { root } = tryResolveAssistantRoot();
  if (!root) return [local];
  const workspaces = await listTwentyWorkspaces(stackFilesAt(root)).catch((): TwentyWorkspace[] => []);
  const hosted = workspaces
    .map((w) => twentyServiceId(w.slug))
    .filter((service) => shareableHostedWorkspace(service, workspaces))
    .map((service) => ({ service, name: `Twenty (${twentySlugOf(service)})` }));
  return [local, ...hosted];
}

function workspaceStore(): WorkspaceStore | null {
  const { root } = tryResolveAssistantRoot();
  if (!root) return null;
  const files = stackFilesAt(root);
  return {
    slugFree: (slug) => twentySlugFree(files, slug),
    exists: async (slug) => !(await twentySlugFree(files, slug)),
    write: (slug, values, keys) => writeTwentyWorkspace(files, slug, values, keys),
    setUrl: (slug, url) => setTwentyWorkspaceUrl(files, slug, url),
    remove: (slug) => removeTwentyWorkspace(files, slug),
  };
}

/** Why a folder can't be shared with a Circle, worded for the person sharing it. */
function refuseMessage(reason: CodingGrantRefuseReason | null): string | null {
  switch (reason) {
    case null:
    case 'missing':
      return null;
    case 'not-absolute':
      return 'Choose a folder by its full path.';
    case 'unsupported-characters':
      return 'Folder paths with a colon or a line break can’t be shared. Rename the folder and try again.';
    case 'root':
      return 'The whole disk can’t be shared. Choose a folder.';
    case 'home':
      return 'Your home folder is too broad to share. Choose a folder inside it.';
    case 'home-ancestor':
      return 'That folder contains your home folder. Choose a folder inside it.';
    case 'system':
      return 'System and Library folders can’t be shared.';
    case 'boundary-data':
    case 'contains-boundary-data':
      return `That folder holds ${APP_NAME}’s own data, which stays on this Mac.`;
  }
}

export function boundaryCircleSharing(): CirclesSharing {
  return {
    localModel: () => getSlotLlmConnection('local'),
    services: {
      mintKeys: async (name, level) => mintMemberKeys(await twentyKeyDeps(), name, level),
      revokeKeys: async (ids) => revokeMemberKeys(await twentyKeyDeps(), ids),
      upstreamFor: serviceUpstream,
      instanceKeys,
      shareable,
    },
    workspaces: workspaceStore,
    pending: addPendingChange,
    exclusive: runExclusive,
    hasHostCallbacks: () => hasStackCapability('hostCallbacks'),
    requireHostCallbacks: () => requireStackCapability('hostCallbacks'),
    folders: {
      // The coding-folder rules (ADR 0028 §5), with the same home and Boundary data folders.
      refuseMessage: (hostPath) =>
        refuseMessage(
          refuseCodingGrantReason(hostPath, {
            home: os.homedir(),
            boundaryDataPaths: [app.getPath('userData'), resolveAssistantStackHome()],
          })
        ),
      facts: folderFacts,
    },
    agentGuard: { check: checkAgentRequest, readBody: readLimitedBody },
  };
}

/** Gives Circles the app it runs in. Call before anything else in Circles runs. */
export function configureCircleSharing(): void {
  configureCircles({
    appName: APP_NAME,
    handle,
    handleResult,
    sendEvent,
    broadcast,
    persistDebugLog,
    getDebugLogPath,
    showWindowNotification,
    pickSavePath,
    isOsEncryptionAvailable,
    encryptToBase64,
    tryDecryptFromBase64,
    stopUtilityProcess,
    sharing: boundaryCircleSharing(),
  });
}
