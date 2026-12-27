import type { IntegrationKeyBinding, KeyPlacement } from '../../../shared/types/integrationKeys';
import { hasStackCapability } from '../stackHost/capabilities';
import { getHostBridgePorts } from '../hostBridge/hostBridgeStore';
import { integrationKeyBindings, removeIntegrationKey, saveIntegrationKey } from './integrationKeyStore';
import { writeIntegrationKeysFile } from './integrationKeysFile';
import { getStackFiles } from '../stackHost/activeStack';
import { listStoredAgents } from '../assistant/hermes/hermesAgentStore';
import { removeEnvValuesFromProfiles } from '../assistant/hermes/hermesProfilePaths';
import { persistDebugLog } from '../../persistDebugLog';
import { errorText } from '../../../shared/utils/errorText';

export { savedKeyFor, savedKeySummary } from './integrationKeyStore';

/**
 * Integration keys (ADR 0082): the card's save, and keeping `keys.env` and the bridge's
 * bindings in step with the store. The bridge service registers where bindings go instead of being
 * imported here: it imports the gateway session, which imports the credential requests that
 * import this module.
 */

let bindingsSink: (bindings: IntegrationKeyBinding[]) => void = () => undefined;

/**
 * Sets where each sync sends the bindings. The bridge service calls it as it loads, which main does
 * before any sync can run; until then the bindings go nowhere.
 */
export function registerBindingsSink(sink: (bindings: IntegrationKeyBinding[]) => void): void {
  bindingsSink = sink;
}

/** Keys stay in Boundary only on a stack on this Mac: the worker must mount the folder and reach the bridge. */
export function integrationKeysHere(): boolean {
  return hasStackCapability('hostFolders') && hasStackCapability('hostCallbacks');
}

/** Rewrite `keys.env` with the bridge's current port and give the bridge every binding. */
export function syncIntegrationKeys(): Promise<void> {
  // One sync at a time, each reading the store when its turn comes, so a sync that
  // started before a removal can't push the removed key after the removal's own sync.
  const run = syncChain.then(syncNow);
  syncChain = run.catch((): void => undefined);
  return run;
}

let syncChain: Promise<void> = Promise.resolve();

async function syncNow(): Promise<void> {
  writeIntegrationKeysFile(getHostBridgePorts()?.mcp ?? null);
  bindingsSink(await integrationKeyBindings());
}

/** Store the key, then write the file and push the bridge, so the placeholder works once Hermes has it. */
export async function saveKeyFromCard(input: {
  name: string;
  host: string;
  placement: KeyPlacement;
  key: string;
  agent: string | null;
}): Promise<{ placeholder: string }> {
  const saved = await saveIntegrationKey(input);
  await syncIntegrationKeys();
  return saved;
}

/**
 * Remove a key (ADR 0082 §6): its placeholder stops working at once, and the variable is
 * cleared from every agent profile's `.env` so a later skill load asks again. A stack that
 * can't be written now keeps the dead placeholder there; the route already refuses it.
 */
export async function removeKeyEverywhere(name: string): Promise<{ removed: boolean }> {
  if (!removeIntegrationKey(name)) return { removed: false };
  await syncIntegrationKeys();
  const profiles = ['', ...listStoredAgents().filter((agent) => !agent.builtIn).map((agent) => agent.slug)];
  try {
    await removeEnvValuesFromProfiles(getStackFiles(), profiles, [name]);
  } catch (error) {
    persistDebugLog('integration-keys', 'clearing a removed key from profile .env files failed', {
      name,
      error: errorText(error),
    });
  }
  return { removed: true };
}
