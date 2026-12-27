/** The one run journal under user data, shared by every run host in the main process (ADR 0085). */
import { join } from 'node:path';
import { app } from 'electron';
import type { RunChange, RunRow, RunStore } from 'durable-runs';
import { sqliteRunStore } from './sqliteRunStore';
import { isRecord } from '../../../shared/utils/isRecord';

/**
 * Observe committed journal writes: metadata only, for tooling that needs to act at a known write.
 * Inputs, outputs and step results are never included; checkpoints appear as a count and the
 * keys of the ones that are plain objects.
 */
export interface JournalWrite {
  op: 'create' | 'write';
  runId: string;
  /** From this process's create; null when unknown. */
  kind: string | null;
  subjects: string[];
  createdAt: number | null;
  run?: { status?: string; waitingFor?: string | null };
  step?: {
    key: string;
    status: 'started' | 'completed' | 'failed';
    attempt: number;
    checkpoints: number;
    checkpointKeys: string[];
  };
}

type JournalObserver = (write: JournalWrite) => void;

let observer: JournalObserver | null = null;

/** Sets the one observer of committed writes, or clears it with null. */
export function setJournalObserver(next: JournalObserver | null): void {
  observer = next;
}

function describeRun(change: RunChange['run']): JournalWrite['run'] | undefined {
  if (!change) return undefined;
  const out: NonNullable<JournalWrite['run']> = {};
  if (change.status !== undefined) out.status = change.status;
  if (change.waitingFor !== undefined) out.waitingFor = change.waitingFor;
  return out;
}

function describeStep(step: RunChange['step']): JournalWrite['step'] | undefined {
  if (!step) return undefined;
  const keys = new Set<string>();
  for (const checkpoint of step.checkpoints) {
    if (isRecord(checkpoint)) for (const key of Object.keys(checkpoint)) keys.add(key);
  }
  return {
    key: step.key,
    status: step.status,
    attempt: step.attempt,
    checkpoints: step.checkpoints.length,
    checkpointKeys: [...keys],
  };
}

/** Wraps a store so each committed create and write is reported to the current observer. */
export function observedStore(store: RunStore, current: () => JournalObserver | null): RunStore {
  const known = new Map<string, { kind: string; subjects: string[]; createdAt: number }>();
  const notify = (target: JournalObserver, write: JournalWrite): void => {
    try {
      target(write);
    } catch {
      // An observer never changes what the store answers.
    }
  };
  return {
    get durable() {
      return store.durable;
    },
    open: () => store.open(),
    async create(run: RunRow) {
      const created = await store.create(run);
      known.set(created.id, { kind: created.kind, subjects: [...created.subjects], createdAt: created.createdAt });
      const target = current();
      if (target) {
        notify(target, {
          op: 'create',
          runId: created.id,
          kind: created.kind,
          subjects: [...created.subjects],
          createdAt: created.createdAt,
        });
      }
      return created;
    },
    claim: (runId, expected) => store.claim(runId, expected),
    async write(runId, claim, change) {
      const ok = await store.write(runId, claim, change);
      // With no observer, nothing is described.
      const target = ok ? current() : null;
      if (target) {
        const meta = known.get(runId);
        const write: JournalWrite = {
          op: 'write',
          runId,
          kind: meta?.kind ?? null,
          subjects: meta ? [...meta.subjects] : [],
          createdAt: meta?.createdAt ?? null,
        };
        const run = describeRun(change.run);
        if (run) write.run = run;
        const step = describeStep(change.step);
        if (step) write.step = step;
        notify(target, write);
      }
      return ok;
    },
    get: (runId) => store.get(runId),
    list: (filter) => store.list(filter),
    putBlob: (runId, blobId, blob) => store.putBlob(runId, blobId, blob),
    getBlob: (runId, blobId) => store.getBlob(runId, blobId),
    prune: (before) => store.prune(before),
    close: store.close ? () => store.close?.() : undefined,
  };
}

let shared: RunStore | null = null;

/** One store per process: each run host gets its own engine and scope over it. */
export function getRunJournal(): RunStore {
  shared ??= observedStore(sqliteRunStore(join(app.getPath('userData'), 'runs', 'runs.db')), () => observer);
  return shared;
}
