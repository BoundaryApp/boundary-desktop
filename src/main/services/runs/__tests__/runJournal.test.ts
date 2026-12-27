import { memoryStore } from 'durable-runs/memory';
import type { RunRow, RunStore, StepRow } from 'durable-runs';
import { observedStore, type JournalWrite } from '../runJournal';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/unused' } }));
vi.mock('../sqliteRunStore', () => ({ sqliteRunStore: vi.fn() }));

function row(over: Partial<RunRow> = {}): RunRow {
  return {
    format: 1,
    id: 'r1',
    kind: 'demo.kind',
    version: 1,
    status: 'running',
    claim: 0,
    scope: 's',
    subjects: ['a', 'b'],
    input: { secret: 'in' },
    createdAt: 1000,
    updatedAt: 1000,
    ...over,
  };
}

function step(over: Partial<StepRow> = {}): StepRow {
  return {
    key: 'mount',
    status: 'started',
    attempt: 1,
    result: { secret: 'out' },
    checkpoints: [{ one: 1, two: 2 }, { two: 3, three: 3 }, 'text', null, [1]],
    startedAt: 1001,
    ...over,
  };
}

function setup(observer: ((w: JournalWrite) => void) | null) {
  const store = observedStore(memoryStore(), () => observer);
  return store;
}

describe('observedStore', () => {
  it('reports a create after it resolves, with metadata only', async () => {
    const seen: JournalWrite[] = [];
    const store = setup((w) => seen.push(w));
    await store.open();
    await store.create(row());
    expect(seen).toEqual([{ op: 'create', runId: 'r1', kind: 'demo.kind', subjects: ['a', 'b'], createdAt: 1000 }]);
  });

  it('reports a write with the step key, status, attempt, checkpoint count and the union of object keys', async () => {
    const seen: JournalWrite[] = [];
    const store = setup((w) => seen.push(w));
    await store.open();
    await store.create(row());
    seen.length = 0;
    const ok = await store.write('r1', 0, { run: { status: 'waiting', waitingFor: 'answer' }, step: step() });
    expect(ok).toBe(true);
    expect(seen).toEqual([
      {
        op: 'write',
        runId: 'r1',
        kind: 'demo.kind',
        subjects: ['a', 'b'],
        createdAt: 1000,
        run: { status: 'waiting', waitingFor: 'answer' },
        step: { key: 'mount', status: 'started', attempt: 1, checkpoints: 5, checkpointKeys: ['one', 'two', 'three'] },
      },
    ]);
    expect(JSON.stringify(seen)).not.toContain('secret');
  });

  it('gives null kind and no subjects for a run this process did not create', async () => {
    const inner = memoryStore();
    await inner.open();
    await inner.create(row());
    const seen: JournalWrite[] = [];
    const store = observedStore(inner, () => (w) => seen.push(w));
    await store.write('r1', 0, { step: step({ checkpoints: [] }) });
    expect(seen[0]).toMatchObject({ op: 'write', kind: null, subjects: [], createdAt: null });
    expect(seen[0].run).toBeUndefined();
  });

  it('does not report a refused write', async () => {
    const seen: JournalWrite[] = [];
    const store = setup((w) => seen.push(w));
    await store.open();
    await store.create(row());
    seen.length = 0;
    const ok = await store.write('r1', 99, { step: step() });
    expect(ok).toBe(false);
    expect(seen).toEqual([]);
  });

  it('does not change the answer when the observer throws', async () => {
    const store = setup(() => {
      throw new Error('boom');
    });
    await store.open();
    const created = await store.create(row());
    expect(created.id).toBe('r1');
    await expect(store.write('r1', 0, { step: step() })).resolves.toBe(true);
  });

  it('calls nothing when there is no observer, and picks up one set later', async () => {
    let current: ((w: JournalWrite) => void) | null = null;
    const store = observedStore(memoryStore(), () => current);
    await store.open();
    await store.create(row());
    const seen: JournalWrite[] = [];
    current = (w) => seen.push(w);
    await store.write('r1', 0, { step: step() });
    expect(seen).toHaveLength(1);
  });

  it('reads nothing of a write when there is no observer', async () => {
    const inner = memoryStore();
    const store = observedStore({ ...inner, write: async () => true }, () => null);
    const read = vi.fn();
    const watched = new Proxy(step(), {
      get(target, key, receiver) {
        read(key);
        return Reflect.get(target, key, receiver);
      },
    });
    await expect(store.write('r1', 0, { step: watched })).resolves.toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it('passes the other methods through', async () => {
    const inner = memoryStore();
    const store: RunStore = observedStore(inner, () => null);
    expect(store.durable).toBe(inner.durable);
    await store.open();
    await store.create(row());
    expect((await store.get('r1'))?.run.id).toBe('r1');
    expect(await store.list({ kind: 'demo.kind' })).toHaveLength(1);
    expect(await store.claim('r1', 0)).toBe(true);
    await store.putBlob('r1', 'b', new Blob(['x']));
    expect(await store.getBlob('r1', 'b')).not.toBeNull();
    await store.prune({ terminal: 0, failed: 0 });
  });
});
