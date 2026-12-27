import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfidentialCatalog } from '../../../../../shared/types/confidential';
import { CatalogSource } from '../catalogSource';
import { CATALOG_STALE_AFTER_MS, type CatalogRefreshStatus, type CatalogSnapshot } from '../catalogStore';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const START = Date.parse('2026-12-02T12:00:00Z');

function catalog(publishedAt: string, reason = 'reason'): ConfidentialCatalog {
  return {
    format: 1,
    publishedAt,
    models: [],
    providers: [{ id: 'near', name: 'NEAR AI', level: 'B', levelReason: reason, keyUrl: 'https://example.com', billing: 'Prepaid', offers: {} }],
  };
}

const BUNDLED = catalog('2026-12-01T00:00:00Z');
const NEWER = catalog('2026-12-02T00:00:00Z', 'newer');
const NEWEST = catalog('2026-12-02T06:00:00Z', 'newest');

/** A store that holds what it is told to; each `refresh` answers the next result, then repeats the last. */
function fakeStore(kept: ConfidentialCatalog | null, results: { status: CatalogRefreshStatus; catalog?: ConfidentialCatalog }[] = [{ status: 'unchanged' }]) {
  let current: ConfidentialCatalog | null = null;
  let lastRefresh: CatalogSnapshot['lastRefresh'] = null;
  const snapshot = (): CatalogSnapshot => ({ catalog: current, publishedAt: current?.publishedAt ?? null, stale: false, lastRefresh, dropped: [] });
  let calls = 0;
  return {
    snapshot,
    load: vi.fn(async () => {
      current = kept;
      return snapshot();
    }),
    refresh: vi.fn(async () => {
      const result = results[Math.min(calls++, results.length - 1)];
      if (result.catalog) current = result.catalog;
      lastRefresh = { status: result.status, at: Date.now() };
      return snapshot();
    }),
    setLastRefresh: (status: CatalogRefreshStatus) => {
      lastRefresh = { status, at: Date.now() };
    },
  };
}

