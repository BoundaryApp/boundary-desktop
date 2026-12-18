import {
  answerStatus,
  isDestructive,
  keptScopes,
  NOT_RUN,
  offeredAnswers,
  runPackage,
  settleRunStatus,
  STOPPED,
  stepKind,
  unreachedStep,
  type BundledPackage,
  type CardAsk,
  type Clock,
  type ExecResult,
  type RoleExecutor,
  type RunReport,
  type StepReport,
} from '../core';
import { errorName, readCleared, type HostDriver } from '../driver';
import { hostText, type CleanupFailure, type CleanupLeft, type HostPolicy, type HostText } from '../host';
import {
  ACTION_TIMEOUT_MS,
  CARD_ANSWER_MS,
  DESTRUCTIVE_ANSWER_MS,
  EXPECT_POLL_MS,
  HEARTBEAT_MS,
  OFFLINE_GRACE_MS,
  QUERY_TIMEOUT_MS,
  READY_ANSWER_MS,
  readToConductor,
  START_ANSWER_MS,
  type PeerRef,
  type ToTester,
  type Transport,
} from '../protocol';
import { cardInput, countAsks, outlineOf, runMinutes, type CardHost } from '../tester';
import type { ConductorState, ReportEntry, StartInput, StartResult, Waiting } from '../view';
import { capped } from './capped';
import { PeerCaller, type PeerClock } from './peerCaller';
import type { RunConfirmations } from './runConfirmations';

/** What a run's keeps backup does; a package that keeps anything doesn't start without one. */
export interface RunKeeps {
  /** `everything` when a backup copies all the host's data, not only the kept scopes. */
  copies: 'everything' | 'only';
  take(run: string, scopes: string[]): Promise<{ ok: true } | { ok: false; error: string }>;
  restore(run: string): Promise<{ restored: boolean; failed: { error: string }[] }>;
  pending(run: string): boolean;
  report(run: string): RunReport['backup'] | undefined;
  forget(run: string): void;
  /**
   * Why no run may start now, such as an earlier run's backup being put back; null when one may.
   * `keepsData` is whether the package keeps anything. Worded by the host.
   */
  startRefusal?(keepsData: boolean): string | null;
}

export interface ConductorDeps<L = unknown, F extends CleanupFailure = CleanupFailure> {
  driver: HostDriver<string, string, F>;
  cards: CardHost;
  transport: Transport;
  policy: HostPolicy<L, F>;
  /** Runs whose destructive warning was confirmed; shared with the host's driver. */
  confirmations: RunConfirmations;
  /** Backs up what a package keeps; a package that keeps anything doesn't start without it. */
  keeps?: RunKeeps;
  packages: BundledPackage[];
  recordReport(entry: ReportEntry): void;
  clock: PeerClock & { now(): number };
  log(message: string, data: Record<string, unknown>): void;
  writeReport(report: RunReport): Promise<string>;
  me(): { identity: string; name: string };
  nameOf(to: PeerRef): string;
  /** 16 lowercase hex characters; also used for call ids. */
  newRunId(): string;
  transportRunning(): boolean;
}

interface Tester {
  role: string;
  identity: string;
  name: string;
  caller: PeerCaller;
  /** The first message to this tester couldn't be handed to the transport. */
  unreachable: boolean;
  /** Why the tester's machine is out of the run: its `stopped` reason, or `offline`. */
  halted: string | null;
  /** Presence samples in a row that found the tester offline. */
  offlineSamples: number;
  /** Presence samples are skipped before this time: the tester's offline window and its grace. */
  offlineUntil: number;
  /** Resolves once `halted` is set. */
  gone: Promise<void>;
  release(): void;
}

interface Active {
  run: string;
  /** Null for a run on this machine alone, which has no testers. */
  channel: string | null;
  entry: BundledPackage;
  testers: Tester[];
  abort: AbortController;
  /**
   * Aborted, with `abort`, by this machine's Stop or a quit, never by a tester's halt. The runner
   * keeps running this machine's checks after a halt until this aborts.
   */
  userStop: AbortController;
  /** Resolves when the run is aborted. */
  aborted: Promise<void>;
  /** Executor calls in progress, so an abort can tell whether a step was running. */
  inFlight: number;
  localAsks: number;
  /** Ask me before my steps: this machine's approvals show cards. Otherwise they're allowed by Start. */
  askOwnSteps: boolean;
  /** Set when a tester's machine stopped the run: the text for the step that was running. */
  stopNote: { text: string; stepsBefore: number; busy: boolean } | null;
  /** Stops listening for the testers' `stopped`. */
  unsubscribe: (() => void)[];
  /** The stop text landed on a step. */
  tagged: boolean;
  /** The app is quitting: no backup is put back, even by an end sequence already under way. */
  quitting: boolean;
  /** `stopForQuit` took over the end sequence. */
  quit: boolean;
  startedAt: number;
  /** Role names to who played them, for the report. */
  players: RunReport['roles'];
  /** Settles when `conduct` has finished, once it started. */
  conducting: Promise<void> | null;
  /** Set by the first `endTestersOnce`. */
  testersEnded?: Promise<Record<string, Cleanup>>;
  /** The runner has returned and the end sequence is under way. */
  ending: boolean;
  /** Changed answers by step id, put on the report before it is written. */
  corrections: Map<string, Pick<StepReport, 'status' | 'answer' | 'corrected'>>;
  /** The report is being written; corrections are refused from then on. */
  sealed: boolean;
  /** Cards open on testers' machines; `state.waiting` is the oldest. */
  waits: Set<Waiting>;
  state: NonNullable<ConductorState>;
}

interface Saved {
  reportPath?: string;
  error?: string;
}

/** Offline samples in a row before a tester counts as gone; one can be a blip in the member list. */
const OFFLINE_SAMPLES = 2;

