/**
 * The provider sign-up host (ADR 0085): its own engine over the shared journal, scoped to the
 * active stack location as the add-on host is, since the chat, its reports and its key capture
 * belong to that stack's Hermes. Each run waits in `ctx.need('signup:<reportId>')` for the next
 * event this host queues for it (`sent`, `report`, `connect`); the resource object answers any
 * `signup:` name with a peek of that run's queue.
 *
 * The card keeps its `SignupRunRecord` shape: `records()` adapts the journal to it. No log line
 * carries a report's text, a capture id, the recipe or anything from the key.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { createRuns, isLive, type RunEvent, type RunRow, type Runs, type RunStore, type StepRow } from 'durable-runs';
import { catalogEntry, catalogSlotId, type CatalogProviderId } from '../../../shared/providerCatalog';
import { signupRecipe } from '../../../shared/providerSignupRecipe';
import {
  SIGNUP_REPORTS_JOURNALED_MAX,
  SIGNUP_RUN_MAX_AGE_MS,
  SIGNUP_START_GRACE_MS,
  type SignupReport,
  type SignupRunRecord,
} from '../../../shared/providerSignupRuns';
import type { HermesChatThreadSummary, SignupConnectOutcome } from '../../../shared/types/hermesChat';
import type { SignupProfile } from '../../../shared/types/providerSignup';
import { errorText } from '../../../shared/utils/errorText';
import { createSerialQueue } from '../../../shared/utils/serialQueue';
import { isRecord } from '../../../shared/utils/isRecord';
import { APP_NAME } from '../../../shared/buildIdentity';
import { persistDebugLog } from '../../persistDebugLog';
import { stackLocationScope } from '../assistant/stackLocationScope';
import { onAssistantStackLifecycle } from '../assistant/stackLifecycle';
import { slotHasStoredKey } from '../onboarding/OpenAiOnboardingStore';
import { getRunJournal } from '../runs/runJournal';
import { createHostWork, createQuitSuspension, hostEngineOptions, logRunEvent, QUITTING_TEXT, watchStackScope } from '../runs/runHostKit';
import type { UnlistedRunHost } from '../runs/runHosts';
import { broadcast } from '../windows';
import { NO_RUN } from './captureBinding';
import { probeCapturedSlot, takeAndSaveCapture, type ConnectCaptureDeps } from './connectCapture';
import {
  SIGNUP_RUN,
  SIGNUP_RUN_DEDUPE,
  signupDefinition,
  signupResource,
  type SignupEvent,
  type SignupRunDeps,
  type SignupRunInput,
  type SignupRunOutput,
} from './signupRunKind';

/** What a waiting Connect gets when Boundary quits before the run answers it. */
export const SIGNUP_CLOSING = `${APP_NAME} is closing, so the key wasn't connected. It is taken when ${APP_NAME} opens again.`;
/**
 * What a Connect still in the host's queue gets on quit: its event never reached the journal, so
 * the capture id goes with the queue and nothing takes the key on the next launch.
 */
export const SIGNUP_CLOSED_BEFORE_TAKE =
  `${APP_NAME} closed before the key was taken, so it wasn't connected. Ask the agent to create a new key once ${APP_NAME} is open again.`;
/** What a waiting Connect gets when its run ended without taking its key (given up, failed, or the journal refused a write). */
const SIGNUP_ENDED = "The sign-up ended, so the key wasn't connected. Ask the agent to create a new key.";
const START_BUSY = 'The open sign-up is connecting its key. Try again in a moment.';
const START_FAILED = `${APP_NAME} couldn't start the sign-up.`;

/** How often live sign-ups past `SIGNUP_RUN_MAX_AGE_MS` are given up. */
const EXPIRE_EVERY_MS = 10 * 60_000;
const RESOURCE_PREFIX = signupResource('');

/** A Connect that refused before anything was queued: no run for the chat on this stack location. */
export type SignupConnectRefused = { ok: false; error: string };

