import type { TwentyAccess, TwentyReadKeyResult, TwentyWorkspace } from '../../../shared/types/addons';
import { persistDebugLog } from '../../host/log';
import { getAssistantStackAccess } from '../assistant/AssistantStackService';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { stackFilesAt } from '../stackHost/activeStack';
import { isRemoteStackLocation } from '../stackHost/stackHostLocation';
import type { StackCommands } from '../stackHost/types';
import { runExclusive } from './addonLock';
import type { runAddonScript } from './addonScript';
import {
  connectTwentyWorkspace,
  disconnectTwentyWorkspace,
  reconnectTwentyWorkspace,
  runCrmScript,
  type TwentyConnectInput,
  type TwentyConnectResult,
} from './crmScript';
import type { OwnerLogin } from './crmKeys';
import { addPendingChange, removePendingChanges } from './pendingRestart';
import { makeTwentyReadKey } from './twentyReadKey';
import { syncTwentyWorkspaceIdentity, type WorkspaceIdentityDeps } from './twentyWorkspaceIdentity';
import {
  keptOnReconnect,
  listTwentyWorkspaces,
  setTwentyWorkspaceAccess,
  syncTwentyMcpFlag,
  turnOnTwentyMcpFlag,
  twentyConnectHookAvailable,
} from './twentyWorkspaces';
import { THIS_HOST } from '../../thisHost';

export interface TwentyServiceDeps {
  /** The active stack root, or null while none resolves. */
  root(): string | null;
  /** The environment the stack's scripts run with. */
  baseEnv(): Promise<NodeJS.ProcessEnv>;
  /** The stack host's `runScript`. */
  runScript: StackCommands['runScript'];
  run: typeof runCrmScript;
  /** Runs `addon.sh` with JSON lines; tests replace it. */
  runAddon?: typeof runAddonScript;
  /** Whether the stack runs on another computer. */
  remote(): boolean;
  /** For the workspace id lookup (twentyWorkspaceIdentity.ts); tests replace it. */
  fetch?: WorkspaceIdentityDeps['fetch'];
  log?: WorkspaceIdentityDeps['log'];
}

export interface TwentyService {
  listWorkspaces(): Promise<TwentyWorkspace[]>;
  /**
   * Adds a hosted workspace with crm.sh. From stack v0.3.18 the script reloads Hermes; a restart
   * line is added only when crm.sh says a reload is still owed.
   */
  connect(input: TwentyConnectInput): Promise<TwentyConnectResult>;
  /** Deletes a hosted workspace's file with crm.sh. Refuses this Mac's own workspace. */
  disconnect(slug: string): Promise<void>;
  setAccess(slug: string, access: TwentyAccess): Promise<void>;
  /**
   * Makes a hosted workspace's read-only key by signing in as its owner once, and stores it.
   * Hermes picks the key up at the next restart, so a pending line is added.
   */
  makeReadKey(slug: string, owner: OwnerLogin): Promise<TwentyReadKeyResult>;
}

const ACCESS_LABEL: Record<TwentyAccess, string> = {
  read: 'look things up',
  write: 'make changes',
};

/**
 * Twenty workspace changes. Each one waits for the next assistant restart, so it adds a line
 * to the pending list, and runs under the installer's lock so it can't overlap other add-on work.
 */