type Cleanup = NonNullable<RunReport['cleanup']>[string];
interface LocalCleanup {
  removed: number;
  failed: number;
  left: CleanupLeft;
  /** What the run ends with: why the backup wasn't put back, or the host's text for what cleanup left. */
  error?: string;
}

/**
 * Runs a bundled package from the developer's machine: developer roles on this machine's driver,
 * each tester role on the assigned peer's machine through a PeerCaller. One run at a time.
 */
export class Conductor<L = unknown, F extends CleanupFailure = CleanupFailure> {
  private active: Active | null = null;
  private last: ConductorState = null;
  /** Callers that may still get replies, including those waiting on `end` after the run. */
  private readonly callers = new Set<PeerCaller>();
  private readonly listeners = new Set<() => void>();

  private readonly text: HostText;

  constructor(private readonly deps: ConductorDeps<L, F>) {
    this.text = hostText(deps.policy);
  }

  state(): ConductorState {
    const s = this.active?.state ?? this.last;
    return s ? { ...s, steps: [...s.steps] } : null;
  }

  onState(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** A message from the transport; `from.peer` is the sender the transport vouches for. */
  receive(from: PeerRef, payload: unknown): void {
    const msg = readToConductor(payload);
    if (!msg) return;
    if (msg.t === 'correct') {
      this.correctFromTester(from, msg);
      return;
    }
    for (const caller of [...this.callers]) {
      if (caller.to.channel === from.channel) caller.receive(msg, from.peer);
    }
  }

  /**
   * Ends the run for a quit: aborts it, tells each tester to stop (without waiting), cleans up
   * this machine's run and saves what the report has so far. Resolves after `capMs` at the latest.
   */
  stopForQuit(capMs: number): Promise<void> {
    const a = this.active;
    if (!a) return Promise.resolve();
    a.quitting = true;
    const work = a.ending && a.conducting ? a.conducting : this.quitRun(a);
    return capped(work, capMs, this.deps.clock);
  }

  /** This machine's changed answer to a question step of a developer role, until the report is written. */
  correctAnswer(step: string, answer: string): { ok: true } | { ok: false; error: string } {
    const a = this.active;
    if (!a) return this.refuseCorrection(null, 'no run', 'No test run is going.');
    const role = a.entry.pkg.steps.find((s) => s.id === step)?.role;
    if (role === undefined || a.entry.pkg.roles[role]?.who !== 'developer') {
      return this.refuseCorrection(a, 'not this role', this.text.notThisRole);
    }
    return this.correct(a, role, step, answer);
  }

  /** A tester's changed answer: taken only from the tester playing the step's role, in this run's channel. */
  private correctFromTester(from: PeerRef, msg: { run: string; step: string; answer: string }): void {
    const a = this.active;
    if (!a || a.run !== msg.run || a.channel !== from.channel) {
      this.refuseCorrection(null, 'no run', '');
      return;
    }
    const t = a.testers.find((x) => x.identity === from.peer);
    if (!t) {
      this.refuseCorrection(a, 'not a tester', '');
      return;
    }
    this.correct(a, t.role, msg.step, msg.answer);
  }

  private refuseCorrection(a: Active | null, reason: string, error: string): { ok: false; error: string } {
    this.deps.log('test run correction refused', { ...(a ? { run: a.run } : {}), reason });
    return { ok: false, error };
  }

  /**
   * Re-evaluates a question step from a changed answer, for a step of `role` that was asked and
   * answered. The run's status is recomputed when the report is written; nothing is re-run.
   */
  private correct(a: Active, role: string, step: string, answer: string): { ok: true } | { ok: false; error: string } {
    if (a.sealed) return this.refuseCorrection(a, 'report written', 'The run’s report is already written.');
    const def = a.entry.pkg.steps.find((s) => s.id === step);
    if (!def || !('human' in def) || def.role !== role) return this.refuseCorrection(a, 'not a question', 'That step isn’t a question for this role.');
    const i = a.state.steps.findIndex((s) => s.id === step);
    const entry = i < 0 ? undefined : a.state.steps[i];
    if (!entry || entry.answer === undefined) return this.refuseCorrection(a, 'not answered', 'That question hasn’t been answered.');
    if (!offeredAnswers(def.human).includes(answer)) return this.refuseCorrection(a, 'unknown answer', 'That isn’t one of the question’s answers.');
    const change = {
      status: answerStatus(def.human, answer),
      answer,
      // A second correction keeps the first answer as the one replaced.
      corrected: { from: entry.corrected?.from ?? entry.answer, at: this.deps.clock.now() },
    };
    a.corrections.set(step, change);
    const steps = [...a.state.steps];
    steps[i] = { ...entry, ...change };
    a.state = { ...a.state, steps };
    this.deps.log('test run answer corrected', { run: a.run, step, status: change.status });
    this.publish();
    return { ok: true };
  }

  /** Puts the corrections on the runner's report and recomputes its status. */
  private applyCorrections(a: Active, report: RunReport, stopped: boolean): void {
    if (a.corrections.size === 0) return;
    for (const s of report.steps) {
      const change = a.corrections.get(s.id);
      if (change) Object.assign(s, change);
    }
    settleRunStatus(a.entry.pkg, report, stopped);
  }

  /** This machine's Stop. After a tester's halt it still ends the checks the runner runs on this machine. */
  stop(): void {
    const a = this.active;
    if (!a || a.userStop.signal.aborted) return;
    this.deps.log('test run stop asked', { run: a.run });
    this.abort(a, 'user');
  }

  async start(input: StartInput): Promise<StartResult<L>> {
    const fail = (error: string): StartResult<L> => ({ ok: false, error });
    if (this.active) return fail('A test run is already going.');
    const entry = this.deps.packages.find((p) => p.pkg.id === input.packageId);
    if (!entry) return fail(this.text.packageMissing);
    const { pkg } = entry;
    const flagOff = this.deps.policy.flagRefusal(pkg);
    if (flagOff !== null) return fail(flagOff);
    const keepsRefusal = this.deps.keeps?.startRefusal?.(keptScopes(pkg).length > 0) ?? null;
    if (keepsRefusal !== null) return fail(keepsRefusal);
    const roles = Object.entries(pkg.roles);
    // A package with no tester roles runs on this machine alone: it needs no channel and no transport.
    const alone = roles.every(([, r]) => r.who === 'developer');
    if (!alone && input.channel === null) return fail(this.text.chooseChannel);
    if (!alone && !this.deps.transportRunning()) return fail(this.text.transportDown);
    if (roles.some(([, r]) => (r.count ?? 1) > 1)) return fail('Roles for more than one tester come later.');
    for (const role of Object.keys(input.assignments)) {
      if (!Object.hasOwn(pkg.roles, role) || pkg.roles[role].who !== 'tester') {
        return fail(`${role} isn’t a tester role in this package.`);
      }
    }
    const testerRoles = roles.filter(([, r]) => r.who === 'tester').map(([name]) => name);
    const channel = input.channel ?? '';
    for (const role of testerRoles) {
      if (!Object.hasOwn(input.assignments, role)) return fail(`No one is assigned to ${role}.`);
    }
    if (pkg.steps.some((s) => stepKind(s) === 'agent')) return fail('Agent steps can’t run in a test run yet.');

    const run = this.deps.newRunId();
    const outline = outlineOf(pkg, this.deps.policy.describeAction);
    const abort = new AbortController();
    const a: Active = {
      run,
      channel: alone ? null : channel,
      entry,
      testers: testerRoles.map((role) => this.tester(channel, run, role, input.assignments[role], pkg.minAppVersion)),
      abort,
      userStop: new AbortController(),
      aborted: new Promise((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true })),
      inFlight: 0,
      localAsks: 0,
      askOwnSteps: input.askOwnSteps === true,
      stopNote: null,
      unsubscribe: [],
      tagged: false,
      quit: false,
      quitting: false,
      startedAt: this.deps.clock.now(),
      players: {},
      conducting: null,
      ending: false,
      corrections: new Map(),
      sealed: false,
      waits: new Set(),
      state: { run, packageId: pkg.id, title: pkg.title, steps: [], total: pkg.steps.length, status: 'starting', outline: outline.steps, parts: outline.parts, active: null, waiting: null },
    };
    this.active = a;
    // A tester can stop while its start card is still settling, so listen from the first signal.
    a.unsubscribe = a.testers.map((t) => t.caller.onStopped((by) => this.halt(a, t, by)));
    this.publish();
    this.deps.log('test run starting', { run, packageId: pkg.id, testers: a.testers.length });

    const me = this.deps.me();
    const minutes = runMinutes(pkg);
    /** A card on this machine before the run starts; counted so `stop` closes it at once. */
    const askHere = async (...args: Parameters<ConductorDeps['cards']['ask']>): ReturnType<ConductorDeps['cards']['ask']> => {
      a.localAsks += 1;
      try {
        return await this.deps.cards.ask(...args);
      } finally {
        a.localAsks -= 1;
      }
    };
    if (isDestructive(pkg)) {
      // Before the start card and before any tester is asked: nothing is deleted without this answer.
      const areas = roles.flatMap(([role, r]) =>
        r.destroys === undefined
          ? []
          : [
              {
                where: r.who === 'developer' ? this.text.here : (a.testers.find((t) => t.role === role)?.name ?? role),
                items: r.destroys,
                ...(r.keeps ? { keeps: r.keeps.map((scope) => this.text.keepScope(scope)) } : {}),
              },
            ],
      );
      const keeps = keptScopes(pkg).length > 0 ? this.deps.keeps : undefined;
      const card = { kind: 'destructive' as const, developer: me.name, title: pkg.title, areas, ...(keeps ? { backup: keeps.copies } : {}) };
      const warned = await askHere(card, DESTRUCTIVE_ANSWER_MS, 'conductor');
      if (warned !== 'allowed') {
        this.deps.log('test run not started', { run, reason: 'declined' });
        this.finish(a, { error: 'Stopped.' });
        return fail('Stopped.');
      }
      this.deps.confirmations.confirm(run, this.deps.clock.now());
    }
    if (alone) {
      // No tester is asked, so this machine's own start card says what the run will do here.
      const answer = await askHere(
        {
          kind: 'start',
          developer: me.name,
          title: pkg.title,
          channelName: '',
          asks: Object.keys(pkg.roles).reduce((n, role) => n + countAsks(pkg, role), 0),
          minutes,
          supervised: 0,
          lines: this.deps.policy.describeStart(pkg, Object.keys(pkg.roles)),
        },
        START_ANSWER_MS,
        'conductor',
      );
      if (answer !== 'allowed') {
        this.deps.log('test run not started', { run, reason: 'declined' });
        this.finish(a, { error: 'Stopped.' });
        return fail('Stopped.');
      }
    }
    type Answer = { t: Tester; r: Awaited<ReturnType<PeerCaller['start']>> };
    const answers = new Map<Tester, Answer['r']>();
    const starts = a.testers.map(async (t): Promise<Answer> => {
      const r = await this.waitOn(a, { who: t.name, kind: 'start', since: this.deps.clock.now() }, () =>
        t.caller.start({ pkg: { id: pkg.id, hash: entry.hash }, role: t.role, title: pkg.title, asks: 0, minutes, from: me.name }),
      );
      answers.set(t, r);
      return { t, r };
    });
    // The first refusal ends the start without waiting for the other testers' cards.
    const refusal = new Promise<Answer>((resolve) => {
      for (const p of starts) void p.then((x) => x.r.ok === false && resolve(x));
    });
    const allStarted = Promise.all(starts).then((list) => list.find(({ r }) => r.ok === false) ?? ('started' as const));
    /** Closes testers that didn't allow, telling those whose start card may still be open to stop. */
    const dropUnstarted = (): Tester[] => {
      const accepted: Tester[] = [];
      for (const t of a.testers) {
        const r = answers.get(t);
        if (r?.ok === true) {
          accepted.push(t);
          continue;
        }
        if (r === undefined && !t.unreachable) this.send(a, t, { t: 'stop', run });
        t.caller.close();
        this.callers.delete(t.caller);
      }
      for (const stop of a.unsubscribe) stop();
      return accepted;
    };
    const unreachable = a.testers.find((t) => t.unreachable);
    if (unreachable) {
      const error = `Couldn’t reach ${unreachable.name}.`;
      this.deps.log('test run not started', { run, reason: 'unreachable' });
      dropUnstarted();
      this.closeAll(a);
      this.finish(a, { error });
      return fail(error);
    }
    const outcome = await Promise.race([allStarted, refusal, a.aborted.then((): null => null)]);
    if (outcome !== 'started') {
      // A quit has told every tester to stop and closed their callers already.
      if (a.quit) {
        this.finish(a, { error: 'Stopped.' });
        return fail('Stopped.');
      }
      const refused = outcome !== null && outcome.r.ok === false ? outcome : null;
      const error = refused && refused.r.ok === false ? this.text.refusal(refused.t.name, refused.r.reason, a.entry.pkg.minAppVersion) : (a.stopNote?.text ?? 'Stopped.');
      this.deps.log('test run not started', { run, reason: refused && refused.r.ok === false ? refused.r.reason : 'stopped' });
      // A tester who allowed is bound until `end` reaches it.
      void this.endTesters(dropUnstarted());
      this.finish(a, { error });
      return fail(error);
    }

    // Before the first step: state an earlier run left on any machine would change what this run sees.
    /** Ends a start that got past every tester's card: testers released, nothing run. */
    const abandon = async (reason: string, error: string): Promise<void> => {
      this.deps.log('test run not started', { run, reason });
      for (const stop of a.unsubscribe) stop();
      await this.endTesters(a.testers);
      try {
        await this.deps.driver.endRun(run);
      } catch (err) {
        this.deps.log('test run leftovers end failed', { run, error: errorName(err) });
      }
      const notRestored = await this.restoreBackup(a);
      this.finish(a, { error: notRestored ?? error });
    };
    const endIfStopped = async (): Promise<ReturnType<typeof fail> | null> => {
      if (!a.abort.signal.aborted) return null;
      if (a.quit) {
        this.finish(a, { error: 'Stopped.' });
        return fail('Stopped.');
      }
      const error = a.stopNote?.text ?? 'Stopped.';
      await abandon('stopped', error);
      return fail(error);
    };
    let left: Awaited<ReturnType<Conductor<L, F>['leftoversBeforeStart']>>;
    try {
      left = await this.leftoversBeforeStart(a, input.clearLeftovers === true, input.ignoreLeftovers === true);
    } catch (err) {
      this.deps.log('test run leftovers check failed', { run, error: errorName(err) });
      const error = 'Couldn’t check for leftovers from earlier runs.';
      await abandon('leftovers-check', error);
      return fail(error);
    }
    if (left !== null) {
      await abandon('leftovers', left.error);
      return { ok: false, error: left.error, code: 'leftovers', leftovers: left.counts, ...(Object.keys(left.failed).length > 0 ? { failed: left.failed } : {}) };
    }
    // A stop, or a tester's machine leaving, during the check ends the start before anything is copied.
    const stopped = await endIfStopped();
    if (stopped) return stopped;
    // After every card and the leftovers check, so nothing is copied for a run that won't start.
    const scopes = keptScopes(pkg);
    if (scopes.length > 0) {
      const keeps = this.deps.keeps;
      const taken = keeps
        ? await this.withBackupState(a, 'taking', () => keeps.take(run, scopes))
        : { ok: false as const, error: 'This build can’t back up what the package keeps.' };
      if (taken.ok === false) {
        const error = `Couldn’t back up your data, so the run didn’t start. ${taken.error}`;
        await abandon('backup', error);
        return fail(error);
      }
    }
    // A stop, or a tester's machine leaving, during the backup ends the start; abandon puts it back.
    const stoppedAfter = await endIfStopped();
    if (stoppedAfter) return stoppedAfter;

    a.state = { ...a.state, status: 'running' };
    this.publish();
    a.conducting = this.conduct(a);
    return { ok: true, run };
  }

