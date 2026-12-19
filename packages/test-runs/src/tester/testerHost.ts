import { findPackage, offeredAnswers, type BundledPackage, type HumanStep } from '../core';
import { errorName, type DriverResult, type HostDriver } from '../driver';
import { hostText, type HostPolicy, type HostText, type TesterPolicy } from '../host';
import {
  CARD_ANSWER_MS,
  OFFLINE_GRACE_MS,
  READY_ANSWER_MS,
  readToTester,
  SILENCE_MS,
  splitReply,
  START_ANSWER_MS,
  type PeerRef,
  type ToConductor,
  type ToTester,
  type Transport,
} from '../protocol';
import type { TesterRunInfo, TesterRunSummary } from '../view';
import { cardInput, describeApprovals } from './cardInput';
import type { CardHost } from './cardQueue';
import { countAsks, countReady, TesterGate } from './testerGate';

/** Replies kept for replay when a call id arrives again. */
const REPLY_CACHE = 50;
/** Starts whose card was answered, kept so a repeated start gets the same reply and no second card. */
const ANSWERED_STARTS = 20;
const NOT_IN_PACKAGE = 'Not in this package.';
type EndResult = Awaited<ReturnType<HostDriver['endRun']>>;

type Timer = ReturnType<typeof setTimeout>;
type CallMsg = Extract<ToTester, { t: 'call' }>;
type StartMsg = Extract<ToTester, { t: 'start' }>;
type StartReason = Extract<ToConductor, { t: 'started'; ok: false }>['reason'];
type StoppedBy = Extract<ToConductor, { t: 'stopped' }>['by'];
type EndedBy = StoppedBy | 'developer';

const startKey = (r: { run: string; developer: string; channel: string }): string =>
  JSON.stringify([r.run, r.developer, r.channel]);

export interface TesterHostDeps {
  driver: HostDriver;
  cards: CardHost & { onOpenChange(fn: (open: boolean) => void): () => void };
  transport: Transport;
  policy: Pick<HostPolicy, 'vocabulary' | 'packageRefusal' | 'describeAction' | 'describeStart' | 'text'>;
  testerPolicy: TesterPolicy;
  packages: BundledPackage[];
  clock: { now(): number; setTimeout(fn: () => void, ms: number): Timer; clearTimeout(handle: Timer): void };
  log(message: string, data: Record<string, unknown>): void;
  nameOf(from: PeerRef): string;
  /** The channel's name for the start card and the current run. */
  channelName(channel: string): string;
  /** The app window's focus, and a request for the tester's attention (a Dock bounce or a flashing frame). */
  attention?: { focused(): boolean; request(): void };
  /** What `current()` returns has changed: a question was answered or an answer changed. */
  changed?(): void;
}

type CorrectResult = { ok: true } | { ok: false; error: string };

/** What an allowed run is bound to. Every call and stop must match run, developer and channel. */
interface Bound {
  run: string;
  developer: string;
  developerName: string;
  channel: string;
  channelName: string;
  entry: BundledPackage;
  role: string;
  gate: TesterGate;
  /** An ask card is open; a run has at most one. */
  asking: boolean;
  start: number;
  sent: TesterRunSummary['sent'];
  /** Serialised reply parts by call id; null while the call is in progress. */
  replies: Map<string, string[] | null>;
  /** The end of an offline window and its grace: the silence countdown starts no earlier. */
  offlineUntil: number;
  /** Approvals are answered without a card: the tester allowed the listed steps at start. */
  allowSteps: boolean;
  /** This machine's answer to each question step it answered, in the order asked. */
  answers: Map<string, { answer: string; corrected: boolean }>;
}

/**
 * Answers test-run messages on the tester’s machine. A run starts only from an allowed channel with
 * the tester’s Allow, and is then bound to one developer peer, one channel and one package; any
 * other message is dropped without a reply.
 */
export class TesterHost {
  private bound: Bound | null = null;
  /** The start waiting on its card, if any. */
  private pending: { run: string; developer: string; channel: string; cancelled: boolean } | null = null;
  /**
   * Answered starts by run, developer and channel, oldest first: the reply sent, or null for a start
   * the developer stopped while its card was open (a repeat of it gets nothing).
   */
  private readonly answered = new Map<string, Extract<ToConductor, { t: 'started' }> | null>();
  private cardOpen = false;
  private silence: Timer | null = null;
  private readonly text: HostText;
  private readonly knownNames: readonly string[];

