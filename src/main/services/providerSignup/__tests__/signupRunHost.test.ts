import type { RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogEntry, type CatalogProviderId } from '../../../../shared/providerCatalog';
import {
  SIGNUP_REPORTS_JOURNALED_MAX,
  SIGNUP_RUN_MAX_AGE_MS,
  SIGNUP_START_GRACE_MS,
  type SignupReport,
} from '../../../../shared/providerSignupRuns';
import { NO_RUN } from '../captureBinding';
import type { TakeAndSaveResult } from '../connectCapture';
import { SIGNUP_RUN, type SignupRunInput } from '../signupRunKind';
import { createSignupRunHost, messageCountIn, SIGNUP_CLOSED_BEFORE_TAKE, SIGNUP_CLOSING, type SignupRunHost } from '../signupRunHost';

vi.mock('../../runs/runJournal', () => ({ getRunJournal: vi.fn() }));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const T0 = Date.parse('2026-12-18T12:00:00.000Z');
const CAPTURE = `capture_${'c'.repeat(32)}`;
const CAPTURE_2 = `capture_${'d'.repeat(32)}`;
const NEVER_FOUND = 'Hermes no longer has the key, so nothing was saved. Ask the agent to create a new key.';
const SECRET_TEXT = 'reason-text-from-a-web-page';

let seq = 0;
const reportId = () => (seq++).toString(16).padStart(32, '0');

const input = (over: Partial<SignupRunInput> = {}): SignupRunInput => ({
  catalogId: 'venice',
  reportId: reportId(),
  sessionId: `session-${seq}`,
  profile: { email: 'person@example.com' },
  ...over,
});

const report = (step: SignupReport['step'], over: Partial<SignupReport> = {}): SignupReport => ({
  step,
  status: 'working',
  at: new Date(Date.now()).toISOString(),
  ...over,
});

interface Harness {
  host: SignupRunHost;
  store: RunStore;
  logs: Array<[string, Record<string, unknown>]>;
  changed: ReturnType<typeof vi.fn>;
  removeOldStore: ReturnType<typeof vi.fn>;
  messageCount: ReturnType<typeof vi.fn>;
  takeAndSave: ReturnType<typeof vi.fn>;
  setScope(scope: string): void;
}

const hosts: SignupRunHost[] = [];