  /**
   * Asks every role what earlier runs left on its machine. With `clear`, a role that has leftovers is
   * told to remove them, and every role is asked again. Null when nothing is left; otherwise the
   * counts, the keys a clear couldn't remove, and the text the start fails with. A role whose
   * answer can't be read counts as none. With `ignore`, what is left is logged and the start goes on.
   */
  private async leftoversBeforeStart(
    a: Active,
    clear: boolean,
    ignore: boolean,
  ): Promise<{ counts: Record<string, L>; failed: Record<string, string[]>; error: string } | null> {
    const me = this.deps.me();
    const { leftovers } = this.deps.policy;
    const { leftoversQuery, clearLeftoversAction } = this.deps.policy.vocabulary;
    const executors: { role: string; who: string; executor: RoleExecutor }[] = [];
    const developerRole = Object.keys(a.entry.pkg.roles).find((role) => a.entry.pkg.roles[role].who === 'developer');
    // Roles on this machine share one driver, so it is asked once.
    if (developerRole !== undefined) executors.push({ role: developerRole, who: me.name, executor: this.localExecutor(a, me.name) });
    for (const t of a.testers) executors.push({ role: t.role, who: t.name, executor: this.testerExecutor(a, t) });
    // A long clear would otherwise trip the testers' silence timer.
    const heartbeats = a.testers.map((t) => t.caller.heartbeat());
    try {
      const read = async (): Promise<Record<string, L>> => {
        const counts: Record<string, L> = {};
        await Promise.all(
          executors.map(async ({ role, executor }) => {
            const r = await executor.query(leftoversQuery, {});
            if (r.ok === false) this.deps.log('test run leftovers unreadable', { run: a.run, role });
            counts[role] = leftovers.read(r.ok === true ? r.data : {});
          }),
        );
        return counts;
      };
      let counts = await read();
      const failed: Record<string, string[]> = {};
      if (clear && Object.values(counts).some((c) => leftovers.total(c) > 0)) {
        const timeoutMs = this.deps.policy.vocabulary.timeoutFloor?.(clearLeftoversAction, {}) ?? ACTION_TIMEOUT_MS;
        await Promise.all(
          executors
            .filter(({ role }) => leftovers.total(counts[role]) > 0)
            .map(async ({ role, executor }) => {
              const r = await executor.act(clearLeftoversAction, {}, timeoutMs);
              const cleared = readCleared(r.ok === true ? r.data : {});
              // A clear that failed as a whole (timeout, no reply) names no keys; `clear` stands for it.
              if (r.ok === false) failed[role] = ['clear'];
              else if (cleared.failed.length > 0) failed[role] = cleared.failed;
              this.deps.log('test run leftovers cleared', { run: a.run, role, removed: cleared.removed, failed: cleared.failed.length, ok: r.ok });
            }),
        );
        counts = await read();
      }
      const stuck = executors.filter(({ role }) => leftovers.total(counts[role]) > 0);
      if (stuck.length === 0) return null;
      if (ignore) {
        const perRole = Object.fromEntries(stuck.map(({ role }) => [role, leftovers.counts(counts[role])]));
        this.deps.log('test run leftovers ignored', { run: a.run, counts: perRole });
        return null;
      }
      return { counts, failed, error: leftovers.message(stuck.map(({ role, who }) => ({ who, left: counts[role] }))) };
    } finally {
      for (const stop of heartbeats) stop();
    }
  }