  constructor(private readonly deps: TesterHostDeps) {
    this.text = hostText(deps.policy);
    this.knownNames = [...deps.policy.vocabulary.actions, ...deps.policy.vocabulary.stateQueries];
    deps.cards.onOpenChange((open) => {
      this.cardOpen = open;
      if (open) this.clearSilence();
      else if (this.bound) this.armSilence();
    });
    deps.testerPolicy.onChange((channel, on) => {
      if (!on && this.bound?.channel === channel) void this.finish('setting');
    });
  }

  /** A message from the transport; `from.peer` is the sender the transport vouches for. */
  receive(from: PeerRef, payload: unknown): void {
    const msg = readToTester(payload);
    if (!msg) return;
    if (msg.t === 'start') {
      void this.start(from, msg);
      return;
    }
    const b = this.bound;
    if (msg.t === 'stop' && this.stopPending(from, msg.run)) return;
    if (!b || b.run !== msg.run || b.developer !== from.peer || b.channel !== from.channel) {
      this.deps.log('test run call refused', { op: msg.t === 'call' ? msg.op : msg.t, reason: 'not bound' });
      return;
    }
    if (msg.t === 'stop') void this.finish('developer');
    else void this.handleCall(b, msg);
  }

  /** Cancels the start card a matching `stop` names. No reply: the developer has stopped waiting. */
  private stopPending(from: PeerRef, run: string): boolean {
    const p = this.pending;
    if (!p || this.bound || p.run !== run || p.developer !== from.peer || p.channel !== from.channel) {
      return false;
    }
    p.cancelled = true;
    this.remember(startKey(p), null);
    this.deps.cards.cancelOwned('tester');
    return true;
  }

  private remember(key: string, reply: Extract<ToConductor, { t: 'started' }> | null): void {
    this.answered.delete(key);
    this.answered.set(key, reply);
    while (this.answered.size > ANSWERED_STARTS) this.answered.delete(this.answered.keys().next().value!);
  }

  stopRun(by: 'tester' | 'setting' | 'quit'): Promise<void> {
    if (!this.bound && this.pending) {
      // The start card resolves null; start() sees the flag and sends nothing.
      this.pending.cancelled = true;
      this.deps.cards.cancelOwned('tester');
    }
    return this.finish(by);
  }

  current(): TesterRunInfo | null {
    const b = this.bound;
    if (!b) return null;
    const answers: TesterRunInfo['answers'] = [];
    for (const [step, given] of b.answers) {
      const human = this.questionOf(b, step);
      // Recorded only for the package's own question steps, so the text is this build's, not the peer's.
      if (human) answers.push({ step, ask: human.ask, answer: given.answer, offered: offeredAnswers(human), corrected: given.corrected });
    }
    return {
      run: b.run,
      title: b.entry.pkg.title,
      developer: b.developerName,
      channel: b.channel,
      channelName: b.channelName,
      allowSteps: b.allowSteps,
      answers,
    };
  }

  /** The bound role's question step `step`, from this machine's copy of the package. */
  private questionOf(b: Bound, step: string): HumanStep['human'] | null {
    const found = b.entry.pkg.steps.find((s) => s.id === step);
    return found && 'human' in found && found.role === b.role ? found.human : null;
  }

  /** Ask me for each step: later approvals in the bound run show cards again. False when there's no run. */
  askEachStep(): boolean {
    const b = this.bound;
    if (!b) return false;
    if (b.allowSteps) this.deps.log('test run steps ask again', { run: b.run });
    b.allowSteps = false;
    return true;
  }

  /** False when the transport couldn't take the message. */
  private send(to: PeerRef, payload: ToConductor): boolean {
    return this.deps.transport.send(to, payload);
  }