function harness(
  over: {
    store?: RunStore;
    scope?: string;
    messageCount?: (sessionId: string) => Promise<number | null>;
    takeAndSave?: (...args: unknown[]) => Promise<TakeAndSaveResult>;
    slotHasKey?: () => boolean;
  } = {}
): Harness {
  const store = over.store ?? memoryStore();
  let scope = over.scope ?? 'local:/a';
  const listeners = new Set<() => void>();
  const logs: Harness['logs'] = [];
  const changed = vi.fn();
  const removeOldStore = vi.fn();
  const messageCount = vi.fn(over.messageCount ?? (async () => 1));
  const takeAndSave = vi.fn(
    over.takeAndSave ??
      (async (_entry: unknown, _id: unknown, onTakeSent: () => Promise<void>) => {
        await onTakeSent();
        return { ok: true, isDefault: false } as TakeAndSaveResult;
      })
  );
  const host = createSignupRunHost({
    store,
    scope: () => scope,
    onStackChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    deps: {
      takeAndSave: takeAndSave as never,
      slotHasKey: over.slotHasKey ?? (() => false),
      probe: async (_entry, isDefault) => ({ health: 'reachable', isDefault }),
      now: () => Date.now(),
    },
    messageCount,
    removeOldStore,
    onChanged: changed,
    log: (message, data) => logs.push([message, data]),
    now: () => Date.now(),
  });
  hosts.push(host);
  return {
    host,
    store,
    logs,
    changed,
    removeOldStore,
    messageCount,
    takeAndSave,
    setScope: (next) => {
      scope = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

/** Ends a host as a quit does, so a second host over the same store stands for the next launch. */
async function relaunch(a: Harness, over: Parameters<typeof harness>[0] = {}): Promise<Harness> {
  a.host.suspendForQuit();
  await a.host.settled();
  return harness({ store: a.store, ...over });
}

async function started(h: Harness, runInput = input()): Promise<{ runId: string; input: SignupRunInput }> {
  h.host.open();
  const result = await h.host.start(runInput);
  if ('error' in result) throw new Error(result.error);
  await h.host.settled();
  return { runId: result.runId, input: runInput };
}

/** Resolves once a fake's body is entered; tests never settle a host whose step body never returns. */
function entered(): { signal(): void; done: Promise<void> } {
  let signal!: () => void;
  const done = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { signal, done };
}

async function eventsOf(store: RunStore, runId: string): Promise<unknown[]> {
  const found = await store.get(runId);
  return (found?.steps ?? [])
    .filter((s) => s.key.startsWith('event-') && s.status === 'completed')
    .map((s) => s.result);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.suspendForQuit();
  vi.useRealTimers();
});

describe('open', () => {
  it('removes the old store once, and is idempotent', async () => {
    const h = harness();
    h.host.open();
    h.host.open();
    await h.host.settled();
    expect(h.removeOldStore).toHaveBeenCalledTimes(1);
  });

  it('a failing removal of the old store is logged, not thrown', async () => {
    const h = harness();
    h.removeOldStore.mockImplementation(() => {
      throw new Error('EACCES');
    });
    expect(() => h.host.open()).not.toThrow();
    await h.host.settled();
    expect(h.logs.some(([m]) => m === 'old store not removed')).toBe(true);
  });
});

describe('start', () => {
  it('starts a provider.signup run and indexes it', async () => {
    const h = harness();
    const { runId, input: runInput } = await started(h);
    const found = await h.store.get(runId);
    expect(found?.run).toMatchObject({ kind: SIGNUP_RUN, dedupeKey: 'provider-signup', subjects: ['venice'], scope: 'local:/a' });
    expect(h.host.runForSession(['other', runInput.sessionId])).toEqual({ catalogId: 'venice' });
    expect(h.host.openSignup()).toBe('venice');
    expect(h.changed).toHaveBeenCalled();
  });

  it('gives up the open sign-up first (2a)', async () => {
    const h = harness();
    const first = await started(h);
    const second = await started(h, input({ catalogId: 'near' }));
    expect((await h.store.get(first.runId))?.run.status).toBe('interrupted');
    expect((await h.store.get(second.runId))?.run.status).toBe('waiting');
    expect(h.logs).toContainEqual(['signup given up', { runId: first.runId, kind: SIGNUP_RUN, reason: 'new sign-up' }]);
    expect(h.host.openSignup()).toBe('near');
    expect(h.host.runForSession([first.input.sessionId])).toBeNull();
    expect(h.host.report(first.input.reportId, report('account_form'))).toBe('unknown');
  });

  it('gives up an open sign-up left on another stack location, which would otherwise hold the dedupe key', async () => {
    const h = harness();
    const first = await started(h);
    h.setScope('local:/b');
    await h.host.settled();
    const second = await started(h, input({ catalogId: 'near' }));
    expect((await h.store.get(first.runId))?.run.status).toBe('interrupted');
    expect(second.runId).not.toBe(first.runId);
  });
});

describe('reports', () => {
  it('answers recorded for a live run and journals the report', async () => {
    const h = harness();
    const { runId, input: runInput } = await started(h);
    expect(h.host.report(runInput.reportId, report('account_form', { reason: SECRET_TEXT }))).toBe('recorded');
    await h.host.settled();
    expect(JSON.stringify(await eventsOf(h.store, runId))).toContain('account_form');
    expect(JSON.stringify(h.logs)).not.toContain(SECRET_TEXT);
  });

  it('answers unknown for an id no run has', async () => {
    const h = harness();
    await started(h);
    expect(h.host.report('f'.repeat(32), report('account_form'))).toBe('unknown');
  });

  it('answers connected for a run that connected, and unknown for one given up', async () => {
    const h = harness();
    const { input: connected } = await started(h);
    await expect(h.host.connect([connected.sessionId], { captureId: CAPTURE, slotHadKey: false })).resolves.toMatchObject({ ok: true });
    await h.host.settled();
    expect(h.host.report(connected.reportId, report('key_handed_over'))).toBe('connected');

    const { input: givenUp } = await started(h, input({ catalogId: 'near' }));
    await started(h, input({ catalogId: 'huggingface' }));
    expect(h.host.report(givenUp.reportId, report('account_form'))).toBe('unknown');
  });

  it('journals at most SIGNUP_REPORTS_JOURNALED_MAX reports; later ones reach the card only from memory', async () => {
    const h = harness();
    const { runId, input: runInput } = await started(h);
    for (let i = 0; i < SIGNUP_REPORTS_JOURNALED_MAX; i++) {
      expect(h.host.report(runInput.reportId, report('account_form'))).toBe('recorded');
      await h.host.settled();
    }
    expect(h.host.report(runInput.reportId, report('verification', { status: 'waiting', reason: 'r', next: 'n' }))).toBe('recorded');
    await h.host.settled();
    const reports = (await eventsOf(h.store, runId)).filter((e) => (e as { type: string }).type === 'report');
    expect(reports).toHaveLength(SIGNUP_REPORTS_JOURNALED_MAX);
    const [record] = await h.host.records();
    expect(record.lastReport?.step).toBe('verification');
  });

  it('reports posted in a burst still stop at the cap', async () => {
    const h = harness();
    const { runId, input: runInput } = await started(h);
    for (let i = 0; i <= SIGNUP_REPORTS_JOURNALED_MAX; i++) h.host.report(runInput.reportId, report('account_form'));
    await h.host.settled();
    const reports = (await eventsOf(h.store, runId)).filter((e) => (e as { type: string }).type === 'report');
    expect(reports).toHaveLength(SIGNUP_REPORTS_JOURNALED_MAX);
  });

  it('a report posted while the engine is still opening is picked up once it parks', async () => {
    const a = harness();
    const { runId, input: runInput } = await started(a);
    const b = await relaunch(a);
    b.host.open();
    expect(b.host.report(runInput.reportId, report('signed_in'))).toBe('recorded');
    await b.host.settled();
    expect(JSON.stringify(await eventsOf(b.store, runId))).toContain('signed_in');
    expect((await b.store.get(runId))?.run.status).toBe('waiting');
  });
});

describe('connect', () => {
  it('queues the connect and resolves with the run outcome', async () => {
    const h = harness();
    const { runId, input: runInput } = await started(h);
    const outcome = await h.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false });
    expect(outcome).toMatchObject({ ok: true, catalogId: 'venice', health: 'reachable', isDefault: false });
    await h.host.settled();
    expect((await h.store.get(runId))?.run.status).toBe('completed');
    expect(JSON.stringify(h.logs)).not.toContain(CAPTURE);
  });

  it('a second connect after a failed one gets its own outcome, not the replayed failure', async () => {
    const results: TakeAndSaveResult[] = [{ ok: false, error: NEVER_FOUND }, { ok: true, isDefault: true }];
    const h = harness({ takeAndSave: async () => results.shift()! });
    const { input: runInput } = await started(h);
    await expect(h.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false })).resolves.toMatchObject({
      ok: false,
      error: NEVER_FOUND,
    });
    await h.host.settled();
    await expect(h.host.connect([runInput.sessionId], { captureId: CAPTURE_2, slotHadKey: false })).resolves.toMatchObject({
      ok: true,
      isDefault: true,
    });
  });

  it('a connect posted while the engine is still opening is taken', async () => {
    const a = harness();
    const { runId, input: runInput } = await started(a);
    const b = await relaunch(a);
    b.host.open();
    const outcome = await b.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false });
    expect(outcome).toMatchObject({ ok: true });
    await b.host.settled();
    expect((await b.store.get(runId))?.run.status).toBe('completed');
  });

  it('a connect for a run on another stack location is refused with NO_RUN and takes nothing', async () => {
    const h = harness();
    const { input: runInput } = await started(h);
    h.setScope('ssh:{"host":"b"}');
    await h.host.settled();
    await expect(h.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false })).resolves.toEqual({
      ok: false,
      error: NO_RUN,
    });
    expect(h.takeAndSave).not.toHaveBeenCalled();
    expect(h.host.runForSession([runInput.sessionId])).toBeNull();

    h.setScope('local:/a');
    await h.host.settled();
    expect(h.host.runForSession([runInput.sessionId])).toEqual({ catalogId: 'venice' });
  });

  it('a waiting connect resolves with the closing text when the host is suspended for quit', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const taking = entered();
    const h = harness({
      takeAndSave: async () => {
        taking.signal();
        await gate;
        return { ok: true, isDefault: false };
      },
    });
    const { input: runInput } = await started(h);
    const pending = h.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false });
    await taking.done;
    h.host.suspendForQuit();
    await expect(pending).resolves.toEqual({
      ok: false,
      catalogId: 'venice',
      displayName: catalogEntry('venice')!.displayName,
      error: SIGNUP_CLOSING,
    });
    expect(h.logs.some(([m]) => m === 'runs suspended for quit')).toBe(true);
    release();
  });

  it('on quit, a connect still queued behind a busy run is told its key was not taken', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const taking = entered();
    const h = harness({
      takeAndSave: async () => {
        taking.signal();
        await gate;
        return { ok: false, error: NEVER_FOUND };
      },
    });
    const { input: runInput } = await started(h);
    const first = h.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false });
    await taking.done;
    const second = h.host.connect([runInput.sessionId], { captureId: CAPTURE_2, slotHadKey: false });
    await vi.advanceTimersByTimeAsync(0);
    h.host.suspendForQuit();
    await expect(first).resolves.toMatchObject({ ok: false, error: SIGNUP_CLOSING });
    await expect(second).resolves.toMatchObject({ ok: false, error: SIGNUP_CLOSED_BEFORE_TAKE });
    release();
  });

  it('a connect cut off before the take is taken on the next launch, and the card shows it connected', async () => {
    const taking = entered();
    const a = harness({
      takeAndSave: () => {
        taking.signal();
        return new Promise<never>(() => undefined);
      },
    });
    const { runId, input: runInput } = await started(a);
    void a.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false });
    await taking.done;
    a.host.suspendForQuit();

    const b = harness({ store: a.store });
    b.host.open();
    await b.host.settled();
    expect(b.takeAndSave).toHaveBeenCalledTimes(1);
    expect((await b.store.get(runId))?.run.status).toBe('completed');
    const [record] = await b.host.records();
    expect(record.connectedAt).toBe(new Date(T0).toISOString());
  });
});

