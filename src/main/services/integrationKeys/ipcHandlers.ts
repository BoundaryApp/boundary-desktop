import { handle } from '../../ipc';
import type { IntegrationKeySummary } from '../../../shared/types/integrationKeys';
import { listIntegrationKeys } from './integrationKeyStore';
import { removeKeyEverywhere } from './integrationKeysService';
import { listStoredAgents } from '../assistant/hermes/hermesAgentStore';

/** Settings → Integration keys (ADR 0082 §6). Never sends a key or a placeholder. */
export function registerIntegrationKeyHandlers(): void {
  handle('integration-keys:list', async (): Promise<IntegrationKeySummary[]> => {
    const names = new Map(listStoredAgents().map((agent) => [agent.slug, agent.displayName]));
    return listIntegrationKeys().map((summary) => ({
      ...summary,
      agent: summary.agent ? (names.get(summary.agent) ?? summary.agent) : null,
    }));
  });
  handle('integration-keys:remove', async (_event, name) =>
    typeof name === 'string' && name ? removeKeyEverywhere(name) : { removed: false }
  );
}
