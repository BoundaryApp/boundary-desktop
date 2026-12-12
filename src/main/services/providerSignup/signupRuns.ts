import Store from 'electron-store';
import { broadcast } from '../windows';
import { catalogEntry, type CatalogProviderId } from '../../../shared/providerCatalog';
import {
  SIGNUP_REPORT_STATUSES,
  SIGNUP_REPORT_TEXT_MAX,
  SIGNUP_RUN_MAX_AGE_MS,
  SIGNUP_STEPS,
  type SignupReport,
  type SignupRunRecord,
} from '../../../shared/providerSignupRuns';
import { isRecord } from '../../../shared/utils/isRecord';

export interface SignupRun {
  /** Absent on runs stored before run ids existed; those can be bound but not reported to. */
  runId?: string;
  sessionId: string;
  catalogId: CatalogProviderId;
  startedAt: string;
  lastReport?: SignupReport;
  connectedAt?: string;
}

export interface SignupRuns {
  record(run: SignupRun): void;
  /** The newest run under any of `ids` started less than 24 h ago, else null. */
  forSession(ids: readonly string[]): SignupRun | null;
  /** Stores `report` on the run with `runId`. 'unknown' covers a missing or expired run. */
  report(runId: string, report: SignupReport): 'recorded' | 'unknown' | 'connected';
  /** Marks the newest fresh run under any of `ids` as connected. */
  markConnected(ids: readonly string[]): void;
  /** The newest fresh run per catalog id, without its runId. */
  latest(): SignupRunRecord[];
}

const KEY = 'runs';
const MAX_RUNS = 50;

function cap(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, SIGNUP_REPORT_TEXT_MAX) : undefined;
}

function parseReport(value: unknown): SignupReport | undefined {
  if (!isRecord(value)) return undefined;
  const { step, status, at } = value;
  if (!(SIGNUP_STEPS as readonly unknown[]).includes(step)) return undefined;
  if (!(SIGNUP_REPORT_STATUSES as readonly unknown[]).includes(status)) return undefined;
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return undefined;
  const report = { step, status, at } as SignupReport;
  const reason = cap(value.reason);
  const next = cap(value.next);
  if (reason !== undefined) report.reason = reason;
  if (next !== undefined) report.next = next;
  return report;
}

function parseRun(value: unknown): SignupRun | null {
  if (!isRecord(value)) return null;
  const { sessionId, catalogId, startedAt } = value;
  if (typeof sessionId !== 'string' || typeof catalogId !== 'string' || typeof startedAt !== 'string') return null;
  if (!catalogEntry(catalogId) || Number.isNaN(Date.parse(startedAt))) return null;
  const run: SignupRun = { sessionId, catalogId: catalogId as CatalogProviderId, startedAt };
  if (typeof value.runId === 'string' && value.runId) run.runId = value.runId;
  const lastReport = parseReport(value.lastReport);
  if (lastReport) run.lastReport = lastReport;
  if (typeof value.connectedAt === 'string' && !Number.isNaN(Date.parse(value.connectedAt))) {
    run.connectedAt = value.connectedAt;
  }
  return run;
}

/** Sign-up runs over `store`, which keeps them across restarts. Stored values are validated on read. */
export function createSignupRuns(deps: {
  store: { get(k: string): unknown; set(k: string, v: unknown): void };
  now: () => number;
  /** Called after a run was recorded, reported to or connected, so windows can re-list. */
  onChanged?: () => void;
}): SignupRuns {
  const fresh = (run: SignupRun) => deps.now() - Date.parse(run.startedAt) < SIGNUP_RUN_MAX_AGE_MS;
  const load = (): SignupRun[] => {
    const raw = deps.store.get(KEY);
    if (!Array.isArray(raw)) return [];
    return raw.map(parseRun).filter((run): run is SignupRun => run !== null);
  };

  const save = (runs: SignupRun[]) => deps.store.set(KEY, runs.filter(fresh).slice(-MAX_RUNS));
  // A throwing broadcast must not fail a call whose change is already stored.
  const notify = () => {
    try {
      deps.onChanged?.();
    } catch {
      // The windows re-list on their next refresh.
    }
  };
  const newer = (a: SignupRun, b: SignupRun | null) => !b || Date.parse(a.startedAt) >= Date.parse(b.startedAt);

  return {
    record(run) {
      save([...load(), run]);
      notify();
    },
    report(runId, report) {
      if (!runId) return 'unknown';
      const runs = load();
      const target = runs.find((run) => run.runId === runId && fresh(run));
      if (!target) return 'unknown';
      if (target.connectedAt) return 'connected';
      // The host tool validates first; a report that still fails here is not stored.
      const parsed = parseReport(report);
      if (!parsed) return 'unknown';
      target.lastReport = parsed;
      save(runs);
      notify();
      return 'recorded';
    },
    markConnected(ids) {
      const runs = load();
      let best: SignupRun | null = null;
      for (const run of runs) {
        if (ids.includes(run.sessionId) && fresh(run) && newer(run, best)) best = run;
      }
      if (!best) return;
      best.connectedAt = new Date(deps.now()).toISOString();
      save(runs);
      notify();
    },
    latest() {
      const byCatalog = new Map<string, SignupRun>();
      for (const run of load()) {
        if (!fresh(run)) continue;
        const current = byCatalog.get(run.catalogId);
        if (newer(run, current ?? null)) byCatalog.set(run.catalogId, run);
      }
      return [...byCatalog.values()].map(({ runId: _runId, ...record }) => record);
    },
    forSession(ids) {
      let best: SignupRun | null = null;
      for (const run of load()) {
        if (!ids.includes(run.sessionId) || !fresh(run)) continue;
        if (newer(run, best)) best = run;
      }
      return best;
    },
  };
}

let shared: SignupRuns | null = null;

/** This app's sign-up runs, stored in `provider-signup-runs.json`. */
export function getSignupRuns(): SignupRuns {
  shared ??= createSignupRuns({
    store: new Store({ name: 'provider-signup-runs' }),
    now: Date.now,
    onChanged: () => broadcast('provider-signup:changed'),
  });
  return shared;
}
