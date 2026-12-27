import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Sqlite from 'better-sqlite3';
import type { RunRow, RunStore, StepRow } from 'durable-runs';
import { storeContract } from 'durable-runs/testing';
import { sqliteStore } from 'durable-runs/sqlite';
import { sqliteRunStore } from '../sqliteRunStore';

vi.mock('durable-runs/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('durable-runs/sqlite')>();
  return { ...actual, sqliteStore: vi.fn(actual.sqliteStore) };
});

const dir = mkdtempSync(join(tmpdir(), 'run-store-'));
const opened: RunStore[] = [];

async function openStore(path: string): Promise<RunStore> {
  const store = sqliteRunStore(path);
  opened.push(store);
  await store.open();
  return store;
}

afterEach(() => {
  for (const store of opened.splice(0)) store.close?.();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runRow(): RunRow {
  return {
    format: 1,
    id: randomUUID(),
    kind: 'kind',
    version: 1,
    status: 'pending',
    claim: 0,
    scope: 'scope',
    subjects: ['a'],
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('sqliteRunStore', () => {
  for (const check of storeContract) {
    it(check.name, async () => {
      const path = join(dir, `${randomUUID()}.db`);
      const a = await openStore(path);
      const b = await openStore(path);
      await check.run({ a, b });
    });
  }

  it('creates the folder its file goes in', async () => {
    const path = join(dir, randomUUID(), 'runs', 'runs.db');
    const store = await openStore(path);
    const run = runRow();
    await store.create(run);
    expect((await store.get(run.id))?.run.id).toBe(run.id);
  });

  it('keeps a written run after it is closed and opened again', async () => {
    const path = join(dir, `${randomUUID()}.db`);
    const first = await openStore(path);
    const run = runRow();
    await first.create(run);
    expect(await first.claim(run.id, 0)).toBe(true);
    expect(
      await first.write(run.id, 1, {
        run: { status: 'running' },
        step: { key: 'check', status: 'completed', attempt: 1, result: { ok: true }, checkpoints: [], startedAt: 1 },
      })
    ).toBe(true);
    first.close?.();

    const second = await openStore(path);
    const found = await second.get(run.id);
    expect(found?.run.claim).toBe(1);
    expect(found?.run.status).toBe('running');
    expect(found?.steps).toEqual([
      expect.objectContaining({ key: 'check', status: 'completed', result: { ok: true } }),
    ]);
  });

  it('opens a journal written before durable-runs 0.0.2 and carries on with its run', async () => {
    // The tables and rows Boundary's own store wrote until 0.0.2. It kept the claim in its column and
    // left the copy inside `data` as it was at create.
    const path = join(dir, `${randomUUID()}.db`);
    const run = { ...runRow(), status: 'running' as const, dedupeKey: 'addon:bitwarden' };
    const step: StepRow = { key: 'check', status: 'completed', attempt: 1, result: { ok: true }, checkpoints: [], startedAt: 1 };
    const old = new Sqlite(path);
    old.pragma('journal_mode = WAL');
    old.exec(`CREATE TABLE runs (
      id TEXT PRIMARY KEY, claim INTEGER NOT NULL, kind TEXT NOT NULL, dedupe_key TEXT,
      status TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL)`);
    old.exec(`CREATE UNIQUE INDEX runs_live_dedupe ON runs (kind, dedupe_key)
      WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running', 'waiting')`);
    old.exec(`CREATE TABLE steps (
      run_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, key))`);
    old.exec(`CREATE TABLE blobs (
      run_id TEXT NOT NULL, blob_id TEXT NOT NULL, bytes BLOB NOT NULL, type TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (run_id, blob_id))`);
    old
      .prepare('INSERT INTO runs (id, claim, kind, dedupe_key, status, scope, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(run.id, 1, run.kind, run.dedupeKey, run.status, run.scope, JSON.stringify({ ...run, claim: 0 }));
    old.prepare('INSERT INTO steps (run_id, key, data) VALUES (?, ?, ?)').run(run.id, step.key, JSON.stringify(step));
    old
      .prepare('INSERT INTO blobs (run_id, blob_id, bytes, type, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(run.id, 'log', Buffer.from('line'), 'text/plain', 1000);
    old.close();

    const store = await openStore(path);
    const found = await store.get(run.id);
    expect(found?.run).toMatchObject({ id: run.id, claim: 1, status: 'running' });
    expect(found?.steps).toEqual([expect.objectContaining({ key: 'check', status: 'completed', result: { ok: true } })]);
    expect(await (await store.getBlob(run.id, 'log'))?.text()).toBe('line');
    expect((await store.list({ live: true, scope: 'scope' })).map((row) => row.id)).toEqual([run.id]);

    // A second run under the same dedupe key gets the live one back.
    expect((await store.create({ ...runRow(), dedupeKey: 'addon:bitwarden' })).id).toBe(run.id);

    expect(await store.claim(run.id, 1)).toBe(true);
    expect(await store.write(run.id, 2, { run: { status: 'completed' } })).toBe(true);
    expect((await store.get(run.id))?.run).toMatchObject({ claim: 2, status: 'completed' });
  });

  it('shares one handle between two concurrent opens', async () => {
    const path = join(dir, `${randomUUID()}.db`);
    const store = sqliteRunStore(path);
    opened.push(store);
    vi.mocked(sqliteStore).mockClear();
    await Promise.all([store.open(), store.open()]);
    expect(sqliteStore).toHaveBeenCalledTimes(1);
    const run = runRow();
    await store.create(run);
    expect((await store.get(run.id))?.run.id).toBe(run.id);
    store.close?.();
    expect(() => store.get(run.id)).toThrow('The run journal is not open.');
    // After a close it opens again.
    await store.open();
    expect((await store.get(run.id))?.run.id).toBe(run.id);
  });

  it('leaves the file in WAL mode', async () => {
    const path = join(dir, `${randomUUID()}.db`);
    await openStore(path);
    // `synchronous` is per connection and isn't visible from a second handle.
    const db = new Sqlite(path, { readonly: true });
    try {
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    } finally {
      db.close();
    }
  });
});