function handlers(unpinned = false) {
  return { onChange: vi.fn(), recheck: vi.fn(), recheckUnpinned: vi.fn(), onNotices: vi.fn(), anyUnpinned: vi.fn(() => unpinned) };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

describe('CatalogSource', () => {
  it('uses the kept catalog when the first fetch fails', async () => {
    const source = new CatalogSource({ bundled: BUNDLED, store: fakeStore(NEWER, [{ status: 'unreachable' }]) });
    await source.load();
    source.start(handlers());
    await settle();
    expect(source.snapshot()).toMatchObject({ catalog: NEWER, publishedAt: NEWER.publishedAt, stale: false, lastRefresh: { status: 'unreachable' } });
    source.stop();
  });

  it('shows no signature failure for a kept file that didn’t open, until a fetch has one', async () => {
    const store = fakeStore(null, [{ status: 'bad-signature' }]);
    const source = new CatalogSource({ bundled: BUNDLED, store });
    await source.load();
    store.setLastRefresh('bad-signature');
    expect(source.snapshot().lastRefresh).toBeNull();
    await source.refresh();
    expect(source.snapshot().lastRefresh?.status).toBe('bad-signature');
  });

  it('uses the bundled catalog when it is newer than the kept one', async () => {
    const source = new CatalogSource({ bundled: NEWEST, store: fakeStore(NEWER) });
    await source.load();
    expect(source.snapshot().catalog).toEqual(NEWEST);
  });

  it('calls onChange only when the catalog in use changed, and checks the providers once on start otherwise', async () => {
    const store = fakeStore(null, [{ status: 'unchanged' }, { status: 'updated', catalog: NEWER }, { status: 'unchanged' }]);
    const source = new CatalogSource({ bundled: BUNDLED, store });
    const h = handlers();
    await source.load();
    source.start(h);
    await settle();
    expect(h.onChange).not.toHaveBeenCalled();
    expect(h.recheck).toHaveBeenCalledTimes(1);
    await source.refresh();
    expect(h.onChange).toHaveBeenCalledExactlyOnceWith(BUNDLED, NEWER);
    await source.refresh();
    expect(h.onChange).toHaveBeenCalledTimes(1);
    expect(h.recheck).toHaveBeenCalledTimes(1);
    source.stop();
  });

  it('counts a load that changed the catalog as a change, without a second check on start', async () => {
    const source = new CatalogSource({ bundled: BUNDLED, store: fakeStore(NEWER) });
    const h = handlers();
    await source.load();
    source.start(h);
    await settle();
    expect(h.onChange).toHaveBeenCalledExactlyOnceWith(BUNDLED, NEWER);
    expect(h.recheck).not.toHaveBeenCalled();
    source.stop();
  });

  it('fetches on start and every 6 hours', async () => {
    const store = fakeStore(null);
    const source = new CatalogSource({ bundled: BUNDLED, store });
    source.start(handlers());
    await settle();
    expect(store.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(store.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(store.refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(6 * HOUR);
    expect(store.refresh).toHaveBeenCalledTimes(3);
    source.stop();
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(store.refresh).toHaveBeenCalledTimes(3);
  });

  it('fetches and rechecks every hour while a provider is unpinned', async () => {
    const store = fakeStore(null, [{ status: 'unchanged' }]);
    const source = new CatalogSource({ bundled: BUNDLED, store });
    const h = handlers(true);
    source.start(h);
    await settle();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(store.refresh).toHaveBeenCalledTimes(3);
    expect(h.recheckUnpinned).toHaveBeenCalledTimes(2);
    h.anyUnpinned.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(store.refresh).toHaveBeenCalledTimes(3);
    expect(h.recheckUnpinned).toHaveBeenCalledTimes(2);
    source.stop();
  });

  it('leaves the recheck to onChange when the hourly fetch brings a new catalog', async () => {
    const source = new CatalogSource({ bundled: BUNDLED, store: fakeStore(null, [{ status: 'unchanged' }, { status: 'updated', catalog: NEWER }]) });
    const h = handlers(true);
    source.start(h);
    await settle();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(h.onChange).toHaveBeenCalledTimes(1);
    expect(h.recheckUnpinned).not.toHaveBeenCalled();
    source.stop();
  });

  it('fetches once for repeated unreviewed releases within 10 minutes', async () => {
    const store = fakeStore(null);
    const source = new CatalogSource({ bundled: BUNDLED, store });
    source.releaseUnreviewed();
    expect(store.refresh).not.toHaveBeenCalled(); // `start` fetches anyway
    source.start(handlers());
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    source.releaseUnreviewed();
    expect(store.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    source.releaseUnreviewed();
    source.releaseUnreviewed();
    await settle();
    expect(store.refresh).toHaveBeenCalledTimes(2);
    source.stop();
  });

  it('is stale only after a fetch attempt, 7 days past the date in use', async () => {
    const source = new CatalogSource({ bundled: BUNDLED, store: fakeStore(null, [{ status: 'unreachable' }]) });
    vi.setSystemTime(Date.parse(BUNDLED.publishedAt) + CATALOG_STALE_AFTER_MS + 1);
    expect(source.snapshot().stale).toBe(false);
    await source.refresh();
    expect(source.snapshot().stale).toBe(true);
    vi.setSystemTime(Date.parse(BUNDLED.publishedAt) + CATALOG_STALE_AFTER_MS);
    expect(source.snapshot().stale).toBe(false);
  });

  it('says once when a fetch changes what Settings warns about but not the catalog', async () => {
    const source = new CatalogSource({ bundled: BUNDLED, store: fakeStore(null, [{ status: 'unchanged' }, { status: 'bad-signature' }, { status: 'bad-signature' }, { status: 'unchanged' }]) });
    const h = handlers();
    source.start(h);
    await settle();
    expect(h.onNotices).not.toHaveBeenCalled();
    await source.refresh();
    await source.refresh();
    expect(h.onNotices).toHaveBeenCalledTimes(1);
    await source.refresh();
    expect(h.onNotices).toHaveBeenCalledTimes(2);
    source.stop();
  });

  it('says when the list goes stale in an app left running with no fetch getting through', async () => {
    const source = new CatalogSource({ bundled: BUNDLED, store: fakeStore(null, [{ status: 'unreachable' }]) });
    const h = handlers();
    source.start(h);
    await vi.advanceTimersByTimeAsync(5 * 24 * HOUR);
    expect(h.onNotices).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4 * 24 * HOUR);
    expect(source.snapshot().stale).toBe(true);
    expect(h.onNotices).toHaveBeenCalledTimes(1);
    source.stop();
  });

  it('keeps going when the store throws', async () => {
    const store = fakeStore(null);
    store.load.mockRejectedValue(new Error('disk'));
    store.refresh.mockRejectedValue(new Error('disk'));
    const source = new CatalogSource({ bundled: BUNDLED, store });
    await expect(source.load()).resolves.toBeUndefined();
    await expect(source.refresh()).resolves.toBeUndefined();
    expect(source.snapshot().catalog).toBe(BUNDLED);
  });

  it('never fetches or goes stale without a store', async () => {
    const source = new CatalogSource({ bundled: BUNDLED, store: null });
    const h = handlers(true);
    await source.load();
    source.start(h);
    source.releaseUnreviewed();
    await source.refresh();
    expect(h.recheck).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * 24 * HOUR);
    expect(source.snapshot()).toEqual({ catalog: BUNDLED, publishedAt: BUNDLED.publishedAt, stale: false, lastRefresh: null, dropped: [] });
    expect(h.onChange).not.toHaveBeenCalled();
  });
});