describe('quit mid-connect', () => {
  const TEARDOWN = "Boundary couldn't take the key from Hermes, so nothing was saved: socket closed";

  it('a take that fails after suspendForQuit is not journaled; the next launch takes the key', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const taking = entered();
    const a = harness({
      takeAndSave: async (_entry: unknown, _id: unknown, onTakeSent: () => Promise<void>) => {
        await (onTakeSent as () => Promise<void>)();
        taking.signal();
        await gate;
        return { ok: false, error: TEARDOWN } as TakeAndSaveResult;
      },
    });
    const { runId, input: runInput } = await started(a);
    const pending = a.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false });
    await taking.done;
    a.host.suspendForQuit();
    await expect(pending).resolves.toMatchObject({ error: SIGNUP_CLOSING });
    release();
    // Lets A's step body finish whatever it does with the failure before the next launch reads the journal.
    await vi.advanceTimersByTimeAsync(1000);
    await a.host.settled();
    const step = (await a.store.get(runId))?.steps.find((s) => s.key === 'take-and-save-1');
    expect(step?.status).toBe('started');

    const b = harness({ store: a.store });
    b.host.open();
    await b.host.settled();
    expect(b.takeAndSave).toHaveBeenCalledTimes(1);
    expect((await b.store.get(runId))?.run.status).toBe('completed');
  });

  it('a Connect that arrives after suspendForQuit is told its key was not taken', async () => {
    const h = harness();
    const { input: runInput } = await started(h);
    h.host.suspendForQuit();
    await expect(h.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false })).resolves.toMatchObject({
      ok: false,
      error: SIGNUP_CLOSED_BEFORE_TAKE,
    });
    expect(h.takeAndSave).not.toHaveBeenCalled();
  });

  /** A run on /a left running by a quit inside its take. */
  async function leftRunning(): Promise<{ store: RunStore; runId: string }> {
    const taking = entered();
    const a = harness({
      takeAndSave: () => {
        taking.signal();
        return new Promise<never>(() => undefined);
      },
    });
    const { runId, input: runInput } = await started(a);
    void a.host.connect([runInput.sessionId], { captureId: CAPTURE, slotHadKey: false });
    await taking.done;
    a.host.suspendForQuit();
    expect((await a.store.get(runId))?.run.status).toBe('running');
    return { store: a.store, runId };
  }

  it('a new start on another location ends a run left running there, instead of answering busy', async () => {
    const { store, runId } = await leftRunning();
    const b = harness({ store, scope: 'local:/b' });
    const second = await started(b, input({ catalogId: 'near' }));
    expect(second.runId).not.toBe(runId);
    expect((await store.get(runId))?.run.status).toBe('stopped');
    expect(b.logs).toContainEqual(['signup given up', { runId, kind: SIGNUP_RUN, reason: 'new sign-up' }]);
  });

  it('the 24-hour expiry ends a run left running on another location', async () => {
    const { store, runId } = await leftRunning();
    vi.setSystemTime(T0 + SIGNUP_RUN_MAX_AGE_MS + 1);
    const b = harness({ store, scope: 'local:/b' });
    b.host.open();
    await b.host.settled();
    expect((await store.get(runId))?.run.status).toBe('stopped');
    expect(b.logs).toContainEqual(['run expired', { runId, kind: SIGNUP_RUN }]);
  });
});

