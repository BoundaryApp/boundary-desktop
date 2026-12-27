import { persistDebugLog } from '../../../persistDebugLog';
import type { ConfidentialState } from '../../../../shared/types/confidentialState';
import { providerModelIds } from './catalog';
import type { CatalogSource } from './catalogSource';
import type { CatalogSnapshot } from './catalogStore';
import { ConfidentialService } from './confidentialService';
import type { ConfidentialStore } from './confidentialStore';
import { createDevAdapter, loadDevCatalog } from './devProviders';
import { LIVE_ADAPTER_IDS } from './liveProviders';
import { createNearAdapter } from './near/nearAdapter';
import { createPremAdapter } from './prem/premAdapter';
import { createPrivatemodeAdapter } from './privatemode/privatemodeAdapter';
import { createTinfoilAdapter } from './tinfoil/tinfoilAdapter';
import { createVeniceAdapter } from './venice/veniceAdapter';
import type { SpendLog } from './spendLog';

interface CreateConfidentialServiceOptions {
  enabled: boolean;
  resourcesDir: string;
  /** Called only when `enabled`, so a build with the flag off never creates the store file. */
  makeStore: () => ConfidentialStore;
  /** Called only when `enabled`, so a build with the flag off never creates the spend file. */
  makeSpendLog: () => SpendLog;
  onChange: (state: ConfidentialState) => void;
  /** Without one, the bundled catalog, never refreshed. */
  catalogSource?: CatalogSource;
  /** The real adapters' factories. Tests pass spies. */
  liveAdapters?: {
    near: typeof createNearAdapter;
    prem: typeof createPremAdapter;
    tinfoil: typeof createTinfoilAdapter;
    privatemode: typeof createPrivatemodeAdapter;
    venice: typeof createVeniceAdapter;
  };
}

/**
 * The confidential pool runs on the catalog `catalogSource` serves: the bundled one, or a newer
 * published one within the bundled one's levels (ADR 0047 §4). It is read on every call, so a new
 * catalog applies without a restart. NEAR AI, Prem, Tinfoil, Privatemode and Venice get their real
 * adapters; the other providers are scripted dev stand-ins until theirs exist. Off, it reports
 * `enabled: false`, reads nothing, builds no store, spend log or adapter, and contacts no provider.
 */
export function createConfidentialService(options: CreateConfidentialServiceOptions): ConfidentialService {
  const { enabled, resourcesDir, makeStore, makeSpendLog, onChange } = options;
  const liveAdapters = options.liveAdapters ?? {
    near: createNearAdapter,
    prem: createPremAdapter,
    tinfoil: createTinfoilAdapter,
    privatemode: createPrivatemodeAdapter,
    venice: createVeniceAdapter,
  };
  const source = enabled ? options.catalogSource : undefined;
  const bundled = enabled && !source ? loadDevCatalog(resourcesDir) : null;
  const snapshot = (): CatalogSnapshot =>
    source?.snapshot() ?? { catalog: bundled, publishedAt: bundled?.publishedAt ?? null, stale: false, lastRefresh: null, dropped: [] };
  const log = (message: string, data: Record<string, unknown>): void => persistDebugLog('confidential', message, data);
  return new ConfidentialService({
    enabled,
    store: enabled ? makeStore() : null,
    ...(enabled ? { spendLog: makeSpendLog() } : {}),
    catalog: snapshot,
    ...(source ? { onUnreviewedRelease: () => source.releaseUnreviewed(), bundledName: (id: string) => source.bundledName(id) } : {}),
    adapterFor: (id, apiKey) => {
      const { catalog } = snapshot();
      if (!catalog) throw new Error('The confidential provider list isn’t available.');
      if (id === 'privatemode') {
        const entry = catalog.providers.find((provider) => provider.id === id);
        const pins = { manifestSha256: entry?.manifestSha256 ?? [], hardwareSha256: entry?.hardwareSha256 ?? [] };
        return liveAdapters.privatemode({ apiKey, models: providerModelIds(catalog, id), ...pins, log });
      }
      if (id === 'near' || id === 'prem' || id === 'tinfoil' || id === 'venice') return liveAdapters[id]({ apiKey, models: providerModelIds(catalog, id), log });
      return createDevAdapter(id, catalog, apiKey);
    },
    isDevStandIn: (id) => !LIVE_ADAPTER_IDS.has(id) && (snapshot().catalog?.providers.some((p) => p.id === id) ?? false),
    onChange,
    log,
  });
}
