import { readCheckpoint, type RelaunchRecord, type RunCheckpoint } from '../core';

/** What the host wrote just before it ended its own process for a run's relaunch step. */
export interface EndRecord {
  run: string;
  step: string;
  end: 'quit' | 'kill';
  at: number;
  pid: number;
  /** Where a cut-off ended the process, as the host described it. */
  cut?: Record<string, string>;
}

/** A conducted run as stored between two processes: the runner's checkpoint and what the host carries. */
export interface StoredRun {
  checkpoint: RunCheckpoint;
  run: string;
  packageId: string;
  hash: string;
  appVersion: string;
  startedAt: number;
  /** The driver's `saveRun` state; null when it has none. */
  driver: unknown;
  /** The keeps backup's `saveRun` state; null when it has none. */
  keeps: unknown;
  /** When the destructive warning was confirmed; null when it wasn't asked. */
  confirmedAt: number | null;
  /** The start's Ask me before my steps, so approvals keep asking after the restart. */
  askOwnSteps?: true;
}

/** Where the host keeps the stored run and the end record. */
export interface RunCheckpointStore {
  /** Atomic and synchronous. */
  write(run: StoredRun): void;
  /** The stored JSON, or null. */
  read(): unknown;
  /** The end record JSON, or null. */
  readEnd(): unknown;
  /** Deletes both the stored run and the end record. */
  clear(): void;
}

/** The longest a run may wait between the end record and the next launch and still continue. */
export const RESUME_LIMIT_MS = 30 * 60_000;

export type ResumeDecision =
  | { continue: true; relaunch: RelaunchRecord }
  | { continue: false; reason: 'unexpected' | 'mismatch' | 'too-late' | 'version' | 'package' };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringMap = (v: unknown): v is Record<string, string> => isRecord(v) && Object.values(v).every((x) => typeof x === 'string');

/** The stored run a value holds, or null when its shape is wrong. */
export function readStoredRun(value: unknown): StoredRun | null {
  if (!isRecord(value)) return null;
  const { checkpoint, run, packageId, hash, appVersion, startedAt, confirmedAt, askOwnSteps } = value;
  if (readCheckpoint(checkpoint) === null) return null;
  if (typeof run !== 'string' || typeof packageId !== 'string' || typeof hash !== 'string' || typeof appVersion !== 'string') return null;
  if (typeof startedAt !== 'number') return null;
  if (confirmedAt !== null && typeof confirmedAt !== 'number') return null;
  if (askOwnSteps !== undefined && askOwnSteps !== true) return null;
  return { ...(value as unknown as StoredRun), driver: value.driver ?? null, keeps: value.keeps ?? null };
}

/** The end record a value holds, or null when its shape is wrong. */
export function readEndRecord(value: unknown): EndRecord | null {
  if (!isRecord(value)) return null;
  const { run, step, end, at, pid, cut } = value;
  if (typeof run !== 'string' || typeof step !== 'string' || (end !== 'quit' && end !== 'kill')) return null;
  if (typeof at !== 'number' || typeof pid !== 'number') return null;
  if (cut === undefined) return { run, step, end, at, pid };
  return isStringMap(cut) ? { run, step, end, at, pid, cut } : null;
}

/**
 * Whether a stored run continues at this launch: only when the run expected to end (`ending` set),
 * the end record names that run and step, the package hash and app version are unchanged, and the
 * launch came within `RESUME_LIMIT_MS` of the end. `now.hash` is null when the package is gone.
 */
export function decideResume(stored: StoredRun, end: EndRecord | null, now: { at: number; appVersion: string; hash: string | null }): ResumeDecision {
  const ending = stored.checkpoint.ending;
  if (ending === undefined || end === null) return { continue: false, reason: 'unexpected' };
  if (end.run !== stored.run || end.step !== ending) return { continue: false, reason: 'mismatch' };
  if (now.hash === null || now.hash !== stored.hash) return { continue: false, reason: 'package' };
  if (now.appVersion !== stored.appVersion) return { continue: false, reason: 'version' };
  const downMs = now.at - end.at;
  if (downMs < 0 || downMs > RESUME_LIMIT_MS) return { continue: false, reason: 'too-late' };
  return {
    continue: true,
    relaunch: { step: end.step, end: end.end, ...(end.cut !== undefined ? { cut: end.cut } : {}), endedAt: end.at, backAt: now.at, downMs },
  };
}