describe('unsent', () => {
  it('after a relaunch, a run with no sent or report reads the chat: 0 messages marks it unsent', async () => {
    const a = harness();
    const { input: runInput } = await started(a);
    vi.setSystemTime(T0 + SIGNUP_START_GRACE_MS + 1);
    const b = await relaunch(a, { messageCount: async () => 0 });
    b.host.open();
    await b.host.settled();
    expect(b.messageCount).toHaveBeenCalledWith(runInput.sessionId, T0);
    const [record] = await b.host.records();
    expect(record.unsent).toBe(true);
    expect(b.host.resend('venice')).toEqual({ threadId: runInput.sessionId, prompt: expect.stringContaining(runInput.reportId) });
  });

  it('messages in the chat post sent', async () => {
    const a = harness();
    const { runId } = await started(a);
    const b = await relaunch(a, { messageCount: async () => 2 });
    b.host.open();
    await b.host.settled();
    expect(await eventsOf(b.store, runId)).toContainEqual({ type: 'sent' });
    const [record] = await b.host.records();
    expect(record.unsent).toBeUndefined();
    expect(b.host.resend('venice')).toBeNull();
  });

  it('a gateway that cannot answer leaves the run as it is', async () => {
    const a = harness();
    const { runId } = await started(a);
    const b = await relaunch(a, { messageCount: async () => null });
    b.host.open();
    await b.host.settled();
    expect(await eventsOf(b.store, runId)).toEqual([]);
    const [record] = await b.host.records();
    expect(record.unsent).toBeUndefined();
  });

  it('a run with a journaled sent is not read again', async () => {
    const a = harness();
    const { input: runInput } = await started(a);
    a.host.sent(runInput.sessionId);
    await a.host.settled();
    const b = await relaunch(a, { messageCount: async () => 0 });
    b.host.open();
    await b.host.settled();
    expect(b.messageCount).not.toHaveBeenCalled();
  });

  it('a run started in this process is not unsent until the grace passes without sent', async () => {
    const h = harness({ messageCount: async () => 0 });
    await started(h);
    expect((await h.host.records())[0].unsent).toBeUndefined();
    await vi.advanceTimersByTimeAsync(SIGNUP_START_GRACE_MS);
    await h.host.settled();
    expect((await h.host.records())[0].unsent).toBe(true);
  });

  it('sent within the grace keeps it sent', async () => {
    const h = harness({ messageCount: async () => 0 });
    const { runId, input: runInput } = await started(h);
    h.host.sent(runInput.sessionId);
    await vi.advanceTimersByTimeAsync(SIGNUP_START_GRACE_MS);
    await h.host.settled();
    expect(h.messageCount).not.toHaveBeenCalled();
    expect(await eventsOf(h.store, runId)).toEqual([{ type: 'sent' }]);
    expect((await h.host.records())[0].unsent).toBeUndefined();
  });

  it('sent clears an unsent run', async () => {
    const a = harness();
    const { input: runInput } = await started(a);
    const b = await relaunch(a, { messageCount: async () => 0 });
    b.host.open();
    await b.host.settled();
    b.host.sent(runInput.sessionId);
    await b.host.settled();
    expect((await b.host.records())[0].unsent).toBeUndefined();
  });
});