export interface SignupRunHost extends UnlistedRunHost {
  /** Creates the engine, deletes provider-signup-runs.json, gives up runs past 24 h, indexes live runs. Idempotent. */
  open(): void;
  /** Gives up a live sign-up (2a), then starts one. Errors as `{ error }`. */
  start(input: SignupRunInput): Promise<{ runId: string } | { error: string }>;
  /** The live run for a chat, for binding a capture. */
  runForSession(ids: readonly string[]): { catalogId: CatalogProviderId } | null;
  /** The live run's catalog id, for the start sheet's give-up line; null when none. */
  openSignup(): CatalogProviderId | null;
  report(reportId: string, report: SignupReport): 'recorded' | 'unknown' | 'connected';
  sent(sessionId: string): void;
  /** Posts a connect and resolves with the run's outcome; NO_RUN when no live run on this stack location has the chat. */
  connect(sessionIds: readonly string[], event: { captureId: string; slotHadKey: boolean }): Promise<SignupConnectOutcome | SignupConnectRefused>;
  /** For **Send it**: the run's chat and its rebuilt recipe, when the run is unsent. */
  resend(catalogId: CatalogProviderId): { threadId: string; prompt: string } | null;
  records(): Promise<SignupRunRecord[]>;
  /**
   * From quit: no more nudges, sweeps or timers. A Connect whose event the run has taken gets
   * SIGNUP_CLOSING; one still queued gets SIGNUP_CLOSED_BEFORE_TAKE.
   */
  suspendForQuit(): void;
  /**
   * Resolves when no tracked work (nudge, index, expiry, sent check) is left and nothing is
   * executing here. A run parked for its next event isn't executing; a step body that never
   * returns (a take Hermes never answers) keeps it waiting.
   */
  settled(): Promise<void>;
}

/** A live, in-scope run, by `reportId`. */
interface Indexed {
  runId: string;
  reportId: string;
  sessionId: string;
  catalogId: CatalogProviderId;
  profile: SignupProfile;
  createdAt: number;
  /** A `sent` or `report` is journaled or queued: the recipe reached the chat. */
  sent: boolean;
  /** The chat holds no messages: the recipe was never sent. */
  unsent: boolean;
  /**
   * Report events journaled or on their way: the journal's count at indexing plus every report
   * queued since. Never below what the journal holds, so the cap is exact.
   */
  accepted: number;
}

interface Waiter {
  captureId: string;
  /** Set when the run takes this connect off the queue; only then can an outcome be this one's (a replay re-sends older ones). */
  armed: boolean;
  catalogId: CatalogProviderId;
  displayName: string;
  resolve(outcome: SignupConnectOutcome): void;
}

function inputOf(row: Pick<RunRow, 'input'> | undefined): SignupRunInput | null {
  const value = row?.input;
  if (!isRecord(value)) return null;
  const { catalogId, reportId, sessionId, profile } = value;
  if (typeof catalogId !== 'string' || typeof reportId !== 'string' || typeof sessionId !== 'string') return null;
  return { catalogId: catalogId as CatalogProviderId, reportId, sessionId, profile: isRecord(profile) ? (profile as SignupProfile) : {} };
}

/** The events a run has journaled, oldest first. */
function journaledEvents(steps: readonly StepRow[] | undefined): SignupEvent[] {
  return (steps ?? [])
    .filter((step) => /^event-\d+$/.test(step.key) && step.status === 'completed' && isRecord(step.result))
    .sort((a, b) => Number(a.key.slice(6)) - Number(b.key.slice(6)))
    .map((step) => step.result as unknown as SignupEvent);
}

/** Only the report's own fields reach the journal. */
function projectReport(report: SignupReport): SignupReport {
  const out: SignupReport = { step: report.step, status: report.status, at: report.at };
  if (typeof report.reason === 'string') out.reason = report.reason;
  if (typeof report.next === 'string') out.next = report.next;
  return out;
}

