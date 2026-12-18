import { LATE_ACT_CAP_MS, type CardAsk, type ExecResult, type RoleExecutor } from '../core';
import {
  CALL_RESEND_MS,
  CARD_ANSWER_MS,
  cardCallBytes,
  cardForTester,
  fitsSignal,
  HEARTBEAT_MS,
  QUERY_TIMEOUT_MS,
  READY_ANSWER_MS,
  ReplyAssembler,
  resultSchema,
  START_ANSWER_MS,
  type PeerRef,
  type ToConductor,
  type ToTester,
  type Transport,
} from '../protocol';

type Timer = ReturnType<typeof setTimeout>;
type Interval = ReturnType<typeof setInterval>;

export interface PeerClock {
  setTimeout(fn: () => void, ms: number): Timer;
  clearTimeout(t: Timer): void;
  setInterval(fn: () => void, ms: number): Interval;
  clearInterval(t: Interval): void;
}

export interface PeerCallerOptions {
  /** The tester: the channel the run is in and the tester's peer id. Messages from any other peer are ignored. */
  to: PeerRef;
  transport: Transport;
  run: string;
  /** Display name of the tester, used in error text. */
  name: string;
  clock: PeerClock;
  /** 16 lowercase hex characters. */
  newId(): string;
  /** Whether cards carry their part fields; the host decides from the package's `minAppVersion`. */
  partCards?: boolean;
  /** The error on a call the tester's machine stopped; `by` is its `stopped` reason. */
  stoppedError?(name: string, by: string): string;
}

type CallOp = Extract<ToTester, { t: 'call' }>['op'];
type CallFields = Partial<Pick<Extract<ToTester, { t: 'call' }>, 'name' | 'args' | 'since' | 'card'>>;
type StartMessage = Omit<Extract<ToTester, { t: 'start' }>, 't' | 'run'>;
type StartResult = { ok: true } | { ok: false; reason: string };

const ENDED: ExecResult = { ok: false, error: 'The run ended.' };
const NO_ANSWER: StartResult = { ok: false, reason: 'no answer' };
const TOO_LARGE: ExecResult = { ok: false, error: 'This step’s data is too large to send.' };

export class PeerCaller {
  readonly to: PeerRef;
  readonly run: string;
  private readonly assembler = new ReplyAssembler();
  private readonly waiting = new Map<
    string,
    { op: CallOp; done(text: string): void; stop(by: string): void; close(): void }
  >();
  private readonly heartbeats = new Set<Interval>();
  private closed = false;
  private readonly stoppedListeners = new Set<(by: string) => void>();
  private startWaiter: ((r: StartResult) => void) | null = null;
  private startPromise: Promise<StartResult> | null = null;
  private endedBy: string | null = null;

  constructor(private readonly o: PeerCallerOptions) {
    this.to = o.to;
    this.run = o.run;
  }

  start(msg: StartMessage): Promise<StartResult> {
    if (this.closed) return Promise.resolve(NO_ANSWER);
    if (this.startPromise) return this.startPromise;
    const { clock } = this.o;
    const payload: ToTester = { t: 'start', run: this.o.run, ...msg };
    this.startPromise = new Promise((resolve) => {
      const done = (r: StartResult): void => {
        clock.clearTimeout(timer);
        clock.clearTimeout(lastResend);
        clock.clearInterval(resend);
        this.startWaiter = null;
        this.startPromise = null;
        resolve(r);
      };
      const timer = clock.setTimeout(() => done(NO_ANSWER), START_ANSWER_MS + 10_000);
      const resend = clock.setInterval(() => this.send(payload), CALL_RESEND_MS);
      // The tester's card has timed out by then, and a later resend would only repeat its answer.
      const lastResend = clock.setTimeout(() => clock.clearInterval(resend), START_ANSWER_MS);
      this.startWaiter = done;
      this.send(payload);
    });
    return this.startPromise;
  }

