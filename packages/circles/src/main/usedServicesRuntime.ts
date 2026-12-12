/**
 * The app's one set of used services (ADR 0048 §5), wired to the stack's add-on instances, the
 * provider settings and the Circles network.
 */
import { fetchSharedService, getCirclesState, presentCircleKeys, sharedProviderNames } from './circlesService';
import { getProviderSettings, loadHandedOutKeys, loadUsedServices, saveHandedOutKeys, saveUsedServices } from './circlesStore';
import { checkServiceKey, MCP_INITIALIZE } from './serviceKeyCheck';
import { startServiceListener } from './serviceListener';
import { circlesHost, circlesSharing } from './circlesHost';
import { createUsedServices, type UsedServices } from './usedServices';
import { parseServiceForward, serviceKindOf } from '../shared';

let used: UsedServices | null = null;

/**
 * Start the listeners of services used from a Circle, at launch. A host whose containers can't
 * reach this machine gets none: its workspaces couldn't call them.
 */
export async function startUsedServices(): Promise<void> {
  if (!circlesSharing().hasHostCallbacks()) return;
  // Only while Circles run is a Circle missing from them gone; at launch they usually start later.
  await getUsedServices().startAll(getCirclesState().status === 'running' ? presentCircleKeys() : undefined);
}

export function getUsedServices(): UsedServices {
  used ??= createUsedServices({
    load: loadUsedServices,
    save: saveUsedServices,
    // Read at call time: quit can create this before the app configures Circles.
    registry: (kind) => circlesSharing().usedServiceRegistry(kind),
    kinds: async () => (await circlesSharing().usedServiceKinds?.()) ?? ['twenty'],
    trusted: (provider) => getProviderSettings()[provider]?.trusted === true,
    listen: (entry, port) => {
      const peer = { circleId: entry.circle, providerId: entry.provider };
      return startServiceListener({
        guard: circlesSharing().agentGuard,
        port,
        tokens: entry.tokens,
        service: entry.service,
        slug: entry.slug,
        circle: entry.circle,
        // Read back from this Mac's store, but checked like any rules before a listener follows them.
        ...(entry.forward ? { forward: parseServiceForward(entry.forward) ?? undefined } : {}),
        describe: () => ({
          provider: sharedProviderNames(peer)?.person ?? 'The person sharing it',
          service: circlesSharing().services.addonName?.(serviceKindOf(entry.service)?.kind ?? 'twenty') ?? 'Twenty',
        }),
        call: (request, signal) => fetchSharedService(peer, request, signal),
        log: (message, data) => circlesHost().persistDebugLog('circles', message, data),
      });
    },
    exclusive: (work) => circlesSharing().exclusive(work),
    loadHandouts: loadHandedOutKeys,
    saveHandouts: saveHandedOutKeys,
    checkKey: (url, token) => checkServiceKey(url, token),
    probe: async (entry, level, signal) => {
      const response = await fetchSharedService(
        { circleId: entry.circle, providerId: entry.provider },
        {
          service: entry.service,
          level,
          method: 'POST',
          path: '/mcp?mode=meta',
          accept: 'application/json, text/event-stream',
          body: MCP_INITIALIZE,
        },
        signal
      );
      await response.body?.cancel().catch((): void => undefined);
      return response.status;
    },
    log: (message, data) => circlesHost().persistDebugLog('circles', message, data ?? {}),
  });
  return used;
}
