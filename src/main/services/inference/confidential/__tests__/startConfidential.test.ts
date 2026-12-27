import { describe, expect, it, vi } from 'vitest';
import type { ConfidentialCatalog } from '../../../../../shared/types/confidential';
import { CatalogSource } from '../catalogSource';
import type { CatalogSnapshot } from '../catalogStore';
import { startConfidential } from '../startConfidential';

const BUNDLED: ConfidentialCatalog = { format: 1, publishedAt: '2026-12-01T00:00:00Z', models: [], providers: [] };
const KEPT: ConfidentialCatalog = { ...BUNDLED, publishedAt: '2026-12-02T00:00:00Z' };

function fakeService() {
  return {
    refreshLive: vi.fn(async () => undefined),
    recheckUnpinned: vi.fn(async () => undefined),
    catalogChanged: vi.fn(async (_previous: ConfidentialCatalog, _next: ConfidentialCatalog) => undefined),
    publishState: vi.fn(async () => undefined),
    anyUnpinned: vi.fn(() => false),
  };
}

const snapshotOf = (catalog: ConfidentialCatalog | null): CatalogSnapshot => ({ catalog, publishedAt: catalog?.publishedAt ?? null, stale: false, lastRefresh: null, dropped: [] });

describe('startConfidential', () => {
  it('checks the providers once when there is no catalog source', async () => {
    const service = fakeService();
    await startConfidential(service, null, vi.fn());
    expect(service.refreshLive).toHaveBeenCalledTimes(1);
  });

  it('checks the providers once, on the kept catalog', async () => {
    const service = fakeService();
    const store = { load: async () => snapshotOf(KEPT), refresh: async () => snapshotOf(KEPT), snapshot: () => snapshotOf(KEPT) };
    const source = new CatalogSource({ bundled: BUNDLED, store });
    await startConfidential(service, source, vi.fn());
    expect(service.catalogChanged).toHaveBeenCalledExactlyOnceWith(BUNDLED, expect.objectContaining({ publishedAt: KEPT.publishedAt }));
    expect(service.refreshLive).not.toHaveBeenCalled();
    source.stop();
  });

  it('logs a check that fails by its name only', async () => {
    const service = fakeService();
    service.refreshLive.mockRejectedValue(new TypeError('secret text'));
    const log = vi.fn();
    await startConfidential(service, new CatalogSource({ bundled: BUNDLED, store: null }), log);
    await vi.waitFor(() => expect(log).toHaveBeenCalledExactlyOnceWith('refresh failed', { errorName: 'TypeError' }));
  });
});