  /** Sends to a tester in the run's channel. */
  private send(a: Active, t: Tester, payload: ToTester): boolean {
    return this.deps.transport.send({ channel: a.channel ?? '', peer: t.identity }, payload);
  }

  private tester(channel: string, run: string, role: string, identity: string, minAppVersion: string | undefined): Tester {
    const { transport } = this.deps;
    const name = this.deps.nameOf({ channel, peer: identity });
    let sentOnce = false;
    let release = (): void => undefined;
    const gone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t: Tester = {
      role,
      identity,
      name,
      caller: new PeerCaller({
        to: { channel, peer: identity },
        run,
        name,
        transport: {
          maxPayloadBytes: transport.maxPayloadBytes,
          send: (to, payload) => {
            const ok = transport.send(to, payload);
            if (!sentOnce) t.unreachable = !ok;
            sentOnce = true;
            return ok;
          },
          // The conductor reads messages itself and hands each caller its own.
          subscribe: (): (() => void) => () => undefined,
          isOnline: (to) => transport.isOnline(to),
        },
        stoppedError: (who, by) => this.text.halt(who, by),
        clock: this.deps.clock,
        newId: () => this.deps.newRunId(),
        partCards: this.deps.policy.partCards(minAppVersion),
      }),
      unreachable: false,
      halted: null,
      offlineSamples: 0,
      offlineUntil: 0,
      gone,
      release,
    };
    this.callers.add(t.caller);
    return t;
  }

