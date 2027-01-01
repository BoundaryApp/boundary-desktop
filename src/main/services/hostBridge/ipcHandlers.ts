import { shell } from 'electron';
import { handle, handleResult } from '../../ipc';
import type {
  BoundaryBrowserUpdateResult,
  HostBridgeApprovalRespondPayload,
  HostBridgeBrowserSettings,
  HostChangesListing,
  UndoResult,
} from '../../../shared/types/hostBridge';
import {
  applyHostBridgeBrowserToHermes,
  applyLlmConnectionToHermes,
  isAssistantStackReady,
} from '../assistant/AssistantStackService';
import { agentAppSource, noteAppScreen } from './agentAppSource';
import { listPendingHostBridgeApprovals, respondToHostBridgeApproval } from './approvals';
import {
  getBoundaryBrowserState,
  getHostBridgeAgentState,
  openBoundaryBrowser,
  resumeHostBridgeAgent,
  rotateHostBridgeAgentTokens,
  stopHostBridgeAgent,
  type ProvisionHermes,
  updateBoundaryBrowserSettings,
} from './hostBridgeService';
import { listHostBridgeGrants, revokeAllHostBridgeGrants, revokeHostBridgeGrant } from './hostBridgeStore';
import { getHostToolsState } from './bridgeReadiness';
import { setAgentAppSource } from './hostToolDeps';
import { getHostAccessView, hostChangesAvailable, setHostAccessLevel, watchHostAccessFlags } from './hostAccess';
import { FULL_DISK_ACCESS_URL } from './fullDiskAccess';
import { storedIdFor } from '../assistant/hermes/hermesSessionIds';
import { withLineHeld } from '../assistant/hermes/workloadScheduler';
import { getHostChanges, getHostRestoreArea, startHostChangeExpiry } from './hostChangeServices';

const NOTHING_UNDONE: UndoResult = { restored: [], conflicts: [] };

/**
 * New bridge tokens reach Hermes through the stack's one apply path. A stopped stack is skipped:
 * its next start runs the apply. The apply also moves Hermes to the app default, so no turn may
 * start, or finish its model check, while it runs.
 */
const provisionHermes: ProvisionHermes = () =>
  withLineHeld(async (hold) =>
    (await isAssistantStackReady())
      ? applyLlmConnectionToHermes(undefined, { onRestart: hold.restarting })
      : { success: true }
  );

function nonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function registerHostBridgeHandlers(): void {
  setAgentAppSource(agentAppSource);

  handle('host-bridge:report-screen', async (_event, next) => noteAppScreen(next));

  handleResult('host-bridge:approval-respond', async (_event, payload: HostBridgeApprovalRespondPayload) => {
    const ok = respondToHostBridgeApproval(payload.id, payload.choice);
    return ok ? { success: true } : { success: false, error: 'That approval is no longer pending.' };
  });

  handle('host-bridge:approvals-pending', async () => listPendingHostBridgeApprovals());

  handle('host-bridge:tools-state', async () => getHostToolsState());

  handle('host-bridge:browser-state', async () => getBoundaryBrowserState());

  // Saves the settings, applies them to the bridge, then points Hermes at (or away from) the
  // browser. Hermes reads browser.cdp_url on every call, so no restart.
  handle(
    'host-bridge:browser-update',
    async (_event, settings: HostBridgeBrowserSettings): Promise<BoundaryBrowserUpdateResult> => {
      await updateBoundaryBrowserSettings(settings);
      const hermes = await applyHostBridgeBrowserToHermes();
      return { state: await getBoundaryBrowserState(), hermesError: hermes.success ? undefined : hermes.error };
    }
  );

  handle('host-bridge:grants-list', async () => listHostBridgeGrants());

  handle('host-bridge:grant-revoke', async (_event, grant: { capability: string; resource: string }) => {
    revokeHostBridgeGrant(grant.capability, grant.resource);
    return listHostBridgeGrants();
  });

  handle('host-bridge:grants-revoke-all', async () => {
    revokeAllHostBridgeGrants();
    return listHostBridgeGrants();
  });

  // Stop agent (ADR 0027 §7): no argument reads the state; true stops, false turns access back on.
  handle('host-bridge:agent-stopped', async (_event, stopped?: boolean) => {
    if (stopped === undefined) return getHostBridgeAgentState();
    return stopped ? stopHostBridgeAgent(provisionHermes) : resumeHostBridgeAgent(provisionHermes);
  });

  // Settings → Computer access level for host_run (ADR 0077 phase 1).
  watchHostAccessFlags();
  handle('host-bridge:host-access', async () => getHostAccessView());
  handle('host-bridge:host-access-set', async (_event, level: unknown) => {
    if (level !== 'off' && level !== 'standard' && level !== 'full') throw new Error('Unknown access level.');
    return setHostAccessLevel(level);
  });
  handle('host-bridge:open-full-disk-access', async () => {
    if (process.platform === 'darwin') await shell.openExternal(FULL_DISK_ACCESS_URL);
  });

  // Change ledger and Undo for host_run and write_file (ADR 0077 phase 2).
  startHostChangeExpiry();
  // With host access unavailable (not macOS, the feature flag off, or level Off) the ledger lists
  // nothing and Undo does nothing, so the chat shows no Undo line.
  handle('host-bridge:changes-list', async (_event, sessionId?: unknown): Promise<HostChangesListing> => {
    if (!hostChangesAvailable()) {
      return { entries: [], turns: [], copiedBytes: 0, capBytes: getHostRestoreArea().capBytes() };
    }
    const changes = getHostChanges();
    const entries = changes.entries();
    // The ledger keeps the stored id; the chat screen may hold the runtime id (`storedIdFor`).
    const stored = typeof sessionId === 'string' ? storedIdFor(sessionId) : null;
    return {
      entries: stored === null ? entries : entries.filter((e) => e.sessionId === stored),
      turns: stored === null ? [] : changes.turns(stored),
      copiedBytes: await getHostRestoreArea().copiedBytes(),
      capBytes: getHostRestoreArea().capBytes(),
    };
  });
  handle('host-bridge:changes-undo-turn', async (_event, sessionId: unknown, turnKey: unknown, force?: unknown) => {
    if (!nonEmpty(sessionId) || !nonEmpty(turnKey)) throw new Error('Undo needs a session id and a turn key.');
    if (!hostChangesAvailable()) return NOTHING_UNDONE;
    return getHostChanges().undoTurn(storedIdFor(sessionId), turnKey, strings(force));
  });
  handle('host-bridge:changes-undo-entry', async (_event, id: unknown, force?: unknown) => {
    if (!nonEmpty(id)) throw new Error('Undo needs an entry id.');
    if (!hostChangesAvailable()) return NOTHING_UNDONE;
    return getHostChanges().undoEntry(id, strings(force));
  });

  handleResult('host-bridge:rotate-tokens', async () => rotateHostBridgeAgentTokens(provisionHermes));

  handleResult('host-bridge:browser-open', async () => {
    await openBoundaryBrowser();
    return { success: true };
  });
}
