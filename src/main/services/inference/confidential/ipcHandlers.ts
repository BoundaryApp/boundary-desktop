import { handle } from '../../../ipc';
import type { CatalogSource } from './catalogSource';
import type { ConfidentialService } from './confidentialService';

/**
 * The renderer's way to the confidential pool (ADR 0047 phase 3). These use `handle`, so a
 * service error rejects the invoke; a failed check while adding a provider is part of the
 * result, not an error.
 */
export function registerConfidentialHandlers(service: ConfidentialService, catalogSource: Pick<CatalogSource, 'refresh'> | null = null): void {
  handle('confidential:get-state', () => service.state());
  handle('confidential:get-spend', () => service.spend());
  handle('confidential:add-provider', (_event, { id, apiKey }) => service.addProvider(id, apiKey));
  handle('confidential:remove-provider', (_event, { id }) => service.removeProvider(id));
  handle('confidential:set-settings', (_event, settings) => service.setSettings(settings));
  handle('confidential:rank', (_event, { modelId, privateProject, projectFloor }) =>
    service.rank(modelId, { privateProject, projectFloor })
  );
  handle('confidential:retest-tools', (_event, { id }) => service.retestTools(id));
  handle('confidential:refresh', async () => {
    // Not awaited: a slow catalog host must not hold up the provider checks. A new catalog checks
    // them again and sends the state itself.
    void catalogSource?.refresh();
    await service.refreshLive();
    return service.state();
  });
}