  private async conduct(a: Active): Promise<void> {
    const { clock } = this.deps;
    const { pkg, hash } = a.entry;
    const heartbeats = a.testers.map((t) => t.caller.heartbeat());
    const presence = clock.setInterval(() => {
      for (const t of a.testers) {
        if (t.halted !== null) continue;
        if (clock.now() < t.offlineUntil) {
          t.offlineSamples = 0;
          continue;
        }
        t.offlineSamples = this.deps.transport.isOnline({ channel: a.channel ?? '', peer: t.identity }) ? 0 : t.offlineSamples + 1;
        if (t.offlineSamples >= OFFLINE_SAMPLES) this.halt(a, t, 'offline');
      }
    }, HEARTBEAT_MS);

    const me = this.deps.me();
    const roles: Record<string, { identity: string; name: string; executor: RoleExecutor }> = {};
    for (const [role, r] of Object.entries(pkg.roles)) {
      if (r.who === 'developer') roles[role] = { identity: me.identity, name: me.name, executor: this.localExecutor(a, me.name) };
    }
    for (const t of a.testers) roles[t.role] = { identity: t.identity, name: t.name, executor: this.testerExecutor(a, t) };
    a.players = Object.fromEntries(Object.entries(roles).map(([role, r]) => [role, { identity: r.identity, name: r.name }]));
    a.state = { ...a.state, testers: Object.fromEntries(a.testers.map((t) => [t.role, t.name])) };

    let report: RunReport | null = null;
    let error: string | undefined;
    let stopped = false;
    try {
      report = await runPackage({
        pkg,
        hash,
        run: a.run,
        format: this.deps.policy.reportFormat,
        roles,
        clock: this.runnerClock(),
        actionTimeoutMs: ACTION_TIMEOUT_MS,
        timeoutFloor: this.deps.policy.vocabulary.timeoutFloor,
        statusAction: this.deps.policy.vocabulary.statusAction,
        logsAction: this.deps.policy.vocabulary.logsAction,
        pollMs: EXPECT_POLL_MS,
        onStepStart: (step, start) => this.onStepStart(a, step.id, start),
        onStep: (step) => this.onStep(a, step),
        onLateAct: (step, ok, afterMs) => this.deps.log('test run late act', { run: a.run, step, ok, afterMs }),
        endTesters: async () => {
          await this.endTestersOnce(a);
        },
        signal: a.abort.signal,
        stopSignal: a.userStop.signal,
      });
      stopped = a.abort.signal.aborted;
    } catch (err) {
      error = 'The run couldn’t continue.';
      this.deps.log('test run failed to run', { run: a.run, error: errorName(err) });
    } finally {
      for (const stop of heartbeats) stop();
      for (const stop of a.unsubscribe) stop();
      clock.clearInterval(presence);
    }
    // stopForQuit has ended the run and saved the report.
    if (a.quit) return;
    a.ending = true;

    // The runner ends testers in its cleanup pass; this covers a runner that threw first.
    const cleanup = { ...(await this.endTestersOnce(a)) };
    const local = await this.endLocally(a);
    const developerRole = Object.keys(a.entry.pkg.roles).find((role) => a.entry.pkg.roles[role].who === 'developer');
    if (local && developerRole !== undefined) {
      cleanup[developerRole] = {
        removed: local.removed,
        failed: local.failed,
        ...(local.left.length > 0 ? { left: local.left } : {}),
      };
    }
    if (report && Object.keys(cleanup).length > 0) report.cleanup = cleanup;
    a.sealed = true;
    if (report) this.applyCorrections(a, report, stopped);
    if (report && stopped) {
      // An abort can turn an open approval into a decline; the run was still stopped.
      report.status = 'stopped';
    }
    const saved = report ? await this.saveReport(a, report) : {};
    this.deps.log('test run finished', {
      run: a.run,
      status: report?.status ?? 'error',
      steps: report?.steps.length ?? 0,
      ms: report ? report.stop - report.start : 0,
    });
    this.finish(a, { ...saved, ...this.untaggedStop(a, error ?? saved.error ?? local?.error), ...(report ? { outcome: report.status } : {}) });
  }

