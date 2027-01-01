/**
 * The progress bridge (ADR 0085 §3, §8): builds each run's progress view from the engine's run
 * views, the journal's step results and the run's live reports, for the renderer and for run
 * types that keep a view of their own.
 *
 * Each run type gives the bridge its planned view steps, each in the journal step that does its
 * work. A journal step can hold several view steps; a report naming one moves the running step
 * inside its journal step. The package's own `plan` (durable-runs 0.0.4) lists journal steps only,
 * so it can't replace this mapping.
 *
 * Reports are held here as well as passed to `scope.report`: the bridge needs the last report per
 * journal step and the bytes per view step, which the engine's single `progress` field doesn't
 * keep. Reports live in memory only, so after a relaunch a run's steps come back from the journal
 * without the old detail line.
 *
 * A view is shown only once the bridge has the result of every finished step it lists, so a step
 * that returned a failure never shows as done in between. Listed: live runs in the engine's
 * scope, and runs this process started or saw live, until dismissed. A run that ended before this
 * launch isn't listed, and an ended run stays listed after the engine stops listing it (pruned,
 * or another stack location selected).
 */
import { isLive, type RunEvent, type Runs, type RunStatus, type RunView, type StepScope, type StepSummary } from 'durable-runs';
import type { ProgressFailure, ProgressReport, ProgressStep, RunProgressView } from '../../../shared/types/runs';

/** One view step, and the journal step whose work it is part of. */
export interface PlannedStep {
  id: string;
  journal: string;
}

/** A failure a step returned as its result, or a run as its output. `step` null: the step it was on. */
export interface FailureValue {
  step: string | null;
  message: string;
  logTail: string[];
  /** Facts the screen reads beside the message, passed to the view's `error.extra`. */
  extra?: Record<string, unknown>;
  /**
   * A later journal step cleans up after this failure. The step shows it at once; the view's
   * `error` waits until the run has ended, and is the later step's own when that fails too.
   */
  continues?: boolean;
}

/** What a finished journal step's result says about one of the view steps in its group. */
export type StepNote = { detail?: string; bytes?: { done: number; total: number }; extra?: Record<string, unknown> };

/** What the bridge needs from a run type, kept beside its definition. */
export interface RunProgressType {
  kind: string;
  /** The view steps in order. `results` holds the results of the journal steps that finished. */
  plan(input: unknown, results: ReadonlyMap<string, unknown>): PlannedStep[];
  /** Facts from the run's input the screen reads, such as an update's version. */
  facts?(input: unknown): Record<string, unknown>;
  /** A finished journal step's note, shown on the last view step in it. */
  detail?(journalKey: string, result: unknown): string | undefined;
  /** Notes by view step id from a finished journal step's result, for any view step in its group. */
  notes?(journalKey: string, result: unknown): Record<string, StepNote> | undefined;
  /**
   * The failure a `waiting` run shows, such as a reconcile that couldn't tell (`waitingFor`
   * `answer`). `journalKey` is the journal step started and unfinished, or null.
   */
  waitingFailure?(input: unknown, waitingFor: string, journalKey: string | null): FailureValue | null;
  /** False when Try again can't redo a run with this input; left out, it can. */
  retryable?(input: unknown): boolean;
  /** The failure a finished journal step returned as its result, if any. */
  stepFailure?(journalKey: string, result: unknown): FailureValue | null;
  /** The failure a completed run's output carries when no step result does, if any. */
  runFailure?(output: unknown): FailureValue | null;
}

export type RunsForProgress = Pick<Runs, 'snapshot' | 'subscribe' | 'get' | 'stop' | 'retry' | 'abandon' | 'dismiss'>;

