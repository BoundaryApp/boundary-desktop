import { meetsLevel, type CatalogProvider, type ConfidentialCatalog } from '../../../../shared/types/confidential';
import { LIVE_ADAPTER_IDS } from './liveProviders';

/** The published entry, with its level held to the build's: the lower one, with that one's reason. */
function capped(bundled: CatalogProvider, published: CatalogProvider): CatalogProvider {
  if (meetsLevel(bundled.level, published.level)) return published;
  return { ...published, level: bundled.level, levelReason: bundled.levelReason };
}

/**
 * The catalog the app uses: the published one when it is newer, within what this build's adapters
 * check (ADR 0047 §4). The bundled catalog decides which providers exist and the highest level of
 * each, because a level can depend on adapter code. A real provider the published catalog omits is
 * withdrawn. The dev stand-ins and their models always come from the bundled catalog. Providers
 * keep the bundled order.
 */
export function effectiveCatalog(bundled: ConfidentialCatalog, published: ConfidentialCatalog | null): ConfidentialCatalog {
  if (published === null || Date.parse(published.publishedAt) <= Date.parse(bundled.publishedAt)) return bundled;
  const providers = bundled.providers.flatMap((provider) => {
    if (!LIVE_ADAPTER_IDS.has(provider.id)) return [provider];
    const entry = published.providers.find((candidate) => candidate.id === provider.id);
    return entry ? [capped(provider, entry)] : [];
  });
  const standInModels = new Set(providers.filter((p) => !LIVE_ADAPTER_IDS.has(p.id)).flatMap((p) => Object.keys(p.offers)));
  const publishedModels = new Set(published.models.map((model) => model.id));
  const extraModels = bundled.models.filter((model) => standInModels.has(model.id) && !publishedModels.has(model.id));
  return { format: 1, publishedAt: published.publishedAt, models: [...published.models, ...extraModels], providers };
}