  /** A tester's stop that landed on no step goes on the state, unless another error does. */
  private untaggedStop(a: Active, error: string | undefined): Saved {
    if (error !== undefined) return { error };
    return a.stopNote && !a.tagged ? { error: a.stopNote.text } : {};
  }

  private async quitRun(a: Active): Promise<void> {
    a.quit = true;
    this.deps.log('test run stopped for quit', { run: a.run });
    this.abort(a, 'user');
    for (const t of a.testers) this.send(a, t, { t: 'stop', run: a.run });
    this.closeAll(a);
    if (a.state.status === 'starting') return;
    // The steps come from the state, which already carries any corrections.
    a.sealed = true;
    await this.endLocally(a);
    const { pkg, hash } = a.entry;
    const report: RunReport = {
      format: this.deps.policy.reportFormat,
      package: { id: pkg.id, title: pkg.title, hash },
      run: a.run,
      start: a.startedAt,
      stop: this.deps.clock.now(),
      status: 'stopped',
      roles: a.players,
      steps: this.withUnreached(a),
      appStatus: {},
      logs: {},
    };
    const saved = await this.saveReport(a, report);
    this.finish(a, { ...saved, ...this.untaggedStop(a, saved.error), outcome: 'stopped' });
  }

  /** The steps so far, then each step the run never reached as skipped, as the runner lists them. */
  private withUnreached(a: Active): StepReport[] {
    const reached = new Set(a.state.steps.map((s) => s.id));
    const now = this.deps.clock.now();
    const unreached = a.entry.pkg.steps.filter((step) => !reached.has(step.id)).map((step) => unreachedStep(step, now));
    return [...a.state.steps, ...unreached];
  }

  /**
   * Puts back the run's backup, after every part's cleanup so what the run touched is back in
   * the state the run found it and the data goes back under it. Never on a quit: a restore can
   * take minutes, so the backup stays recorded for the next start. Null when there was nothing
   * to put back or it went back; otherwise why it didn't.
   */
  private async restoreBackup(a: Active): Promise<string | null> {
    const keeps = this.deps.keeps;
    if (!keeps?.pending(a.run)) return null;
    if (a.quit || a.quitting) {
      this.deps.log('test run backup kept for next start', { run: a.run });
      return null;
    }
    const restored = await this.withBackupState(a, 'restoring', () => keeps.restore(a.run));
    const failed = restored.failed[0];
    if (!failed) return null;
    return restored.restored ? `Your data is back, but ${failed.error}` : `Your data couldn’t be put back from the backup. ${failed.error}`;
  }

  /** Shows `doing` on the run's state while `work` runs. */
  private async withBackupState<T>(a: Active, doing: 'taking' | 'restoring', work: () => Promise<T>): Promise<T> {
    a.state = { ...a.state, backup: { doing, since: this.deps.clock.now() } };
    this.publish();
    try {
      return await work();
    } finally {
      const { backup: _done, ...rest } = a.state;
      a.state = rest;
      this.publish();
    }
  }

  /** Ends the run's work on this machine. Null when the driver threw and the backup went back. */
  private async endLocally(a: Active): Promise<LocalCleanup | null> {
    let ended: { removed: string[]; failed: F[] };
    try {
      ended = await this.deps.driver.endRun(a.run);
    } catch (err) {
      this.deps.log('test run cleanup failed', { run: a.run, error: errorName(err) });
      const backupLeft = await this.restoreBackup(a);
      return backupLeft === null ? null : { removed: 0, failed: 1, left: [], error: backupLeft };
    }
    const backupLeft = await this.restoreBackup(a);
    if (ended.failed.length > 0) this.deps.log('test run cleanup failed', { run: a.run, failed: ended.failed.length });
    const { left, error } = this.deps.policy.cleanupLeft(ended.failed);
    const text = backupLeft ?? error;
    return {
      removed: ended.removed.length,
      failed: ended.failed.length + (backupLeft === null ? 0 : 1),
      left,
      ...(text === undefined ? {} : { error: text }),
    };
  }

