import { CATALOG_URL } from './catalogEnvelope';
import { CATALOG_PUBLIC_KEYS } from './catalogKeys';
import { CatalogSource } from './catalogSource';
import { CatalogStore } from './catalogStore';
import { loadDevCatalog } from './devProviders';

/**
 * Where to fetch the catalog and which keys may sign it, or null to stay on the bundled one. A
 * packaged build reads only the pinned values. An unpackaged run fetches only a test catalog,
 * named by `BOUNDARY_CATALOG_URL` and `BOUNDARY_CATALOG_PUBLIC_KEY` (SPKI PEM) together.
 */
function feedFor(isPackaged: boolean, env: NodeJS.ProcessEnv): { url: string; publicKeys: readonly string[] } | null {
  if (isPackaged) return CATALOG_PUBLIC_KEYS.length > 0 ? { url: CATALOG_URL, publicKeys: CATALOG_PUBLIC_KEYS } : null;
  const url = env.BOUNDARY_CATALOG_URL?.trim();
  const key = env.BOUNDARY_CATALOG_PUBLIC_KEY?.trim();
  return url && key ? { url, publicKeys: [key] } : null;
}

/** The app's catalog source, or null when the bundled catalog can't be read. */
export function createCatalogSource(opts: {
  resourcesDir: string;
  /** Holds the last published catalog fetched. Created at the first one. */
  dir: string;
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  log: (message: string, data?: Record<string, unknown>) => void;
}): CatalogSource | null {
  const bundled = loadDevCatalog(opts.resourcesDir);
  if (!bundled) return null;
  const feed = feedFor(opts.isPackaged, opts.env);
  const store = feed
    ? new CatalogStore({ dir: opts.dir, ...feed, baselinePublishedAt: bundled.publishedAt, fetchImpl: opts.fetchImpl, log: opts.log })
    : null;
  return new CatalogSource({ bundled, store });
}