export function createSignupRunHost(options: {
  store: RunStore;
  scope(): string;
  onStackChange(listener: () => void): () => void;
  deps: Omit<SignupRunDeps, 'consume' | 'onConnectOutcome' | 'suspended'>;
  /** Messages Hermes holds for the chat, or null when it can't tell. `startedAt` is the run's creation. */
  messageCount(sessionId: string, startedAt: number): Promise<number | null>;
  removeOldStore(): void;
  onChanged(): void;
  log(message: string, data: Record<string, unknown>): void;
  now?: () => number;
}): SignupRunHost {
  const { log } = options;
  const now = options.now ?? Date.now;
  const work = createHostWork(log);
  const { track } = work;

  /** Events waiting for each run, by `reportId`. */
  const queues = new Map<string, SignupEvent[]>();
  let index = new Map<string, Indexed>();
  /** Each run's `reportId`, for its engine events. */
  const reportOf = new Map<string, string>();
  /** `reportId`s of completed runs this process has seen: `report` answers `connected`. */
  const connected = new Set<string>();
  /** The newest report per run, including those past the journal cap. */
  const latest = new Map<string, SignupReport>();
  const waiters = new Map<string, Waiter[]>();
  /** Runs started by this process: not unsent before `SIGNUP_START_GRACE_MS`. */
  const startedHere = new Set<string>();
  /** Runs whose chat was read for the sent check, so it is read once. */
  const checked = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let expiryTimer: ReturnType<typeof setInterval> | null = null;
  let engine: Runs | null = null;
  /** The first index, which `start`, `connect` and `records` wait for. */
  // eslint-disable-next-line no-restricted-syntax -- marks when the first index is done; nothing queues on it
  let indexed: Promise<void> = Promise.resolve();
  let built = false;
  /** Index rebuilds, one at a time. */
  const indexing = createSerialQueue();
  const { suspended, suspendForQuit } = createQuitSuspension(log, () => {
    if (expiryTimer) clearInterval(expiryTimer);
    expiryTimer = null;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const reportId of [...waiters.keys()]) settleAll(reportId, SIGNUP_CLOSING, SIGNUP_CLOSED_BEFORE_TAKE);
  });

  function changed(): void {
    try {
      options.onChanged();
    } catch {
      // The windows re-list on their next refresh.
    }
  }

  const queueOf = (reportId: string): SignupEvent[] => {
    let queue = queues.get(reportId);
    if (!queue) {
      queue = [];
      queues.set(reportId, queue);
    }
    return queue;
  };

  function post(reportId: string, event: SignupEvent): void {
    queueOf(reportId).push(event);
    if (engine && !suspended()) track(engine.nudge(signupResource(reportId)), 'nudge');
  }

  function consume(reportId: string): void {
    const event = queues.get(reportId)?.shift();
    if (event?.type === 'connect') {
      const waiter = waiters.get(reportId)?.find((w) => !w.armed && w.captureId === event.captureId);
      if (waiter) waiter.armed = true;
    }
  }

  const failed = (w: Waiter, error: string): SignupConnectOutcome => ({ ok: false, catalogId: w.catalogId, displayName: w.displayName, error });

  /** Answers every Connect waiting on the run with `error`, or `unarmedError` for one still queued. */
  function settleAll(reportId: string, error: string, unarmedError = error): void {
    const list = waiters.get(reportId) ?? [];
    waiters.delete(reportId);
    for (const waiter of list) waiter.resolve(failed(waiter, waiter.armed ? error : unarmedError));
  }

  function onConnectOutcome(runId: string, outcome: SignupConnectOutcome): void {
    const reportId = reportOf.get(runId);
    const list = reportId ? waiters.get(reportId) : undefined;
    // A replay sends older outcomes again: only a connect this run has taken off its queue is answered.
    const at = list?.findIndex((w) => w.armed) ?? -1;
    if (list && reportId && at >= 0) {
      const [waiter] = list.splice(at, 1);
      if (list.length === 0) waiters.delete(reportId);
      waiter.resolve(outcome);
    }
    changed();
  }

  /** Ends the Connects waiting on a run that won't answer them, and drops their queued events. */
  function endWaiters(reportId: string, error: string): void {
    const queue = queues.get(reportId);
    if (queue) queues.set(reportId, queue.filter((event) => event.type !== 'connect'));
    settleAll(reportId, error);
  }

  const resources = new Proxy({} as Record<string, () => unknown>, {
    get: (_target, name) =>
      typeof name === 'string' && name.startsWith(RESOURCE_PREFIX)
        ? () => queues.get(name.slice(RESOURCE_PREFIX.length))?.[0] ?? null
        : undefined,
  });

  /** A run parked for its next event: if one was posted while it was on its way there, wake it. */
  async function nudgeIfQueued(runs: Runs, runId: string): Promise<void> {
    let reportId = reportOf.get(runId);
    if (!reportId) {
      reportId = inputOf((await runs.get(runId))?.run)?.reportId;
      if (!reportId) return;
      reportOf.set(runId, reportId);
    }
    if ((queues.get(reportId)?.length ?? 0) > 0 && !suspended()) await runs.nudge(signupResource(reportId));
  }

  function onEvent(event: RunEvent): void {
    logRunEvent(event, engine, work, log);
    const { runId } = event;
    if (!runId || !engine) return;
    const reportId = reportOf.get(runId);
    if (event.type === 'run.parked' && event.step === undefined && !suspended()) track(nudgeIfQueued(engine, runId), 'nudge');
    if (event.type === 'store.write_failed' && reportId) endWaiters(reportId, SIGNUP_ENDED);
    if (event.type === 'run.finished') {
      if (reportId) {
        index.delete(reportId);
        if (event.status === 'completed') connected.add(reportId);
        endWaiters(reportId, SIGNUP_ENDED);
      }
      track(reindex(), 'index');
      changed();
    }
  }

  /** Rebuilds the index of live in-scope runs from the journal, one rebuild at a time. */
  function reindex(): Promise<void> {
    const runs = engine;
    if (!runs) return Promise.resolve();
    return indexing(() =>
      rebuild(runs).catch((error: unknown) => log('run host error', { what: 'index', error: errorText(error) }))
    );
  }

  async function rebuild(runs: Runs): Promise<void> {
    await runs.ready;
    const next = new Map<string, Indexed>();
    /** Runs `records()` can show: live, or completed under the age limit. */
    const keep = new Set<string>();
    const cutoff = now() - SIGNUP_RUN_MAX_AGE_MS;
    for (const row of await runs.list({ kind: SIGNUP_RUN })) {
      const input = inputOf(row);
      if (!input) continue;
      reportOf.set(row.id, input.reportId);
      if (row.status === 'completed') {
        connected.add(input.reportId);
        if (row.createdAt > cutoff) keep.add(input.reportId);
      }
      if (!isLive(row.status)) continue;
      const events = journaledEvents((await runs.get(row.id))?.steps);
      const prev = index.get(input.reportId);
      const queued = queues.get(input.reportId) ?? [];
      const journaledReports = events.filter((e) => e.type === 'report').length;
      const queuedReports = queued.filter((e) => e.type === 'report').length;
      next.set(input.reportId, {
        runId: row.id,
        reportId: input.reportId,
        sessionId: input.sessionId,
        catalogId: input.catalogId,
        profile: input.profile,
        createdAt: row.createdAt,
        sent: Boolean(prev?.sent) || [...events, ...queued].some((e) => e.type === 'sent' || e.type === 'report'),
        unsent: prev?.unsent ?? false,
        // A report taken off the queue but not yet journaled is in neither count; `prev` still has it.
        accepted: Math.max(prev?.accepted ?? 0, journaledReports + queuedReports),
      });
      keep.add(input.reportId);
    }
    // A sent() or report() that landed during the reads above changed the live entry, not `next`.
    for (const entry of next.values()) {
      const live = index.get(entry.reportId);
      if (!live) continue;
      entry.sent ||= live.sent;
      entry.unsent = live.unsent && !entry.sent;
      entry.accepted = Math.max(entry.accepted, live.accepted);
    }
    index = next;
    built = true;
    for (const reportId of [...queues.keys()]) {
      if (!index.has(reportId)) queues.delete(reportId);
    }
    for (const reportId of [...latest.keys()]) {
      if (!keep.has(reportId)) latest.delete(reportId);
    }
    // A Connect queued for a run that left this stack location (a switch) is refused, not taken later.
    for (const reportId of [...waiters.keys()]) {
      if (!index.has(reportId)) endWaiters(reportId, NO_RUN);
    }
    for (const entry of index.values()) {
      if (entry.sent || checked.has(entry.reportId)) continue;
      if (startedHere.has(entry.reportId) && now() - entry.createdAt < SIGNUP_START_GRACE_MS) continue;
      track(checkSent(entry.reportId), 'sent check');
    }
    changed();
  }

  /** For a run with no `sent` or report: the chat's messages say whether the recipe went out. */
  async function checkSent(reportId: string): Promise<void> {
    const entry = index.get(reportId);
    if (!entry || entry.sent || suspended() || checked.has(reportId)) return;
    checked.add(reportId);
    let count: number | null;
    try {
      count = await options.messageCount(entry.sessionId, entry.createdAt);
    } catch {
      count = null;
    }
    const current = index.get(reportId);
    if (!current || current.sent || suspended()) return;
    if (count === null) {
      // Read again on the next index, as after a stack switch back.
      checked.delete(reportId);
      log('signup sent unknown', { runId: current.runId });
      return;
    }
    if (count > 0) {
      current.sent = true;
      current.unsent = false;
      post(reportId, { type: 'sent' });
      log('signup sent found', { runId: current.runId });
    } else {
      current.unsent = true;
      log('signup unsent', { runId: current.runId });
    }
    changed();
  }

  /**
   * Ends `row`: a waiting run is given up (interrupted); a pending or running one on another stack
   * location that nothing here executes is stopped. True when it ended.
   */
  async function giveUp(runs: Runs, row: RunRow): Promise<boolean> {
    if (row.status === 'waiting') {
      await runs.abandon(row.id);
      if ((await options.store.get(row.id))?.run.status !== 'interrupted') return false;
    } else if (row.scope !== options.scope()) {
      // Left pending or running by a quit mid-step on another stack location, so no sweep here
      // resumes it, yet it holds the dedupe key. Ended unless a step of it still runs here (a switch mid-take).
      const view = (await runs.list({ scope: row.scope, kind: SIGNUP_RUN })).find((v) => v.id === row.id);
      if (!view || view.heldBy !== 'none') return false;
      await runs.stop(row.id);
      if ((await options.store.get(row.id))?.run.status !== 'stopped') return false;
    } else {
      return false;
    }
    const reportId = inputOf(row)?.reportId;
    if (reportId) {
      index.delete(reportId);
      endWaiters(reportId, SIGNUP_ENDED);
    }
    return true;
  }

  /** Gives up sign-ups older than `SIGNUP_RUN_MAX_AGE_MS`, on every stack location. */
  async function expire(runs: Runs): Promise<void> {
    await runs.ready;
    const cutoff = now() - SIGNUP_RUN_MAX_AGE_MS;
    let any = false;
    for (const row of await options.store.list({ live: true, kind: SIGNUP_RUN })) {
      if (row.createdAt > cutoff || suspended()) continue;
      if (!(await giveUp(runs, row))) continue;
      log('run expired', { runId: row.id, kind: row.kind });
      any = true;
    }
    if (any) {
      await reindex();
      changed();
    }
  }

  function open(): Runs {
    if (engine) return engine;
    try {
      options.removeOldStore();
    } catch (error) {
      log('old store not removed', { error: errorText(error) });
    }
    const runs = createRuns({
      store: options.store,
      definitions: [signupDefinition({ ...options.deps, consume, onConnectOutcome, suspended })],
      resources,
      scope: options.scope,
      onEvent,
      ...hostEngineOptions(options.now),
    });
    engine = runs;
    indexed = (async () => {
      await expire(runs);
      await reindex();
    })().catch((error: unknown) => log('run host error', { what: 'open', error: errorText(error) }));
    track(indexed, 'open');
    watchStackScope(runs, {
      scope: options.scope,
      onStackChange: options.onStackChange,
      suspended,
      track,
      // The index follows the location.
      afterSweep: () => track(reindex(), 'index'),
    });
    expiryTimer = setInterval(() => {
      if (!suspended()) track(expire(runs), 'expire');
    }, EXPIRE_EVERY_MS);
    expiryTimer.unref?.();
    return runs;
  }

  async function start(input: SignupRunInput): Promise<{ runId: string } | { error: string }> {
    const runs = open();
    await indexed;
    if (suspended()) return { error: QUITTING_TEXT };
    // One live sign-up (2a). The dedupe key covers every stack location, so one left elsewhere goes too.
    for (const row of await options.store.list({ live: true, kind: SIGNUP_RUN })) {
      if (await giveUp(runs, row)) log('signup given up', { runId: row.id, kind: row.kind, reason: 'new sign-up' });
    }
    let row: RunRow;
    try {
      row = await runs.start(SIGNUP_RUN, input, { dedupeKey: SIGNUP_RUN_DEDUPE, subjects: [input.catalogId] });
    } catch (error) {
      log('run host error', { what: 'start', error: errorText(error) });
      return { error: START_FAILED };
    }
    // The dedupe key gave back a run that couldn't be given up: it is inside a step (a take).
    if (inputOf(row)?.reportId !== input.reportId) return { error: START_BUSY };
    reportOf.set(row.id, input.reportId);
    startedHere.add(input.reportId);
    log('signup start', { runId: row.id, catalogId: input.catalogId });
    await reindex();
    const timer = setTimeout(() => {
      timers.delete(timer);
      track(checkSent(input.reportId), 'sent check');
    }, SIGNUP_START_GRACE_MS);
    timers.add(timer);
    changed();
    return { runId: row.id };
  }

  function findBySession(ids: readonly string[]): Indexed | null {
    let best: Indexed | null = null;
    for (const entry of index.values()) {
      if (ids.includes(entry.sessionId) && (!best || entry.createdAt > best.createdAt)) best = entry;
    }
    return best;
  }

  function report(reportId: string, value: SignupReport): 'recorded' | 'unknown' | 'connected' {
    const projected = projectReport(value);
    const entry = index.get(reportId);
    if (!entry) {
      // Before the first index (the engine still opening), a report is held for the run it names.
      if (!built && engine) {
        latest.set(reportId, projected);
        post(reportId, { type: 'report', report: projected });
        return 'recorded';
      }
      return connected.has(reportId) ? 'connected' : 'unknown';
    }
    latest.set(reportId, projected);
    entry.sent = true;
    entry.unsent = false;
    if (entry.accepted < SIGNUP_REPORTS_JOURNALED_MAX) {
      entry.accepted += 1;
      post(reportId, { type: 'report', report: projected });
    }
    changed();
    return 'recorded';
  }

  function sent(sessionId: string): void {
    const entry = findBySession([sessionId]);
    if (!entry) return;
    const wasUnsent = entry.unsent;
    entry.unsent = false;
    if (!entry.sent) {
      entry.sent = true;
      post(entry.reportId, { type: 'sent' });
    }
    if (wasUnsent) changed();
  }

  async function connect(
    sessionIds: readonly string[],
    event: { captureId: string; slotHadKey: boolean }
  ): Promise<SignupConnectOutcome | SignupConnectRefused> {
    open();
    await indexed;
    const entry = findBySession(sessionIds);
    const catalog = entry ? catalogEntry(entry.catalogId) : undefined;
    if (!entry || !catalog) return { ok: false, error: NO_RUN };
    const named = { catalogId: entry.catalogId, displayName: catalog.displayName };
    // Nothing is queued during quit, so nothing takes this key on the next launch.
    if (suspended()) return { ok: false, ...named, error: SIGNUP_CLOSED_BEFORE_TAKE };
    return new Promise<SignupConnectOutcome>((resolve) => {
      const list = waiters.get(entry.reportId) ?? [];
      list.push({ captureId: event.captureId, armed: false, ...named, resolve });
      waiters.set(entry.reportId, list);
      post(entry.reportId, { type: 'connect', captureId: event.captureId, slotHadKey: event.slotHadKey });
    });
  }

  function resend(catalogId: CatalogProviderId): { threadId: string; prompt: string } | null {
    const entry = [...index.values()].find((e) => e.catalogId === catalogId && e.unsent);
    const catalog = entry ? catalogEntry(entry.catalogId) : undefined;
    if (!entry || !catalog) return null;
    return { threadId: entry.sessionId, prompt: signupRecipe(catalog, entry.reportId, entry.profile) };
  }

  async function records(): Promise<SignupRunRecord[]> {
    const runs = open();
    await indexed;
    const cutoff = now() - SIGNUP_RUN_MAX_AGE_MS;
    const newest = new Map<string, RunRow>();
    for (const row of await runs.list({ kind: SIGNUP_RUN })) {
      if (!(isLive(row.status) || row.status === 'completed') || row.createdAt <= cutoff) continue;
      const input = inputOf(row);
      if (!input) continue;
      const current = newest.get(input.catalogId);
      if (!current || row.createdAt >= current.createdAt) newest.set(input.catalogId, row);
    }
    const out: SignupRunRecord[] = [];
    for (const row of newest.values()) {
      const input = inputOf(row)!;
      const reports = journaledEvents((await runs.get(row.id))?.steps).filter((e) => e.type === 'report');
      const lastReport = latest.get(input.reportId) ?? reports.at(-1)?.report;
      const output = isRecord(row.output) ? (row.output as unknown as SignupRunOutput) : null;
      out.push({
        catalogId: input.catalogId,
        sessionId: input.sessionId,
        startedAt: new Date(row.createdAt).toISOString(),
        ...(lastReport ? { lastReport } : {}),
        ...(typeof output?.connectedAt === 'string' ? { connectedAt: output.connectedAt } : {}),
        ...(index.get(input.reportId)?.unsent ? { unsent: true as const } : {}),
      });
    }
    return out;
  }

  return {
    open: () => {
      open();
    },
    start,
    runForSession: (ids) => {
      const entry = findBySession(ids);
      return entry ? { catalogId: entry.catalogId } : null;
    },
    openSignup: () => {
      let best: Indexed | null = null;
      for (const entry of index.values()) if (!best || entry.createdAt > best.createdAt) best = entry;
      return best?.catalogId ?? null;
    },
    report,
    sent,
    connect,
    resend,
    records,
    suspendForQuit,
    // The sign-up card shows these runs, so the run list doesn't.
    progress: () => null,
    // After quit, a step may be held forever (see SignupRunDeps.suspended): only the host's own work is waited for.
    settled: () => (suspended() ? work.settled() : work.settled(engine)),
  };
}

