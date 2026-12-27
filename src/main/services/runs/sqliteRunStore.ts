/**
 * The run journal: `durable-runs/sqlite` on a better-sqlite3 database in a file of its own.
 *
 * The package's store leaves the handle to the host, so this file opens it, sets the pragmas and
 * closes it. Tables have no prefix: until durable-runs 0.0.2 Boundary used a port of the package's
 * test store, which wrote unprefixed `runs`, `steps` and `blobs` tables with the same columns, and
 * journals written then open unchanged.
 *
 * `synchronous = FULL` keeps a committed step through a power loss as well as a crash (in WAL mode
 * `NORMAL` keeps it only through a crash).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Sqlite from 'better-sqlite3';
import type { RunStore } from 'durable-runs';
import { sqliteStore } from 'durable-runs/sqlite';

export function sqliteRunStore(path: string): RunStore {
  let db: Sqlite.Database | null = null;
  let store: RunStore | null = null;
  /** Concurrent opens share one handle; a failed open clears it so the next call tries again. */
  let opening: Promise<void> | null = null;

  const current = (): RunStore => {
    if (!store) throw new Error('The run journal is not open.');
    return store;
  };

  async function openHandle(): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    const handle = new Sqlite(path);
    try {
      handle.pragma('journal_mode = WAL');
      handle.pragma('synchronous = FULL');
      handle.pragma('busy_timeout = 2000');
      const opened = sqliteStore(handle, { prefix: '' });
      await opened.open();
      db = handle;
      store = opened;
    } catch (error) {
      handle.close();
      throw error;
    }
  }

  return {
    durable: true,
    open: () => {
      if (store) return Promise.resolve();
      opening ??= openHandle().finally(() => {
        opening = null;
      });
      return opening;
    },
    create: (run) => current().create(run),
    claim: (runId, expected) => current().claim(runId, expected),
    write: (runId, claim, change) => current().write(runId, claim, change),
    get: (runId) => current().get(runId),
    list: (filter) => current().list(filter),
    putBlob: (runId, blobId, blob) => current().putBlob(runId, blobId, blob),
    getBlob: (runId, blobId) => current().getBlob(runId, blobId),
    prune: (before) => current().prune(before),
    close: () => {
      store = null;
      db?.close();
      db = null;
    },
  };
}