describe('expiry', () => {
  it('gives up waiting sign-ups past the age limit at open and on the timer, on any stack location', async () => {
    const a = harness();
    const old = await started(a);
    vi.setSystemTime(T0 + SIGNUP_RUN_MAX_AGE_MS / 2);
    a.setScope('local:/b');
    await a.host.settled();
    const newer = await started(a, input({ catalogId: 'near' }));
    // Starting on /b gave up the run on /a (2a).
    expect((await a.store.get(old.runId))?.run.status).toBe('interrupted');

    vi.setSystemTime(T0 + SIGNUP_RUN_MAX_AGE_MS / 2 + 1);
    const b = await relaunch(a, { scope: 'local:/a' });
    b.host.open();
    await b.host.settled();
    expect((await b.store.get(newer.runId))?.run.status).toBe('waiting');

    await vi.advanceTimersByTimeAsync(SIGNUP_RUN_MAX_AGE_MS + 10 * 60_000);
    await b.host.settled();
    expect((await b.store.get(newer.runId))?.run.status).toBe('interrupted');
    expect(b.logs).toContainEqual(['run expired', { runId: newer.runId, kind: SIGNUP_RUN }]);
  });

  it('gives up a run already too old at open', async () => {
    const a = harness();
    const { runId } = await started(a);
    vi.setSystemTime(T0 + SIGNUP_RUN_MAX_AGE_MS + 1);
    const b = await relaunch(a);
    b.host.open();
    await b.host.settled();
    expect((await b.store.get(runId))?.run.status).toBe('interrupted');
    expect(await b.host.records()).toEqual([]);
  });
});