/**
 * Slack between the chat's creation and the run's: the chat is made first, so its session can
 * start a little before `startedAt`.
 */
const CHAT_BEFORE_RUN_MS = 60_000;

/**
 * Messages Hermes holds for a sign-up chat, from `session.list`. It leaves out a session with no
 * messages, so a missing chat has none, but only when the list provably reaches back past the
 * chat's start: a listed row last active before it. The list is cut at 100 rows before
 * `listSessions` drops empty cron rows, so a short list isn't proof. Null otherwise, or when a
 * listed row has no count: a wrong "unsent" would offer to send the recipe twice.
 */
export function messageCountIn(
  sessions: ReadonlyArray<Pick<HermesChatThreadSummary, 'id' | 'updatedAt' | 'messageCount'>>,
  sessionId: string,
  startedAt: number
): number | null {
  const row = sessions.find((s) => s.id === sessionId);
  if (row) return row.messageCount ?? null;
  const reachesBack = sessions.some((s) => s.updatedAt !== undefined && Date.parse(s.updatedAt) < startedAt - CHAT_BEFORE_RUN_MS);
  return reachesBack ? 0 : null;
}

async function liveMessageCount(sessionId: string, startedAt: number): Promise<number | null> {
  try {
    const { getHermesGatewaySession } = await import('../assistant/hermes/hermesGatewaySession');
    return messageCountIn(await getHermesGatewaySession().listSessions(), sessionId, startedAt);
  } catch {
    return null;
  }
}