  private async start(from: PeerRef, msg: StartMsg): Promise<void> {
    const { channel, peer: developer } = from;
    const refuse = (reason: StartReason): void => {
      this.deps.log('test run refused', { run: msg.run, reason });
      this.send(from, { t: 'started', run: msg.run, ok: false, reason });
    };
    const same = (r: { run: string; developer: string; channel: string } | null): boolean =>
      r !== null && r.run === msg.run && r.developer === developer && r.channel === channel;
    // A start delivered twice: ignored while its card is open, answered again once bound or answered.
    if (same(this.pending)) return;
    if (same(this.bound)) {
      this.send(from, { t: 'started', run: msg.run, ok: true });
      return;
    }
    const key = startKey({ run: msg.run, developer, channel });
    const earlier = this.answered.get(key);
    if (earlier !== undefined) {
      if (earlier !== null) this.send(from, earlier);
      return;
    }
    if (!this.deps.testerPolicy.allows(from)) return refuse('off');
    if (this.bound || this.pending) return refuse('busy');
    const entry = findPackage(this.deps.packages, msg.pkg.id, msg.pkg.hash);
    const roles = entry?.pkg.roles;
    if (!entry || !roles || !Object.hasOwn(roles, msg.role) || roles[msg.role].who !== 'tester') {
      return refuse('package');
    }
    if (this.deps.policy.packageRefusal(entry.pkg) !== null) return refuse('version');

    const developerName = this.deps.nameOf(from);
    const channelName = this.deps.channelName(channel);
    const pending = { run: msg.run, developer, channel, cancelled: false };
    this.pending = pending;
    let answer: string | null;
    try {
      // The asks count comes from the package, not the message.
      const asks = countAsks(entry.pkg, msg.role);
      const steps = describeApprovals(entry.pkg, [msg.role], this.deps.policy.describeAction);
      answer = await this.deps.cards.ask(
        {
          kind: 'start',
          developer: developerName,
          title: entry.pkg.title,
          channelName,
          asks,
          minutes: msg.minutes,
          supervised: countReady(entry.pkg, msg.role),
          lines: this.deps.policy.describeStart(entry.pkg, [msg.role]),
          ...(entry.pkg.roles[msg.role].destroys === undefined ? {} : { destroys: entry.pkg.roles[msg.role].destroys }),
          ...(steps.length > 0 ? { steps } : {}),
        },
        START_ANSWER_MS,
        'tester',
      );
    } finally {
      this.pending = null;
    }
    if (pending.cancelled) {
      this.deps.log('test run refused', { run: msg.run, reason: 'stopped' });
      return;
    }
    const answerWith = (reason: StartReason): void => {
      this.remember(key, { t: 'started', run: msg.run, ok: false, reason });
      refuse(reason);
    };
    if (answer !== 'allowed' && answer !== 'allowed-steps') return answerWith('declined');
    // The setting may have been turned off while the card was open.
    if (!this.deps.testerPolicy.allows(from)) return answerWith('off');

    this.bound = {
      run: msg.run,
      developer,
      developerName,
      channel,
      channelName,
      entry,
      role: msg.role,
      gate: new TesterGate(entry.pkg, msg.role, {
        always: [this.deps.policy.vocabulary.statusAction, this.deps.policy.vocabulary.clearLeftoversAction],
        logsAction: this.deps.policy.vocabulary.logsAction,
      }),
      asking: false,
      start: this.deps.clock.now(),
      sent: [],
      replies: new Map(),
      offlineUntil: 0,
      allowSteps: answer === 'allowed-steps',
      answers: new Map(),
    };
    this.remember(key, { t: 'started', run: msg.run, ok: true });
    this.armSilence();
    this.deps.log('test run allowed', { run: msg.run, packageId: entry.pkg.id, role: msg.role, allowSteps: answer === 'allowed-steps' });
    this.send(from, { t: 'started', run: msg.run, ok: true });
  }

  private async handleCall(b: Bound, msg: CallMsg): Promise<void> {
    const cached = b.replies.get(msg.id);
    if (cached === null) return;
    if (cached !== undefined) {
      this.sendParts(b, msg.id, cached);
      return;
    }
    b.replies.set(msg.id, null);

    if (msg.op === 'end') {
      await this.finish('developer', (ended) =>
        this.reply(b, msg.id, ended ? { ok: true, data: ended } : { ok: false, error: this.text.testerCleanupFailed }),
      );
      return;
    }
    let result: DriverResult;
    try {
      result = await this.perform(b, msg);
    } catch (err) {
      this.deps.log('test run call failed', { op: msg.op, error: errorName(err) });
      result = { ok: false, error: this.text.testerCouldntRun };
    }
    if (this.bound !== b) return;
    if (msg.op === 'call' && result.ok) {
      b.sent.push({ step: '', action: msg.name ?? '', at: this.deps.clock.now(), data: result.data });
      const back = result.data.back;
      if (msg.name === this.deps.policy.vocabulary.offlineAction && typeof back === 'number' && Number.isFinite(back) && back >= 0) {
        // This machine goes quiet until `back`; the developer's calls can't arrive before then.
        b.offlineUntil = this.deps.clock.now() + back + OFFLINE_GRACE_MS;
        this.touch();
      }
    }
    this.reply(b, msg.id, result);
  }