describe('records', () => {
  it('lists the newest live or connected run per provider with its last report', async () => {
    const h = harness();
    const { input: connected } = await started(h);
    h.host.report(connected.reportId, report('key_created'));
    await h.host.settled();
    await h.host.connect([connected.sessionId], { captureId: CAPTURE, slotHadKey: false });
    await h.host.settled();
    vi.setSystemTime(T0 + 1000);
    const { input: live } = await started(h, input({ catalogId: 'near' }));
    h.host.report(live.reportId, report('account_form'));
    await h.host.settled();

    const records = await h.host.records();
    const byId = new Map(records.map((r) => [r.catalogId, r]));
    expect(byId.get('venice' as CatalogProviderId)).toEqual({
      catalogId: 'venice',
      sessionId: connected.sessionId,
      startedAt: new Date(T0).toISOString(),
      lastReport: expect.objectContaining({ step: 'key_created' }),
      connectedAt: new Date(T0).toISOString(),
    });
    expect(byId.get('near' as CatalogProviderId)).toEqual({
      catalogId: 'near',
      sessionId: live.sessionId,
      startedAt: new Date(T0 + 1000).toISOString(),
      lastReport: expect.objectContaining({ step: 'account_form' }),
    });
    expect(JSON.stringify(records)).not.toContain(live.reportId);
  });

  it('leaves out runs on another stack location', async () => {
    const h = harness();
    await started(h);
    h.setScope('local:/b');
    await h.host.settled();
    expect(await h.host.records()).toEqual([]);
    expect(h.host.openSignup()).toBeNull();
  });
});

describe('quit', () => {
  it('after suspendForQuit a report is not nudged into the run', async () => {
    const h = harness();
    const { runId, input: runInput } = await started(h);
    h.host.suspendForQuit();
    h.host.report(runInput.reportId, report('account_form'));
    await h.host.settled();
    expect(await eventsOf(h.store, runId)).toEqual([]);
  });

  it('after suspendForQuit a switch of stack location leaves the index as it is', async () => {
    const h = harness();
    const { input: runInput } = await started(h);
    h.host.suspendForQuit();
    h.setScope('ssh:{"host":"b"}');
    await h.host.settled();
    expect(h.host.runForSession([runInput.sessionId])).toEqual({ catalogId: 'venice' });
  });

  it('refuses a start after suspendForQuit', async () => {
    const h = harness();
    h.host.open();
    h.host.suspendForQuit();
    await expect(h.host.start(input())).resolves.toEqual({ error: 'Boundary is quitting.' });
    expect(await h.store.list({ kind: SIGNUP_RUN })).toEqual([]);
  });
});

describe('messageCountIn', () => {
  const row = (id: string, updatedAt: number, messageCount?: number) => ({
    id,
    updatedAt: new Date(updatedAt).toISOString(),
    ...(messageCount === undefined ? {} : { messageCount }),
  });
  const HOUR = 3_600_000;

  it('reads a listed chat', () => {
    expect(messageCountIn([row('a', T0, 3)], 'a', T0)).toBe(3);
  });

  it('a listed row without a count (an older stack) cannot tell', () => {
    expect(messageCountIn([row('a', T0)], 'a', T0)).toBeNull();
  });

  it('a chat missing from a list that reaches back past its start has no messages', () => {
    expect(messageCountIn([row('b', T0 + HOUR, 1), row('c', T0 - HOUR, 2)], 'a', T0)).toBe(0);
  });

  it('a chat missing from a short list whose rows are all newer cannot tell (the list may be cut)', () => {
    expect(messageCountIn([row('b', T0 + HOUR, 1), row('c', T0 + 2 * HOUR, 2)], 'a', T0)).toBeNull();
  });

  it('a row only seconds older than the run start does not count: the chat starts just before the run', () => {
    expect(messageCountIn([row('b', T0 - 1000, 1)], 'a', T0)).toBeNull();
  });

  it('an empty list cannot tell', () => {
    expect(messageCountIn([], 'a', T0)).toBeNull();
  });
});