/** The take, save and probe the run calls, loaded when first used. */
async function liveConnectDeps(): Promise<Pick<ConnectCaptureDeps, 'take' | 'save' | 'probe' | 'delay'>> {
  const [{ getHermesGatewaySession }, { saveLlmConnectionChecked }, { probeSlotHealth }] = await Promise.all([
    import('../assistant/hermes/hermesGatewaySession'),
    import('../onboarding/ipcHandlers'),
    import('../onboarding/probeSlotHealth'),
  ]);
  return {
    take: (params) => getHermesGatewaySession().requestVault('vault.take', params),
    save: saveLlmConnectionChecked,
    probe: probeSlotHealth,
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

let shared: SignupRunHost | null = null;

/** The app's sign-up host: the shared journal, the active stack location, and the live take, save and probe. */
export function getSignupRunHost(): SignupRunHost {
  shared ??= createSignupRunHost({
    store: getRunJournal(),
    scope: stackLocationScope,
    onStackChange: onAssistantStackLifecycle,
    deps: {
      takeAndSave: async (entry, captureId, onTakeSent) => takeAndSaveCapture({ entry, captureId, onTakeSent }, await liveConnectDeps()),
      slotHasKey: (entry) => slotHasStoredKey(catalogSlotId(entry.id)),
      probe: async (entry, isDefault) => probeCapturedSlot({ entry, isDefault }, await liveConnectDeps()),
      now: Date.now,
    },
    messageCount: liveMessageCount,
    removeOldStore: () => rmSync(join(app.getPath('userData'), 'provider-signup-runs.json'), { force: true }),
    onChanged: () => broadcast('provider-signup:changed'),
    log: (message, data) => persistDebugLog('provider-signup', message, data),
  });
  return shared;
}
