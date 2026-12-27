import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConfidentialCatalog } from '../../../../shared/types/confidential';
import { discard, parseJson, readBoundedBytes } from './adapterKit';
import { parseCatalog, type CatalogDrop } from './catalog';
import { openEnvelope } from './catalogEnvelope';
import { createSerialQueue } from '../../../../shared/utils/serialQueue';
import { errorName } from '../../../../shared/utils/errorText';
import { writeFileAtomic } from '../../../fsAtomic';

/**
 * Fetches, verifies and keeps Boundary's signed confidential provider catalog (ADR 0047 §4).
 * Only a catalog signed by a pinned key, that parses, and that is newer than both the one kept and
 * the build's own (`baselinePublishedAt`) is written. The copy on disk is verified again when
 * loaded, so an edited file is ignored. An older catalog with a valid signature is refused, so a
 * replayed old list can't put back old prices or trust levels. A fetched catalog dated more than a
 * day ahead is refused too, since one bad date would block every later catalog.
 *
 * The file is `catalogEnvelope.ts`'s, on disk as published, replaced by a single rename. Refreshes
 * run one at a time, and each fetch gives up after `CATALOG_FETCH_TIMEOUT_MS`, so a hung server
 * can't hold the queue.
 */

/** Prices older than this, measured from the catalog's `publishedAt`, are marked stale. */
export const CATALOG_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** How long one refresh waits for the catalog. */
export const CATALOG_FETCH_TIMEOUT_MS = 30_000;

/** The largest response read, in bytes. */
export const CATALOG_SIZE_LIMIT = 1_048_576;

/** How far ahead of the computer's clock a fetched catalog may be dated. */
export const CATALOG_FUTURE_LIMIT_MS = 86_400_000;

const CATALOG_FILE = 'confidential-catalog.json';

export type CatalogRefreshStatus = 'updated' | 'unchanged' | 'bad-signature' | 'rollback' | 'future' | 'invalid' | 'unreachable';

export interface CatalogSnapshot {
  catalog: ConfidentialCatalog | null;
  publishedAt: string | null;
  stale: boolean;
  lastRefresh: { status: CatalogRefreshStatus; at: number } | null;
  dropped: CatalogDrop[];
}

export interface CatalogStoreOptions {
  dir: string;
  url: string;
  /** SPKI PEM. A catalog signed by any of them is accepted. */
  publicKeys: readonly string[];
  /** The bundled catalog's date: a fetched catalog must be newer. Null for none. */
  baselinePublishedAt: string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Metadata only: status and dates. */
  log?: (message: string, data?: Record<string, unknown>) => void;
}

export class CatalogStore {
  private catalog: ConfidentialCatalog | null = null;
  private dropped: CatalogDrop[] = [];
  private lastRefresh: CatalogSnapshot['lastRefresh'] = null;
  private loaded = false;
  private readonly serial = createSerialQueue();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: CatalogStoreOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  snapshot(): CatalogSnapshot {
    const publishedAt = this.catalog?.publishedAt ?? null;
    return {
      catalog: this.catalog,
      publishedAt,
      stale: publishedAt !== null && this.now() - Date.parse(publishedAt) > CATALOG_STALE_AFTER_MS,
      lastRefresh: this.lastRefresh,
      dropped: this.dropped,
    };
  }

  /**
   * Reads the kept catalog. A missing file is no catalog; one that isn't as signed is ignored. Its
   * date isn't compared with the clock, so a wrong clock can't discard it.
   */
  async load(): Promise<CatalogSnapshot> {
    this.loaded = true;
    let bytes: Buffer;
    try {
      bytes = await readFile(join(this.opts.dir, CATALOG_FILE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.record('bad-signature');
      return this.snapshot();
    }
    const opened = openEnvelope(bytes, this.opts.publicKeys);
    if (opened.ok === false) {
      // Boundary wrote this file, so one that no longer opens was changed since.
      this.record('bad-signature');
      return this.snapshot();
    }
    const checked = this.parse(opened.body);
    if (checked === null) {
      this.record('invalid');
    } else {
      this.catalog = checked.catalog;
      this.dropped = checked.dropped;
    }
    return this.snapshot();
  }

  /** Runs after any refresh already in progress, so each compares against the last one's result. */
  refresh(): Promise<CatalogSnapshot> {
    return this.serial(() => this.refreshNow());
  }

  /** Loads the kept copy first if nothing has, so the rollback check always has it to compare. */
  private async refreshNow(): Promise<CatalogSnapshot> {
    if (!this.loaded) await this.load();
    let bytes: Uint8Array | null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CATALOG_FETCH_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(this.opts.url, { signal: controller.signal, cache: 'no-store', credentials: 'omit' });
      if (!res.ok) {
        discard(res);
        return this.record('unreachable');
      }
      bytes = await readBoundedBytes(res, CATALOG_SIZE_LIMIT, controller.signal);
      if (controller.signal.aborted) return this.record('unreachable');
    } catch {
      return this.record('unreachable');
    } finally {
      clearTimeout(timer);
    }
    if (bytes === null) return this.record('invalid');
    const opened = openEnvelope(bytes, this.opts.publicKeys);
    if (opened.ok === false) return this.record(opened.status);
    const checked = this.parse(opened.body);
    if (checked === null) return this.record('invalid');
    const offered = Date.parse(checked.catalog.publishedAt);
    if (offered - this.now() > CATALOG_FUTURE_LIMIT_MS) return this.record('future');
    const floor = this.newestKnown();
    if (floor !== null && offered === floor) return this.record('unchanged');
    if (floor !== null && offered < floor) return this.record('rollback');
    this.catalog = checked.catalog;
    this.dropped = checked.dropped;
    await this.write(bytes);
    return this.record('updated');
  }

  /** The later of the kept catalog's date and the baseline's, or null with neither. */
  private newestKnown(): number | null {
    const dates = [this.catalog?.publishedAt, this.opts.baselinePublishedAt].flatMap((date) => (date ? [Date.parse(date)] : []));
    return dates.length > 0 ? Math.max(...dates) : null;
  }

  private parse(body: Buffer): { catalog: ConfidentialCatalog; dropped: CatalogDrop[] } | null {
    const parsed = parseCatalog(parseJson(body.toString('utf8')));
    return parsed.ok === true ? parsed : null;
  }

  /**
   * Keeps the file as fetched, beside its final name and then renamed into place in one step. A
   * disk that refuses it costs only the copy for the next start.
   */
  private async write(bytes: Uint8Array): Promise<void> {
    try {
      await mkdir(this.opts.dir, { recursive: true });
      await writeFileAtomic(join(this.opts.dir, CATALOG_FILE), bytes);
    } catch (error) {
      this.opts.log?.('confidential catalog not kept', { errorName: errorName(error) });
    }
  }

  private record(status: CatalogRefreshStatus): CatalogSnapshot {
    this.lastRefresh = { status, at: this.now() };
    this.opts.log?.('confidential catalog', { status, publishedAt: this.catalog?.publishedAt ?? null });
    return this.snapshot();
  }
}