  /** Runs an accepted call. Only accepted calls keep the run alive; refusals don't. */
  private async perform(b: Bound, msg: CallMsg): Promise<DriverResult> {
    const args = msg.args ?? {};
    const { vocabulary } = this.deps.policy;
    const refuse = (reason: string, error: string, name = msg.name): DriverResult => {
      // Peer text never reaches the log: a name is logged only when it's one the driver knows.
      const known = name !== undefined && this.knownNames.includes(name) ? name : 'unknown';
      this.deps.log('test run call refused', { op: msg.op, name: known, reason });
      return { ok: false, error };
    };
    switch (msg.op) {
      case 'ping':
        this.touch();
        return { ok: true, data: {} };
      case 'call': {
        const name = msg.name;
        if (name === undefined || !b.gate.actions.has(name)) return refuse('not in package', NOT_IN_PACKAGE);
        // Whatever the package says, a peer never runs a developer-only action on this machine.
        if (vocabulary.developerOnlyActions.includes(name)) return refuse('developer only', this.text.developerOnly(name));
        if (name === vocabulary.logsAction) {
          const why = b.gate.probeRefusal(args);
          if (why !== null) return refuse('probe', why);
        }
        if (!b.gate.takeGrant(name)) return refuse('not approved', this.text.notApproved);
        this.touch();
        return this.deps.driver.call(b.run, name, args);
      }
      case 'query': {
        const name = msg.name;
        // The leftovers query is the conductor's start check: every tester answers it.
        if (name === undefined || (!vocabulary.stateQueries.includes(name) && name !== vocabulary.leftoversQuery)) {
          return refuse('unknown query', NOT_IN_PACKAGE);
        }
        if (vocabulary.developerOnlyQueries.includes(name)) return refuse('developer only', this.text.developerOnly(name));
        this.touch();
        return this.deps.driver.query(b.run, name, args);
      }
      case 'observe':
        this.touch();
        return { ok: true, data: { ...this.deps.driver.observe(b.run, msg.since ?? 0) } };
      case 'ask': {
        const card = msg.card;
        if (!card) return refuse('no card', 'The ask has no card.');
        if (b.asking) return refuse('card open', 'A card is already open.');
        if (card.kind === 'approval' && !b.gate.approvable.has(card.action)) {
          return refuse('not in package', NOT_IN_PACKAGE, card.action);
        }
        if (card.kind === 'question' && card.answers.length === 0) {
          return refuse('no answers', 'A question needs at least one answer.');
        }
        this.touch();
        b.asking = true;
        try {
          return await this.ask(b, card);
        } finally {
          b.asking = false;
        }
      }
      case 'end':
        // handleCall ends the run itself and never passes `end` here.
        return refuse('unknown op', 'Unknown op.');
    }
  }

  private async ask(b: Bound, card: NonNullable<CallMsg['card']>): Promise<DriverResult> {
    // The step id comes from the developer's machine, so it is logged only when the package has it.
    const step = b.entry.pkg.steps.some((s) => s.id === card.step) ? card.step : 'unknown';
    const logCard = (event: 'queued' | 'shown' | 'answered' | 'timed-out' | 'pre-allowed'): void =>
      this.deps.log('test run card', { run: b.run, step, kind: card.kind, event });
    if (card.kind === 'approval' && b.allowSteps) {
      // Allowed on the start card: recorded as a click would be, so it still grants one call.
      logCard('pre-allowed');
      b.gate.approved(card.action, 'allowed');
      return { ok: true, data: { answer: 'allowed', atStart: true } };
    }
    let note: string | undefined;
    logCard('queued');
    const attention = this.deps.attention;
    if (attention && !attention.focused()) attention.request();
    const answer = await this.deps.cards.ask(
      cardInput(card, b.developerName, this.deps.policy.describeAction),
      card.kind === 'ready' ? READY_ANSWER_MS : CARD_ANSWER_MS,
      'tester',
      {
        shown: () => logCard('shown'),
        settled: (how, given) => {
          note = given;
          // A cancel comes from the run ending, which logs itself.
          if (how !== 'cancelled') logCard(how);
        },
      },
    );
    if (card.kind === 'approval') b.gate.approved(card.action, answer);
    if (card.kind === 'question' && answer !== null && this.bound === b && this.questionOf(b, card.step)) {
      b.answers.delete(card.step);
      b.answers.set(card.step, { answer, corrected: false });
      this.deps.changed?.();
    }
    return { ok: true, data: { answer, ...(note !== undefined ? { note } : {}) } };
  }