export function createTwentyService(deps: TwentyServiceDeps): TwentyService {
  const requireRoot = (): string => {
    const root = deps.root();
    if (!root) throw new Error('The agent stack folder could not be found.');
    return root;
  };


  // crm.sh copies TWENTY_WORKSPACE_URL from its environment into the file it writes, so a value
  // in the stack's environment must not reach a hosted workspace's file.
  const scriptEnv = async (): Promise<NodeJS.ProcessEnv> => {
    const env = { ...(await deps.baseEnv()) };
    delete env.TWENTY_WORKSPACE_URL;
    return env;
  };

  return {
    listWorkspaces: async () => {
      const root = deps.root();
      return root ? listTwentyWorkspaces(stackFilesAt(root)) : [];
    },

    connect: (input) =>
      runExclusive(async () => {
        const files = stackFilesAt(requireRoot());
        const env = await scriptEnv();
        let outcome;
        if (input.replace && (await twentyConnectHookAvailable(files))) {
          // crm.sh add --force would drop the workspace's id, browser address, trust, share and
          // bind, so the replace goes to addon.sh connect with them.
          const kept = await keptOnReconnect(files, input.slug, input.url);
          outcome = await reconnectTwentyWorkspace(deps.runScript, env, input, kept, deps.runAddon);
          if (outcome.ok) outcome = { ...outcome, reloadOwed: await turnOnTwentyMcpFlag(files) };
        } else {
          // Before stack v0.3.18 crm.sh add --force merged into the stored workspace; only its
          // browser address came from TWENTY_WORKSPACE_URL.
          const kept = input.replace ? await keptOnReconnect(files, input.slug, input.url) : {};
          if (kept.workspace_url) env.TWENTY_WORKSPACE_URL = kept.workspace_url;
          outcome = await connectTwentyWorkspace(deps.runScript, env, input, deps.run);
        }
        if (outcome.ok) {
          // The stack reads the workspace id only before an owner sign-in (CR 0060 R1), and the
          // workspace list opens the workspace at its own address, so store both while the pasted
          // keys are at hand.
          await syncTwentyWorkspaceIdentity(
            { files, stack: { runScript: deps.runScript, env }, fetch: deps.fetch, log: deps.log },
            input.slug,
            { rw: input.keyRw, ro: input.keyRo }
          );
        }
        const { reloadOwed, ...result } = outcome;
        // From stack v0.3.18 the script has already reloaded Hermes, unless it says otherwise.
        if (result.ok && reloadOwed) addPendingChange(`Connect crm-${input.slug} (${ACCESS_LABEL[input.access]})`);
        return result;
      }),

    disconnect: (slug) =>
      runExclusive(async () => {
        const root = requireRoot();
        const workspace = (await listTwentyWorkspaces(stackFilesAt(root))).find((w) => w.slug === slug);
        if (workspace?.local) {
          throw new Error(`crm-${slug} is ${THIS_HOST}’s Twenty. Turn it off on its card instead.`);
        }
        const { reloadOwed } = await disconnectTwentyWorkspace(deps.runScript, await scriptEnv(), slug, deps.run);
        // crm.sh remove leaves TWENTY_MCP_ENABLED as it was. When this turns it off, the reload
        // the script ran has already dropped every hosted workspace's entry, so none is owed.
        await syncTwentyMcpFlag(stackFilesAt(root));
        if (reloadOwed) addPendingChange(`Disconnect crm-${slug}`);
      }),

    makeReadKey: (slug, owner) =>
      runExclusive(async () => {
        const root = requireRoot();
        const result = await makeTwentyReadKey(
          {
            files: stackFilesAt(root),
            stack: { runScript: deps.runScript, env: await scriptEnv() },
            remote: deps.remote(),
          },
          slug,
          owner
        );
        if (result.ok) addPendingChange(`Add a read-only key to crm-${slug}`);
        return result;
      }),

    setAccess: (slug, access) =>
      runExclusive(async () => {
        await setTwentyWorkspaceAccess(stackFilesAt(requireRoot()), slug, access);
        const prefix = `crm-${slug}: `;
        removePendingChanges((text) => text.startsWith(prefix));
        addPendingChange(`${prefix}${ACCESS_LABEL[access]}`);
      }),
  };
}

let shared: TwentyService | null = null;

/** The app's one workspace service, on the active stack. */
export function getTwentyService(): TwentyService {
  shared ??= createTwentyService({
    root: () => tryResolveAssistantRoot().root ?? null,
    baseEnv: () => getAssistantStackAccess().scriptEnv([]),
    runScript: (script, args, options) => getAssistantStackAccess().runScript(script, args, options),
    run: runCrmScript,
    remote: isRemoteStackLocation,
    log: (message, data) => persistDebugLog('addons', message, data),
  });
  return shared;
}