export interface RunProgress {
  /** The listed views, newest first. */
  list(): RunProgressView[];
  view(runId: string): RunProgressView | null;
  /** Called after any view changes. */
  subscribe(listener: () => void): () => void;
  /** The engine's events; `run.started` and `run.finished` list a run this process runs or ends. */
  onEvent(event: RunEvent): void;
  /** Sets the step's live detail: on the engine's view through `scope.report`, and here. */
  report(runId: string, scope: Pick<StepScope, 'key' | 'attempt' | 'report'>, report: ProgressReport): void;
  /** Stop: marks the view stopping, then stops the run. The caller decides whether Stop is allowed. */
  stop(runId: string): Promise<void>;
  /** Try again. */
  retry(runId: string): Promise<void>;
  /**
   * Gives up a waiting or failed run. `as: 'stop'` shows it cancelled, for Stop on a waiting run.
   * False when the run didn't end, as when a resume claimed it at the same moment.
   */
  giveUp(runId: string, as?: 'stop' | 'give-up'): Promise<boolean>;
  /** Takes an ended run off the list now, and marks it dismissed in the journal. */
  dismiss(runId: string): void;
  /** The journal stopped taking the run's writes; the view shows it failed with `message`. */
  markLost(runId: string, message: string): void;
  /** Resolves when no journal read or action the bridge started is in flight. */
  settled(): Promise<void>;
  close(): void;
}

const FALLBACK_STOPPED = 'The run stopped.';

interface Tracked {
  /** When the bridge first saw the run, to order runs created in the same millisecond. */
  seq: number;
  /** Finished journal steps' results, by key, with the attempt they came from. */
  results: Map<string, { attempt: number; result: unknown }>;
  /** The step rows read once the run had ended, with the status they were read at. */
  ended: { status: RunStatus; steps: StepSummary[] } | null;
  report: { key: string; attempt: number; report: ProgressReport } | null;
  /** The view step each journal step last reported. */
  lastStep: Map<string, string>;
  /**
   * The bytes last reported, by view step; a report naming no step is held under `@` and its
   * journal step until the bridge knows which step is running.
   */
  bytes: Map<string, { key: string; attempt: number; bytes: { done: number; total: number } }>;
  stopping: boolean;
  endedBy: 'stop' | 'give-up' | null;
  lost: string | null;
  dismissed: boolean;
  last: RunProgressView | null;
  reading: boolean;
  /** The engine view's shape the last read answered, so a read that can't settle isn't repeated. */
  readFor: string | null;
}

function shapeOf(view: RunView): string {
  return `${view.status}|${(view.steps ?? []).map((s) => `${s.key}:${s.status}:${s.attempt}`).join(',')}`;
}

function summaryOf(row: StepSummary): StepSummary {
  const { key, status, attempt, startedAt, finishedAt, error } = row;
  return { key, status, attempt, startedAt, ...(finishedAt === undefined ? {} : { finishedAt }), ...(error ? { error } : {}) };
}

