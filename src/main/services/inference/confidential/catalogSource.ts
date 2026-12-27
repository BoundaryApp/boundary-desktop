import type { ConfidentialCatalog } from '../../../../shared/types/confidential';
import { CATALOG_STALE_AFTER_MS, type CatalogSnapshot, type CatalogStore } from './catalogStore';
import { effectiveCatalog } from './effectiveCatalog';

/**
 * The confidential catalog the running app uses, and when it looks for a newer one (ADR 0047 §4).
 * It merges the bundled catalog with the published one a `CatalogStore` keeps. Without a store it
 * serves the bundled catalog and never fetches.
 */

const HOUR_MS = 60 * 60 * 1000;
const FETCH_EVERY_MS = 6 * HOUR_MS;
/** The least time between the last fetch and one that a check's unreviewed release asks for. */
const UNREVIEWED_FETCH_GAP_MS = 10 * 60 * 1000;

export interface CatalogSourceHandlers {
  /** The catalog in use changed. The receiver checks the providers again. */
  onChange(previous: ConfidentialCatalog, next: ConfidentialCatalog): void;
  /** Check every added provider, on the catalog in use. */
  recheck(): void;
  /** Check the unpinned providers again, on the same catalog. */
  recheckUnpinned(): void;
  /** Settings' stale or signature warning changed while the catalog didn't. */
  onNotices(): void;
  /** Whether an added provider is refused because the catalog doesn't pin its release. */
  anyUnpinned(): boolean;
}

export class CatalogSource {
  private readonly bundled: ConfidentialCatalog;
  private readonly store: Pick<CatalogStore, 'load' | 'refresh' | 'snapshot'> | null;
  private readonly now: () => number;
  private inUse: ConfidentialCatalog;
  /** The catalog the handlers last heard of. */
  private reported: ConfidentialCatalog;
  /** The warnings the handlers last heard of. */
  private reportedNotices = '';
  private handlers: CatalogSourceHandlers | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastFetchAt: number | null = null;
  /** A fetch has finished this run. Until then a kept file's own trouble isn't shown. */
  private fetched = false;

  constructor(opts: { bundled: ConfidentialCatalog; store: Pick<CatalogStore, 'load' | 'refresh' | 'snapshot'> | null; now?: () => number }) {
    this.bundled = opts.bundled;
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
    this.inUse = opts.bundled;
    this.reported = opts.bundled;
  }

  snapshot(): CatalogSnapshot {
    const kept = this.store?.snapshot() ?? null;
    return {
      catalog: this.inUse,
      publishedAt: this.inUse.publishedAt,
      stale: this.fetched && this.now() - Date.parse(this.inUse.publishedAt) > CATALOG_STALE_AFTER_MS,
      lastRefresh: this.fetched ? (kept?.lastRefresh ?? null) : null,
      dropped: kept?.dropped ?? [],
    };
  }

  /** A provider's name in the bundled catalog, which still lists one the published catalog withdrew. */
  bundledName(id: string): string | null {
    return this.bundled.providers.find((provider) => provider.id === id)?.name ?? null;
  }

  /** Reads the kept catalog, so the first checks run on its pins. */
  async load(): Promise<void> {
    if (!this.store) return;
    try {
      this.merge(await this.store.load());
    } catch {
      // The bundled catalog stands.
    }
  }

  /**
   * Has the providers checked once, on the catalog in use now, then fetches at once, every 6 hours,
   * and every hour while a provider is refused for an unpinned release.
   */
  start(handlers: CatalogSourceHandlers): void {
    this.stop();
    this.handlers = handlers;
    this.reportedNotices = this.notices();
    if (!this.announce()) handlers.recheck();
    if (!this.store) return;
    this.timer = setInterval(() => void this.tick(), HOUR_MS);
    this.timer.unref?.();
    void this.refresh();
  }

  async refresh(): Promise<void> {
    await this.fetchAndAnnounce();
  }

  /** A check found a release the catalog doesn't pin; a newer catalog may. */
  releaseUnreviewed(): void {
    // Before `start`, its own fetch is still to come.
    if (!this.handlers) return;
    if (this.lastFetchAt !== null && this.now() - this.lastFetchAt < UNREVIEWED_FETCH_GAP_MS) return;
    void this.refresh();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.handlers = null;
  }

  private async tick(): Promise<void> {
    const unpinned = this.handlers?.anyUnpinned() ?? false;
    // Half a tick of slack, so a timer that fires a little early doesn't wait another hour.
    const due = this.lastFetchAt === null || this.now() - this.lastFetchAt >= FETCH_EVERY_MS - HOUR_MS / 2;
    // The list goes stale by the clock, with or without a fetch.
    if (!unpinned && !due) return this.announceNotices();
    const changed = await this.fetchAndAnnounce();
    if (unpinned && !changed) this.handlers?.recheckUnpinned();
  }

  /** Fetches once. True when the handlers were told of a changed catalog. */
  private async fetchAndAnnounce(): Promise<boolean> {
    if (!this.store) return false;
    this.lastFetchAt = this.now();
    try {
      this.merge(await this.store.refresh());
    } catch {
      // The store logs its own failures; the catalog in use stands.
    }
    this.fetched = true;
    if (this.announce()) return true;
    this.announceNotices();
    return false;
  }

  /** Tells the handlers when Settings' warnings aren't the ones they last heard of. */
  private announceNotices(): void {
    const notices = this.notices();
    if (!this.handlers || notices === this.reportedNotices) return;
    this.reportedNotices = notices;
    this.handlers.onNotices();
  }

  private notices(): string {
    const { stale, lastRefresh } = this.snapshot();
    return `${stale} ${lastRefresh?.status === 'bad-signature'}`;
  }

  private merge(kept: CatalogSnapshot): void {
    this.inUse = effectiveCatalog(this.bundled, kept.catalog);
  }

  /** Tells the handlers when the catalog in use isn't the one they last heard of. */
  private announce(): boolean {
    if (!this.handlers || JSON.stringify(this.inUse) === JSON.stringify(this.reported)) return false;
    const previous = this.reported;
    this.reported = this.inUse;
    this.reportedNotices = this.notices();
    this.handlers.onChange(previous, this.inUse);
    return true;
  }
}
