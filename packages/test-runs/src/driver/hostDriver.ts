import { errorText, fail, succeed, type DriverResult } from './results';

export type DriverHandler = (run: string, args: Record<string, unknown>) => Promise<DriverResult>;

/** What a part's `clearLeftovers` reports: how many it removed and one key per item that stayed. */
export interface ClearedLeftovers {
  removed: number;
  /** One key per item that stayed, such as `use:<slug>`. Never a name or a message. */
  failed: string[];
}

/**
 * Actions, queries and a run-end cleanup for one area of the host app. `L` is the host's count of
 * what earlier runs left behind.
 */
export interface DriverPart<A extends string = string, Q extends string = string, L = Record<string, number | string[]>> {
  handlers: Partial<Record<A, DriverHandler>>;
  queries: Partial<Record<Q, DriverHandler>>;
  cleanup(run: string): Promise<{ removed: string[]; failed: { key: string; error: string }[] }>;
  /**
   * What earlier runs left in the part's area, read from the app's own state because the part's
   * maps are empty after a restart. Only the fields the part knows are given.
   */
  leftovers?(): Promise<Partial<L>>;
  /** Removes what `leftovers` found. A failure is reported by key, not thrown. */
  clearLeftovers?(): Promise<ClearedLeftovers>;
  /** The part's state for `run` as JSON, so a run can go on in the next process. Synchronous. */
  saveRun?(run: string): unknown;
  /** Takes back what `saveRun` returned in an earlier process. */
  loadRun?(run: string, state: unknown): void;
}

export interface DriverEvent {
  seq: number;
  at: number;
  kind: string;
  data: Record<string, unknown>;
}

/** Carries out a run's steps on one machine. The conductor and the tester host call it. */
export interface HostDriver<A extends string = string, Q extends string = string, F extends { key: string; error: string } = { key: string; error: string; code?: string }> {
  call(run: string, action: A, args: Record<string, unknown>): Promise<DriverResult>;
  query(run: string, query: Q, args: Record<string, unknown>): Promise<DriverResult>;
  observe(run: string, since: number): { events: DriverEvent[]; next: number };
  /** Called once the run's testers have been told to end, before the conductor's own cleanup. */
  testersEnded?(run: string): void;
  endRun(run: string): Promise<{ removed: string[]; failed: F[] }>;
  /** The driver's state for `run` as JSON, so a run can go on in the next process. Synchronous. */
  saveRun?(run: string): unknown;
  /** Takes back what `saveRun` returned in an earlier process. */
  loadRun?(run: string, state: unknown): void;
}

const ENDED = 'The run ended.';

/**
 * A driver made of parts: each action and query goes to the first part that has it, events the
 * host emits are kept per run for `observe`, and `endRun` runs every part's cleanup in order. A
 * part whose cleanup rejects is reported as `part:<index>`; the rest still run.
 *
 * With `leftoversQuery`, that query answers every part's `leftovers` merged into one object (a
 * part that can't read its area adds nothing). With `clearLeftoversAction`, that action runs
 * every part's `clearLeftovers` and answers `{ removed, failed }`, with `part:<index>` for a part
 * that rejects. Both take precedence over a part's own handler of the same name.
 *
 * `saveRun` gives each part's `saveRun` state keyed by part index; `loadRun` hands each part its
 * own back. A part whose `loadRun` throws doesn't stop the others; the first error is rethrown.
 */
export function createHostDriver<A extends string, Q extends string>(o: {
  parts: readonly DriverPart<A, Q>[];
  now(): number;
  /** The vocabulary's leftovers query. */
  leftoversQuery?: Q;
  /** The vocabulary's clear-leftovers action. */
  clearLeftoversAction?: A;
}): HostDriver<A, Q> & { emit(run: string, kind: string, data: Record<string, unknown>): void } {
  const ended = new Set<string>();
  const events = new Map<string, DriverEvent[]>();

  const route = async (run: string, name: string, find: (part: DriverPart<A, Q>) => DriverHandler | undefined, unknown: string, args: Record<string, unknown>): Promise<DriverResult> => {
    if (ended.has(run)) return fail(ENDED);
    const handler = o.parts.map(find).find((h) => h !== undefined);
    if (!handler) return fail(`${unknown}: ${name}`);
    try {
      return await handler(run, args);
    } catch (error) {
      return fail(errorText(error));
    }
  };

  const leftovers: DriverHandler = async () => {
    const found: Record<string, unknown> = {};
    for (const part of o.parts) {
      if (!part.leftovers) continue;
      try {
        Object.assign(found, await part.leftovers());
      } catch {
        // An area that can't be read reports nothing; the other parts still count.
      }
    }
    return succeed(found);
  };

  const clearLeftovers: DriverHandler = async () => {
    let removed = 0;
    const failed: string[] = [];
    for (const [i, part] of o.parts.entries()) {
      if (!part.clearLeftovers) continue;
      try {
        const cleared = await part.clearLeftovers();
        removed += cleared.removed;
        failed.push(...cleared.failed);
      } catch {
        failed.push(`part:${i}`);
      }
    }
    return succeed({ removed, failed });
  };

  const findAction = (action: A) => (p: DriverPart<A, Q>) =>
    action === o.clearLeftoversAction ? clearLeftovers : Object.hasOwn(p.handlers, action) ? p.handlers[action] : undefined;
  const findQuery = (query: Q) => (p: DriverPart<A, Q>) =>
    query === o.leftoversQuery ? leftovers : Object.hasOwn(p.queries, query) ? p.queries[query] : undefined;

  return {
    call: (run, action, args) => route(run, action, findAction(action), 'Unknown action', args),
    query: (run, query, args) => route(run, query, findQuery(query), 'Unknown state query', args),
    observe(run, since) {
      const log = events.get(run) ?? [];
      return { events: log.filter((e) => e.seq > since), next: log.at(-1)?.seq ?? since };
    },
    emit(run, kind, data) {
      if (ended.has(run)) return;
      const log = events.get(run) ?? [];
      events.set(run, log);
      log.push({ seq: (log.at(-1)?.seq ?? 0) + 1, at: o.now(), kind, data });
    },
    saveRun(run) {
      const state: Record<string, unknown> = {};
      for (const [i, part] of o.parts.entries()) if (part.saveRun) state[i] = part.saveRun(run);
      return state;
    },
    loadRun(run, state) {
      if (typeof state !== 'object' || state === null) return;
      let first: unknown = null;
      for (const [i, part] of o.parts.entries()) {
        if (!part.loadRun || !Object.hasOwn(state, String(i))) continue;
        try {
          part.loadRun(run, (state as Record<string, unknown>)[String(i)]);
        } catch (error) {
          first ??= error;
        }
      }
      if (first !== null) throw first;
    },
    async endRun(run) {
      ended.add(run);
      events.delete(run);
      const removed: string[] = [];
      const failed: { key: string; error: string }[] = [];
      for (const [i, part] of o.parts.entries()) {
        try {
          const done = await part.cleanup(run);
          removed.push(...done.removed);
          failed.push(...done.failed);
        } catch (error) {
          failed.push({ key: `part:${i}`, error: errorText(error) });
        }
      }
      return { removed, failed };
    },
  };
}
