/**
 * Pieces every run host in main shares: background work it waits for before it settles, its quit
 * flag, and the metadata-only log line for each engine event.
 */
import { createLockTable, type createRuns, type RunEvent, type Runs } from 'durable-runs';
import { APP_NAME } from '../../../shared/buildIdentity';
import { isRecord } from '../../../shared/utils/isRecord';
import { errorText } from '../../../shared/utils/errorText';

type Log = (message: string, data?: Record<string, unknown>) => void;

export interface HostWork {
  /** Keeps `work` until it settles; a rejection is logged as `run host error` with `what`. */
  track(work: Promise<unknown>, what: string): void;
  /** Waits for tracked work and for `others` (engine, progress bridge), until no tracked work is left. */
  settled(...others: Array<{ settled(): Promise<void> } | null | undefined>): Promise<void>;
}

export function createHostWork(log: Log): HostWork {
  const pending = new Set<Promise<unknown>>();
  return {
    track(work, what) {
      const tracked = work
        .catch((error: unknown) => log('run host error', { what, error: errorText(error) }))
        .finally(() => pending.delete(tracked));
      pending.add(tracked);
    },
    async settled(...others) {
      do {
        await Promise.allSettled([...pending]);
        for (const other of others) await other?.settled();
      } while (pending.size > 0);
    },
  };
}

/** What a host answers to work that arrives after quit suspended it. */
export const QUITTING_TEXT = `${APP_NAME} is quitting.`;

export interface QuitSuspension {
  /** True from quit on. */
  suspended(): boolean;
  suspendForQuit(): void;
}

/** A host's quit flag. `onSuspend` is the host's own work at quit; it runs with the flag already set. */
export function createQuitSuspension(log: Log, onSuspend?: () => void): QuitSuspension {
  let suspended = false;
  return {
    suspended: () => suspended,
    suspendForQuit() {
      suspended = true;
      onSuspend?.();
      log('runs suspended for quit', {});
    },
  };
}

/** What a step body returns once quit began: nothing more is journaled, and the step runs again on the next launch. */
const never = new Promise<never>(() => undefined);

/** Wraps a step body so it never settles when quit began before it started or by the time it returned or threw. */
export function guardedBy(suspended: () => boolean): <T>(body: () => Promise<T> | T) => Promise<T> {
  return async (body) => {
    if (suspended()) return never;
    let value: Awaited<ReturnType<typeof body>>;
    try {
      value = await body();
    } catch (error) {
      if (suspended()) return never;
      throw error;
    }
    if (suspended()) return never;
    return value;
  };
}

/** Logs `run event`, and for a failed run (whose `run.finished` carries no error) the row's step and error. */
export function logRunEvent(event: RunEvent, engine: Runs | null, work: HostWork, log: Log): void {
  log('run event', {
    type: event.type,
    runId: event.runId,
    step: event.step,
    status: event.status,
    ...(event.error === undefined ? {} : { error: errorText(event.error) }),
  });
  const { runId } = event;
  if (event.type === 'run.finished' && event.status === 'failed' && runId && engine) {
    work.track(
      engine.get(runId).then((found) => log('run failed', { runId, step: found?.run.failedStep ?? null, error: found?.run.error?.message ?? null })),
      'failed run'
    );
  }
}

/** The engine options every main run host shares: the journal namespace, the main lock table, no bus. */
export function hostEngineOptions(now?: () => number): Pick<Parameters<typeof createRuns>[0], 'namespace' | 'locks' | 'bus'> & { now?: () => number } {
  return {
    namespace: 'boundary',
    locks: createLockTable().locksFor('main'),
    bus: null,
    ...(now ? { now } : {}),
  };
}

/** The `stack` resource runs wait on with `ctx.need('stack')`: there only while the stack is ready. */
export function stackResource(stackReady: () => boolean): () => true | null {
  return () => (stackReady() ? true : null);
}

/**
 * Follows the stack location for a host whose scope is one. On a switch it sweeps, since the engine
 * lists runs only on a sweep or a change of its own: the old location's runs then leave its views
 * and the new location's resume. After quit it does neither, and the location it compares with
 * stays the last one from before quit.
 */
export function watchStackScope(
  runs: Pick<Runs, 'sweep' | 'nudge'>,
  options: {
    scope(): string;
    onStackChange(listener: () => void): () => void;
    suspended(): boolean;
    track: HostWork['track'];
    /** Set by a host whose runs wait for `stack`: they are nudged on every stack change while it is ready. */
    stackReady?(): boolean;
    /** On every switch, even after quit. */
    onSwitchAlways?(scope: string): void;
    beforeSweep?(): void;
    afterSweep?(): void;
  }
): void {
  const { track } = options;
  let lastScope = options.scope();
  options.onStackChange(() => {
    const scope = options.scope();
    const switched = scope !== lastScope;
    if (switched) options.onSwitchAlways?.(scope);
    if (options.suspended()) return;
    if (switched) {
      lastScope = scope;
      options.beforeSweep?.();
      track(runs.sweep(), 'sweep');
      options.afterSweep?.();
    }
    if (options.stackReady?.()) track(runs.nudge('stack'), 'nudge');
  });
}

/**
 * Resolves once this process no longer executes `runId`. `wait` resolves when the run's status is
 * written, while the engine still holds the run's lock, so an `abandon` sent then is refused.
 */
export function released(engine: Pick<Runs, 'snapshot' | 'subscribe'>, runId: string): Promise<void> {
  const executing = () => engine.snapshot().some((view) => view.id === runId && view.heldBy === 'here');
  if (!executing()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = engine.subscribe(() => {
      if (executing()) return;
      unsubscribe();
      resolve();
    });
  });
}

/** A run's input from `cache`, else from the engine's snapshot row (cached); null when the row has no object input. */
export function cachedRunInput<T>(cache: Map<string, T>, engine: Runs | null, runId: string): T | null {
  const known = cache.get(runId);
  if (known) return known;
  const row = engine?.snapshot().find((view) => view.id === runId);
  if (!row || !isRecord(row.input)) return null;
  const input = row.input as unknown as T;
  cache.set(runId, input);
  return input;
}