  /** Ends the testers the first time it is called for a run; later calls return what the first recorded. */
  private endTestersOnce(a: Active): Promise<Record<string, Cleanup>> {
    a.testersEnded ??= this.endTesters(a.testers).then((cleanup) => {
      // From here no tester is part of the run, so the host's cleanup may remove one that is still
      // in what the run made (one that halted, or whose leave failed or never ran).
      try {
        this.deps.driver.testersEnded?.(a.run);
      } catch (err) {
        this.deps.log('test run testers ended not recorded', { run: a.run, error: errorName(err) });
      }
      return cleanup;
    });
    return a.testersEnded;
  }

  /** Writes and records the report. */
  private async saveReport(a: Active, report: RunReport): Promise<Saved> {
    const confirmedAt = this.deps.confirmations.at(a.run);
    if (confirmedAt !== null) report.destructive = { confirmed: true, at: confirmedAt };
    const backup = this.deps.keeps?.report(a.run);
    if (backup) report.backup = backup;
    try {
      const reportPath = await this.deps.writeReport(report);
      this.deps.recordReport({
        run: a.run,
        packageId: a.entry.pkg.id,
        title: a.entry.pkg.title,
        status: report.status,
        path: reportPath,
        at: this.deps.clock.now(),
        hash: a.entry.hash,
      });
      return { reportPath };
    } catch (err) {
      this.deps.log('test run report not saved', { run: a.run, error: errorName(err) });
      return { error: 'The report couldn’t be saved.' };
    }
  }

  /** Stops listening to the testers and closes their callers, unanswered. */
  private closeAll(a: Active): void {
    for (const stop of a.unsubscribe) stop();
    for (const t of a.testers) {
      t.caller.close();
      this.callers.delete(t.caller);
    }
  }

  private onStepStart(a: Active, id: string, since: number): void {
    if (this.active !== a) return;
    a.state = { ...a.state, active: { id, since } };
    this.publish();
  }

  private onStep(a: Active, step: StepReport): void {
    // After a quit has saved the report, the runner's late steps change nothing.
    if (this.active !== a) return;
    const note = a.stopNote;
    // The first step reported after a tester's stop was the one running, unless nothing was.
    // A step that passed anyway keeps its result; the stop then goes on the state.
    const first = note !== null && a.state.steps.length === note.stepsBefore;
    if (first && step.status !== 'passed' && step.error !== NOT_RUN && (note.busy || step.error === STOPPED)) {
      step.error = note.text;
      a.tagged = true;
    }
    a.state = { ...a.state, steps: [...a.state.steps, { ...step }], active: null };
    this.deps.log('test run step', { run: a.run, step: step.id, status: step.status, ms: step.duration });
    this.publish();
  }

  private halt(a: Active, t: Tester, by: string): void {
    if (t.halted !== null) return;
    t.halted = by;
    t.release();
    this.deps.log('test run stopped by tester', { run: a.run, by });
    if (!a.stopNote && !a.abort.signal.aborted) {
      // With this machine's own transport down, every tester reads offline: say which side left.
      const text = by === 'offline' && !this.deps.transportRunning() ? this.text.connectionLost : this.text.halt(t.name, by);
      a.stopNote = { text, stepsBefore: a.state.steps.length, busy: a.inFlight > 0 };
    }
    this.abort(a, 'tester');
  }

  /** Ends the run's steps. A tester's halt leaves `userStop` alone, so this machine's checks go on. */
  private abort(a: Active, by: 'user' | 'tester'): void {
    if (by === 'user') a.userStop.abort();
    if (a.abort.signal.aborted) return;
    a.abort.abort();
    // An open card on this machine would otherwise hold the run for up to five minutes.
    if (a.localAsks > 0) this.deps.cards.cancelOwned('conductor');
  }

  /** Counts a call as in flight for as long as it runs. */
  private async track<T>(a: Active, work: () => Promise<T>): Promise<T> {
    a.inFlight += 1;
    try {
      return await work();
    } finally {
      a.inFlight -= 1;
    }
  }

  private localExecutor(a: Active, developer: string): RoleExecutor {
    const { driver, cards } = this.deps;
    const { offlineAction } = this.deps.policy.vocabulary;
    return {
      // The offline action would take this machine off the transport, and every tester with it.
      act: (name, args) =>
        name === offlineAction
          ? Promise.resolve({ ok: false, error: this.text.testerOnly(name) })
          : this.track(a, () => driver.call(a.run, name, args)),
      query: (name, args) => this.track(a, () => driver.query(a.run, name, args)),
      observe: (since) =>
        this.track(a, async () => {
          const { events, next } = driver.observe(a.run, since);
          return { events: events.map(({ seq, kind, data }) => ({ seq, kind, data })), next };
        }),
      ask: (card: CardAsk) =>
        this.track(a, async () => {
          // The developer chose the package and pressed Start, which allows their own steps.
          if (card.kind === 'approval' && !a.askOwnSteps) {
            this.deps.log('test run card', { run: a.run, step: card.step, kind: card.kind, event: 'pre-allowed' });
            return { answer: 'allowed', atStart: true as const };
          }
          a.localAsks += 1;
          let note: string | undefined;
          try {
            // The queue gives null for a card nobody answered; a card this machine's stop closed isn't that.
            const answer = await cards.ask(
              cardInput(card, developer, this.deps.policy.describeAction),
              card.kind === 'ready' ? READY_ANSWER_MS : CARD_ANSWER_MS,
              'conductor',
              { settled: (_how, given) => (note = given) },
            );
            if (answer === null && a.abort.signal.aborted) throw new Error(STOPPED);
            return answer !== null && note !== undefined ? { answer, note } : answer;
          } finally {
            a.localAsks -= 1;
          }
        }),
    };
  }