  request(op: CallOp, fields: CallFields, timeoutMs: number): Promise<ExecResult> {
    if (this.closed) return Promise.resolve(ENDED);
    const { clock } = this.o;
    const id = this.o.newId();
    const payload: ToTester = { t: 'call', run: this.o.run, id, op, ...fields };
    if (!fitsSignal(payload, this.o.transport.maxPayloadBytes)) return Promise.resolve(TOO_LARGE);
    return new Promise((resolve) => {
      const finish = (result: ExecResult): void => {
        clock.clearTimeout(timeout);
        clock.clearInterval(resend);
        this.waiting.delete(id);
        this.assembler.forget(id);
        resolve(result);
      };
      // After an end the tester unbinds and cannot replay a lost reply, so a timed-out end counts as ended.
      const timeout = clock.setTimeout(() => {
        if (op === 'end') {
          finish({ ok: true, data: { removed: [], failed: [], ended: this.endedBy ?? 'no reply' } });
        } else {
          finish({ ok: false, error: `No reply from ${this.o.name}.` });
        }
      }, timeoutMs);
      const resend = clock.setInterval(() => this.send(payload), CALL_RESEND_MS);
      this.waiting.set(id, {
        op,
        done: (text) => finish(this.parse(text)),
        stop: (by) => finish({ ok: false, error: this.o.stoppedError?.(this.o.name, by) ?? `${this.o.name}’s machine stopped the run (${by}).` }),
        close: () => finish(ENDED),
      });
      this.send(payload);
    });
  }

  receive(msg: ToConductor, fromIdentity: string): void {
    if (fromIdentity !== this.o.to.peer || msg.run !== this.o.run) return;
    if (msg.t === 'started') {
      this.startWaiter?.(msg.ok === true ? { ok: true } : { ok: false, reason: msg.reason });
    } else if (msg.t === 'stopped') {
      this.endedBy = msg.by;
      for (const w of [...this.waiting.values()]) if (w.op !== 'end') w.stop(msg.by);
      for (const fn of [...this.stoppedListeners]) fn(msg.by);
    } else if (msg.t === 'reply') {
      if (!this.waiting.has(msg.id)) return;
      const text = this.assembler.add(msg);
      if (text !== null) this.waiting.get(msg.id)?.done(text);
    }
  }

  onStopped(fn: (by: string) => void): () => void {
    this.stoppedListeners.add(fn);
    return () => this.stoppedListeners.delete(fn);
  }

  heartbeat(): () => void {
    if (this.closed) return () => undefined;
    const timer = this.o.clock.setInterval(() => {
      if (this.endedBy !== null) return;
      // Unanswered pings resend like any call; the next ping is the retry after the timeout.
      void this.request('ping', {}, QUERY_TIMEOUT_MS);
    }, HEARTBEAT_MS);
    this.heartbeats.add(timer);
    return () => {
      this.heartbeats.delete(timer);
      this.o.clock.clearInterval(timer);
    };
  }

  /**
   * Ends every exchange with this tester: pending requests resolve with "The run ended.", a
   * pending start with `no answer`, timers stop, and later calls resolve the same way unsent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.heartbeats) this.o.clock.clearInterval(timer);
    this.heartbeats.clear();
    this.startWaiter?.(NO_ANSWER);
    for (const w of [...this.waiting.values()]) w.close();
  }

  executor(): RoleExecutor {
    return {
      // The runner times the step out at `timeoutMs` and keeps waiting for the act as a late one,
      // up to LATE_ACT_CAP_MS, so the call outlives the step: a reply after the step's timeout
      // still settles the act before cleanup undoes what it did.
      act: (name, args, timeoutMs) => this.request('call', { name, args }, timeoutMs + LATE_ACT_CAP_MS),
      query: (name, args) => this.request('query', { name, args }, QUERY_TIMEOUT_MS),
      observe: async (since) => {
        const r = await this.request('observe', { since }, QUERY_TIMEOUT_MS);
        if (!r.ok) return { events: [], next: since };
        const events = Array.isArray(r.data.events) ? (r.data.events as { seq: number; kind: string; data: Record<string, unknown> }[]) : [];
        const next = typeof r.data.next === 'number' ? r.data.next : since;
        return { events, next };
      },
      // Null only for a card that got no answer; a refused, lost or stopped ask throws.
      ask: async (card: CardAsk) => {
        const wait = card.kind === 'ready' ? READY_ANSWER_MS : CARD_ANSWER_MS;
        const r = await this.request('ask', { card: cardForTester(card, this.o.partCards === true, cardCallBytes(this.o.transport.maxPayloadBytes)) }, wait + 10_000);
        if (r.ok === false) throw new Error(r.error);
        if (typeof r.data.answer !== 'string') return null;
        // A tester that allowed its steps at start says so beside a plain `allowed`.
        if (r.data.answer === 'allowed' && r.data.atStart === true) return { answer: 'allowed', atStart: true };
        return typeof r.data.note === 'string' ? { answer: r.data.answer, note: r.data.note } : r.data.answer;
      },
    };
  }

  private send(payload: ToTester): boolean {
    return this.o.transport.send(this.o.to, payload);
  }

  private parse(text: string): ExecResult {
    try {
      const parsed = resultSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // Falls through to the bad-reply result.
    }
    return { ok: false, error: `Bad reply from ${this.o.name}.` };
  }
}