  /**
   * Sends the developer a changed answer to a question step this machine answered. The developer's
   * machine takes it until the run's report is written; it sends nothing back, so `ok` means the
   * correction went out, not that the report took it.
   */
  correctAnswer(step: string, answer: string): CorrectResult {
    const b = this.bound;
    const refuse = (reason: string, error: string): CorrectResult => {
      this.deps.log('test run correction refused', { ...(b ? { run: b.run } : {}), reason });
      return { ok: false, error };
    };
    if (!b) return refuse('no run', this.text.notInRun);
    const human = this.questionOf(b, step);
    if (!human) return refuse('not a question', 'That step isn’t one of your questions.');
    const given = b.answers.get(step);
    // The developer's machine refuses an unanswered step without a reply, so it is refused here.
    if (!given) return refuse('not answered', 'You haven’t answered that question yet.');
    if (!offeredAnswers(human).includes(answer)) return refuse('unknown answer', 'That isn’t one of the question’s answers.');
    if (!this.send(this.developerOf(b), { t: 'correct', run: b.run, step, answer })) {
      return refuse('not sent', `Your change didn’t reach ${b.developerName}. Try again.`);
    }
    b.answers.set(step, { answer, corrected: true });
    this.deps.log('test run correction sent', { run: b.run, step });
    this.deps.changed?.();
    return { ok: true };
  }

  private reply(b: Bound, id: string, result: unknown): void {
    const parts = splitReply(JSON.stringify(result), this.deps.transport.maxPayloadBytes);
    b.replies.delete(id);
    b.replies.set(id, parts);
    for (const [key, value] of b.replies) {
      if (b.replies.size <= REPLY_CACHE) break;
      if (value !== null) b.replies.delete(key);
    }
    this.sendParts(b, id, parts);
  }

  private sendParts(b: Bound, id: string, parts: string[]): void {
    parts.forEach((chunk, part) => {
      this.send(this.developerOf(b), { t: 'reply', run: b.run, id, part, of: parts.length, chunk });
    });
  }

  private developerOf(b: Bound): PeerRef {
    return { channel: b.channel, peer: b.developer };
  }

  /** Restarts the silence countdown for an accepted call, unless a card holds it paused. */
  private touch(): void {
    if (!this.cardOpen) this.armSilence();
  }

  /** Starts the silence countdown, from the end of an offline window when one is open. */
  private armSilence(): void {
    this.clearSilence();
    const windowLeft = Math.max(0, (this.bound?.offlineUntil ?? 0) - this.deps.clock.now());
    this.silence = this.deps.clock.setTimeout(() => void this.finish('silence'), windowLeft + SILENCE_MS);
  }

  private clearSilence(): void {
    if (this.silence !== null) this.deps.clock.clearTimeout(this.silence);
    this.silence = null;
  }

  /** Ends the bound run once. Bindings clear first so signals that arrive meanwhile are dropped. */
  private async finish(by: EndedBy, onEnded?: (result: EndResult | null) => void): Promise<void> {
    const b = this.bound;
    if (!b) return;
    this.bound = null;
    this.clearSilence();
    this.deps.cards.cancelOwned('tester');
    let result: EndResult | null;
    try {
      result = await this.deps.driver.endRun(b.run);
    } catch (err) {
      this.deps.log('test run cleanup failed', { run: b.run, error: errorName(err) });
      result = null;
    }
    onEnded?.(result);
    if (by !== 'developer') this.send(this.developerOf(b), { t: 'stopped', run: b.run, by });
    this.deps.testerPolicy.recordRun({
      run: b.run,
      packageId: b.entry.pkg.id,
      title: b.entry.pkg.title,
      developer: b.developerName,
      channel: b.channel,
      start: b.start,
      stop: this.deps.clock.now(),
      endedBy: by,
      sent: b.sent,
    });
    this.deps.log('test run ended', { run: b.run, by });
  }
}