  /**
   * The tester's executor, ending a call early when the tester's machine leaves the run, and ending
   * a call already in flight when this machine stops it. Calls made after a stop (always steps,
   * the closing status) still go to the tester.
   */
  private testerExecutor(a: Active, t: Tester): RoleExecutor {
    const inner = t.caller.executor();
    const goneText = (): string => this.text.halt(t.name, t.halted ?? '');
    const guard = <T>(work: () => Promise<T>, whenGone: () => T, whenStopped: () => T): Promise<T> =>
      this.track(a, () => {
        if (t.halted !== null) return Promise.resolve(whenGone());
        const racers = [work(), t.gone.then(whenGone)];
        if (!a.abort.signal.aborted) racers.push(a.aborted.then(whenStopped));
        return Promise.race(racers);
      });
    const failed = (error: () => string) => (): ExecResult => ({ ok: false, error: error() });
    const stopped = (): string => STOPPED;
    type Observed = Awaited<ReturnType<RoleExecutor['observe']>>;
    const noEvents = (since: number) => (): Observed => ({ events: [], next: since });
    // An ask the tester never got to answer throws, so the runner fails the step instead of declining it.
    const unasked = (error: () => string) => (): string | null => {
      throw new Error(error());
    };
    const { offlineAction, developerOnlyActions, developerOnlyQueries } = this.deps.policy.vocabulary;
    // A passing offline action opens a window in which the tester's absence isn't a stop.
    const act = async (name: string, args: Record<string, unknown>, timeoutMs: number): Promise<ExecResult> => {
      // Developer-only actions change the developer's own machine: never a tester's.
      if (developerOnlyActions.includes(name)) return { ok: false, error: this.text.developerOnly(name), code: 'developer-only' };
      const result = await inner.act(name, args, timeoutMs);
      if (offlineAction !== undefined && name === offlineAction && result.ok === true) {
        // `back` comes from the tester's machine, so it can't hold off presence for longer than the driver allows.
        const back = result.data.back;
        if (typeof back === 'number' && Number.isFinite(back) && back >= 0) {
          const ms = Math.min(back, this.deps.policy.maxOfflineBackMs) + OFFLINE_GRACE_MS;
          t.offlineUntil = this.deps.clock.now() + ms;
          this.deps.log('test run tester offline window', { run: a.run, role: t.role, ms });
        }
      }
      return result;
    };
    return {
      act: (name, args, timeoutMs) => guard(() => act(name, args, timeoutMs), failed(goneText), failed(stopped)),
      query: (name, args) =>
        developerOnlyQueries.includes(name)
          ? Promise.resolve({ ok: false, error: this.text.developerOnly(name), code: 'developer-only' })
          : guard(() => inner.query(name, args), failed(goneText), failed(stopped)),
      observe: (since) => guard(() => inner.observe(since), noEvents(since), noEvents(since)),
      ask: (card) =>
        this.waitOn(
          a,
          { who: t.name, kind: card.kind, ...(card.kind === 'approval' ? { action: card.action } : {}), since: this.deps.clock.now() },
          () => guard(() => inner.ask(card), unasked(goneText), unasked(stopped)),
        ),
    };
  }

  /** Marks the run as waiting on a tester's card while `work` runs; the oldest open card is shown. */
  private async waitOn<T>(a: Active, wait: Waiting, work: () => Promise<T>): Promise<T> {
    a.waits.add(wait);
    this.showWaiting(a);
    try {
      return await work();
    } finally {
      a.waits.delete(wait);
      this.showWaiting(a);
    }
  }

  private showWaiting(a: Active): void {
    let oldest: Waiting | null = null;
    for (const w of a.waits) if (oldest === null || w.since < oldest.since) oldest = w;
    if (a.state.waiting === oldest) return;
    a.state = { ...a.state, waiting: oldest };
    if (this.active === a) this.publish();
  }

  /** Runner time on the injected clock. `sleep` resolves early, without rejecting, on abort. */
  private runnerClock(): Clock {
    const { clock } = this.deps;
    return {
      now: () => clock.now(),
      sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const done = (): void => {
            clock.clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = clock.setTimeout(done, ms);
          signal.addEventListener('abort', done, { once: true });
        }),
    };
  }

  /** Sends `end` to every tester, waits for each answer or timeout, and returns each one's cleanup counts by role. */
  private async endTesters(testers: Tester[]): Promise<Record<string, Cleanup>> {
    const cleanup: Record<string, Cleanup> = {};
    await Promise.all(
      testers.map(async (t) => {
        try {
          const r = await t.caller.request('end', {}, QUERY_TIMEOUT_MS);
          const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
          const data = r.ok === true ? r.data : {};
          const ended = r.ok === true ? r.data.ended : r.error;
          cleanup[t.role] = {
            removed: count(data.removed),
            failed: count(data.failed),
            ...(typeof ended === 'string' ? { ended } : {}),
          };
          const { removed, failed } = cleanup[t.role];
          this.deps.log('test run tester cleanup', { run: t.caller.run, role: t.role, removed, failed });
        } catch (err) {
          cleanup[t.role] = { removed: 0, failed: 0, ended: this.text.testerNoAnswer };
          this.deps.log('test run tester cleanup failed', { run: t.caller.run, role: t.role, error: errorName(err) });
        } finally {
          t.caller.close();
          this.callers.delete(t.caller);
        }
      }),
    );
    return cleanup;
  }

  private finish(a: Active, extra: { reportPath?: string; error?: string; outcome?: RunReport['status'] }): void {
    if (this.active !== a) return;
    this.deps.confirmations.drop(a.run);
    this.deps.keeps?.forget(a.run);
    this.last = { ...a.state, status: 'done', active: null, waiting: null, ...extra };
    this.active = null;
    this.publish();
  }

  private publish(): void {
    for (const fn of [...this.listeners]) fn();
  }
}