export function createRunProgress(options: { runs: RunsForProgress; types: RunProgressType[] }): RunProgress {
  const { runs } = options;
  const types = new Map(options.types.map((type) => [type.kind, type]));
  const tracked = new Map<string, Tracked>();
  /** Runs this process started, resumed or saw live: the ones whose end it lists. */
  const seen = new Set<string>();
  const listeners = new Set<() => void>();
  const pending = new Set<Promise<unknown>>();
  let views: RunProgressView[] = [];
  let shown = '[]';
  let closed = false;
  let nextSeq = 0;

  const track = (work: Promise<unknown>): void => {
    const held: Promise<unknown> = work.catch((): void => undefined).finally(() => {
      pending.delete(held);
    });
    pending.add(held);
  };

  const entry = (runId: string): Tracked => {
    let t = tracked.get(runId);
    if (!t) {
      t = {
        seq: nextSeq++,
        results: new Map(),
        ended: null,
        report: null,
        lastStep: new Map(),
        bytes: new Map(),
        stopping: false,
        endedBy: null,
        lost: null,
        dismissed: false,
        last: null,
        reading: false,
        readFor: null,
      };
      tracked.set(runId, t);
    }
    return t;
  };

  function read(view: RunView, t: Tracked): void {
    if (t.reading) return;
    t.reading = true;
    const shape = shapeOf(view);
    track(
      runs
        .get(view.id)
        .then((found) => {
          for (const row of found?.steps ?? []) {
            if (row.status === 'completed') t.results.set(row.key, { attempt: row.attempt, result: row.result });
          }
          if (found && !isLive(found.run.status)) t.ended = { status: found.run.status, steps: found.steps.map(summaryOf) };
          else if (!found) t.ended = { status: view.status, steps: [] };
        })
        .finally(() => {
          t.reading = false;
          t.readFor = shape;
          rebuild();
        })
    );
  }

  /** The view, or null while a journal read it needs is outstanding. */
  function build(view: RunView, type: RunProgressType, t: Tracked): RunProgressView | null {
    const live = isLive(view.status);
    let summaries: StepSummary[];
    const settled = t.readFor === shapeOf(view);
    if (live) {
      summaries = view.steps ?? [];
    } else if (t.ended && t.ended.status === view.status) {
      summaries = t.ended.steps;
    } else if (!settled) {
      read(view, t);
      return null;
    } else {
      summaries = [];
    }
    const missing = summaries.some((s) => s.status === 'completed' && t.results.get(s.key)?.attempt !== s.attempt);
    if (missing && !settled) {
      read(view, t);
      return null;
    }
    return merge(view, type, t, summaries);
  }

  function merge(view: RunView, type: RunProgressType, t: Tracked, summaries: StepSummary[]): RunProgressView {
    const live = isLive(view.status) && !t.lost;
    const results = new Map<string, unknown>();
    for (const [key, { result }] of t.results) results.set(key, result);
    const planned = type.plan(view.input, results);
    const steps: ProgressStep[] = planned.map((p) => ({ id: p.id, status: 'pending' }));
    const rowOf = new Map(summaries.map((s) => [s.key, s]));
    const keys = [...new Set(planned.map((p) => p.journal))];
    let error: ProgressFailure | undefined;
    let cleaningUp = false;
    const runFailure = view.status === 'completed' ? (type.runFailure?.(view.output) ?? null) : null;

    const at = (id: string | null | undefined): number => (id ? planned.findIndex((p) => p.id === id) : -1);
    /** Steps of the group before `current` done, `current` set, the rest pending. */
    const mark = (group: number[], current: number, step: ProgressStep): void => {
      for (const i of group) {
        steps[i] = i < current ? { id: planned[i]!.id, status: 'done' } : i === current ? step : { id: planned[i]!.id, status: 'pending' };
      }
    };
    const fail = (failure: FailureValue, group: number[], current: number): void => {
      const named = at(failure.step);
      const target = named >= 0 ? named : current;
      if (group.length) mark(group, current, { id: planned[current]!.id, status: 'pending' });
      steps[target] = { id: planned[target]!.id, status: 'error' };
      error = { step: planned[target]!.id, message: failure.message, logTail: failure.logTail, ...(failure.extra ? { extra: failure.extra } : {}) };
    };

    const firstOpen = (): number => {
      const running = steps.findIndex((s) => s.status === 'running');
      if (running >= 0) return running;
      const open = steps.findIndex((s) => s.status !== 'done');
      return open >= 0 ? open : 0;
    };

    for (const key of keys) {
      const group = planned.flatMap((p, i) => (p.journal === key ? [i] : []));
      const row = rowOf.get(key);
      const reportApplies =
        live && t.report?.key === key && (!row || (row.status === 'started' && row.attempt === t.report.attempt));
      const report = reportApplies ? t.report!.report : null;
      if (!row && !report) continue;
      const onStep = at(report?.step ?? t.lastStep.get(key));
      const current = group.includes(onStep) ? onStep : group[0]!;

      if (row?.status === 'completed') {
        const result = t.results.get(key)?.result;
        const failure = type.stepFailure?.(key, result) ?? null;
        if (failure) {
          fail(failure, group, current);
          if (!failure.continues) break;
          cleaningUp = live;
          continue;
        }
        for (const i of group) steps[i] = { id: planned[i]!.id, status: 'done' };
        const detail = type.detail?.(key, result);
        if (detail) steps[group.at(-1)!] = { ...steps[group.at(-1)!]!, detail };
        for (const [id, note] of Object.entries(type.notes?.(key, result) ?? {})) {
          const i = at(id);
          const defined = Object.fromEntries(Object.entries(note).filter(([, value]) => value !== undefined));
          if (i >= 0 && group.includes(i)) steps[i] = { ...steps[i]!, ...defined };
        }
        continue;
      }
      if (view.status === 'stopped' || t.endedBy === 'stop') {
        mark(group, current, { id: planned[current]!.id, status: 'cancelled' });
        break;
      }
      if (row?.status === 'failed' || !live) {
        // A run that returned a failure while a step was unfinished (a resume refused) says why.
        const message = t.lost ?? row?.error?.message ?? view.error?.message ?? FALLBACK_STOPPED;
        fail(runFailure && !t.lost && row?.status !== 'failed' ? runFailure : { step: null, message, logTail: [] }, group, current);
        break;
      }
      const detail = report && (report.step === undefined || at(report.step) === current) ? report.detail : undefined;
      mark(group, current, { id: planned[current]!.id, status: 'running', ...(detail === undefined ? {} : { detail }) });
    }

    if (cleaningUp) error = undefined;

    // Live bytes ride on any step that has started; a completed step's notes win.
    for (const key of keys) {
      const group = planned.flatMap((p, i) => (p.journal === key ? [i] : []));
      // Bytes from an earlier attempt of the step don't show on a new one.
      const attemptNow = rowOf.get(key)?.attempt;
      const current = (id: string) => {
        const held = t.bytes.get(id);
        return held && held.key === key && (attemptNow === undefined || held.attempt === attemptNow) ? held.bytes : undefined;
      };
      const unnamed = current(`@${key}`);
      if (unnamed) {
        const running = group.find((i) => steps[i]!.status === 'running') ?? group[0]!;
        if (steps[running]!.status !== 'pending' && !steps[running]!.bytes) steps[running] = { ...steps[running]!, bytes: unnamed };
      }
      for (const i of group) {
        const bytes = current(planned[i]!.id);
        if (bytes && steps[i]!.status !== 'pending' && !steps[i]!.bytes) steps[i] = { ...steps[i]!, bytes };
      }
    }

    /** The failure a waiting run shows, with the journal step's group it falls on. */
    const waitingOf = (): { failure: FailureValue; group: number[]; current: number } | null => {
      const started = summaries.find((s) => s.status === 'started')?.key ?? null;
      const failure = type.waitingFailure?.(view.input, view.waitingFor ?? '', started) ?? null;
      if (!failure) return null;
      const group = started ? planned.flatMap((p, i) => (p.journal === started ? [i] : [])) : [];
      const named = at(failure.step);
      const onStep = at(started ? t.lastStep.get(started) : null);
      const current = group.length ? (group.includes(onStep) ? onStep : group[0]!) : named >= 0 ? named : firstOpen();
      return { failure, group, current };
    };
    const waiting = view.status === 'waiting' && type.waitingFailure && !t.lost ? waitingOf() : null;

    if (!error && steps.length) {
      // A failure returned by a journal step that holds no view step, such as a plan.
      const unplanned = summaries
        .filter((s) => s.status === 'completed' && !keys.includes(s.key))
        .map((s) => type.stepFailure?.(s.key, t.results.get(s.key)?.result) ?? null)
        .find((f) => f !== null);
      const failure = unplanned ?? runFailure;
      if (failure) {
        const target = at(failure.step) >= 0 ? at(failure.step) : firstOpen();
        for (let i = 0; i < steps.length; i += 1) if (steps[i]!.status === 'running') steps[i] = { id: steps[i]!.id, status: 'pending' };
        steps[target] = { id: steps[target]!.id, status: 'error' };
        error = { step: steps[target]!.id, message: failure.message, logTail: failure.logTail, ...(failure.extra ? { extra: failure.extra } : {}) };
      } else if (waiting) {
        fail(waiting.failure, waiting.group, waiting.current);
      } else if (
        (view.status === 'stopped' || t.endedBy === 'stop') &&
        !steps.some((s) => s.status === 'cancelled') &&
        // A stop between steps leaves the open steps pending; only a stop before any step finished marks one.
        !summaries.some((s) => s.status === 'completed' && keys.includes(s.key))
      ) {
        const target = firstOpen();
        steps[target] = { id: steps[target]!.id, status: 'cancelled' };
      } else if ((t.lost || ((view.status === 'failed' || view.status === 'interrupted') && !t.endedBy)) && !steps.some((s) => s.status === 'error')) {
        const target = firstOpen();
        for (let i = 0; i < steps.length; i += 1) if (steps[i]!.status === 'running') steps[i] = { id: steps[i]!.id, status: 'pending' };
        steps[target] = { id: steps[target]!.id, status: 'error' };
        error = { step: steps[target]!.id, message: t.lost ?? view.error?.message ?? FALLBACK_STOPPED, logTail: [] };
      }
    }

    return {
      runId: view.id,
      kind: view.kind,
      subjects: view.subjects,
      ...(type.facts ? { facts: type.facts(view.input) } : {}),
      status: view.status,
      waitingFor: view.waitingFor ?? null,
      steps,
      ...(error ? { error } : {}),
      stopping: t.stopping && live,
      endedBy: t.endedBy,
      lost: t.lost !== null,
      ended: !live,
      // `stopRequestedAt` with no Stop from this process: the stop came from an earlier launch.
      ...(view.status === 'stopped' && view.stopRequestedAt != null && !t.stopping ? { stopCutOff: true as const } : {}),
      createdAt: view.createdAt,
      ...(type.retryable?.(view.input) === false ? { retryable: false as const } : {}),
    };
  }

  function rebuild(): void {
    if (closed) return;
    const next = new Map<string, RunProgressView>();
    for (const view of runs.snapshot()) {
      if (isLive(view.status)) seen.add(view.id);
      if (!seen.has(view.id) || view.dismissedAt) continue;
      const type = types.get(view.kind);
      if (!type) continue;
      const t = entry(view.id);
      if (t.dismissed) continue;
      const built = build(view, type, t);
      if (built) t.last = built;
      if (t.last) next.set(view.id, t.last);
    }
    // An ended run stays until dismissed, once the engine no longer lists it.
    for (const [runId, t] of tracked) {
      if (!next.has(runId) && t.last?.ended && !t.dismissed) next.set(runId, t.last);
    }
    const seqOf = (runId: string): number => tracked.get(runId)?.seq ?? 0;
    views = [...next.values()].sort((a, b) => b.createdAt - a.createdAt || seqOf(b.runId) - seqOf(a.runId));
    const text = JSON.stringify(views);
    if (text === shown) return;
    shown = text;
    for (const listener of listeners) listener();
  }

  const unsubscribe = runs.subscribe(rebuild);

  return {
    list: () => views,
    view: (runId) => views.find((v) => v.runId === runId) ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onEvent(event) {
      // `run.finished` with no `run.started`: a stop from an earlier launch, ended without running.
      if ((event.type === 'run.started' || event.type === 'run.finished') && event.runId) {
        seen.add(event.runId);
        rebuild();
      }
    },
    report(runId, scope, report) {
      scope.report(report);
      const key = scope.key.slice(runId.length + 1);
      const t = entry(runId);
      t.report = { key, attempt: scope.attempt, report };
      if (report.step) t.lastStep.set(key, report.step);
      // A report naming a step settles which step earlier unnamed bytes belonged to: none, now.
      if (report.step) t.bytes.delete(`@${key}`);
      if (report.bytes) t.bytes.set(report.step ?? t.lastStep.get(key) ?? `@${key}`, { key, attempt: scope.attempt, bytes: report.bytes });
      rebuild();
    },
    async stop(runId) {
      entry(runId).stopping = true;
      rebuild();
      const stopping = runs.stop(runId);
      track(stopping);
      await stopping;
    },
    async retry(runId) {
      const t = entry(runId);
      t.endedBy = null;
      t.stopping = false;
      t.ended = null;
      t.readFor = null;
      const retrying = runs.retry(runId);
      track(retrying);
      await retrying;
    },
    async giveUp(runId, as = 'give-up') {
      const work = (async () => {
        const before = await runs.get(runId);
        if (before?.run.status !== 'waiting' && before?.run.status !== 'failed') return false;
        await runs.abandon(runId);
        const found = await runs.get(runId);
        if (found?.run.status !== 'interrupted') return false;
        entry(runId).endedBy = as;
        rebuild();
        return true;
      })();
      track(work);
      return work;
    },
    dismiss(runId) {
      const t = entry(runId);
      if (t.dismissed) return;
      t.dismissed = true;
      t.last = null;
      rebuild();
      track(runs.dismiss(runId));
    },
    markLost(runId, message) {
      entry(runId).lost = message;
      rebuild();
    },
    async settled() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    close() {
      closed = true;
      unsubscribe();
      listeners.clear();
    },
  };
}
