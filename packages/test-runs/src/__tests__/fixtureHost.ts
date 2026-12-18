import { vi } from 'vitest';
import { Conductor, RunConfirmations, type RunKeeps } from '../conductor';
import { parseTestPackage, type BundledPackage, type RunReport } from '../core';
import { FIXTURE_VOCABULARY } from '../core/__tests__/fixtureVocabulary';
import { createHostDriver, succeed, type DriverHandler, type DriverPart } from '../driver';
import type { HostPolicy } from '../host';
import type { PeerRef, Transport } from '../protocol';
import { CardQueue, TesterHost, type Card } from '../tester';

/** What earlier runs left on a fixture machine. */
export interface FixtureLeft {
  things: number;
}

/** A host policy with nothing from any real app. */
function fixturePolicy(): HostPolicy<FixtureLeft> {
  return {
    vocabulary: {
      ...FIXTURE_VOCABULARY,
      developerOnlyActions: [],
      developerOnlyQueries: [],
      statusAction: 'app.status',
      leftoversQuery: 'app.leftovers',
      clearLeftoversAction: 'app.clear',
    },
    reportFormat: 'fixture-report/1',
    packageRefusal: () => null,
    flagRefusal: () => null,
    partCards: () => true,
    maxOfflineBackMs: 60_000,
    describeAction: (action) => `Run ${action}`,
    describeStart: () => [],
    leftovers: {
      read: (data) => ({ things: typeof (data as { things?: unknown }).things === 'number' ? (data as FixtureLeft).things : 0 }),
      total: (left) => left.things,
      counts: (left) => ({ things: left.things }),
      message: (stuck) => `Left behind: ${stuck.map(({ who, left }) => `${who} ${left.things}`).join(', ')}.`,
    },
    cleanupLeft: (failed) => (failed.length > 0 ? { left: [], error: `Cleanup left ${failed.length}.` } : { left: [] }),
  };
}

/** A two-role package: the tester does a thing, then the developer does one. */
export function fixturePackage(o: { peerTimeout?: string } = {}): BundledPackage {
  const parsed = parseTestPackage(
    {
      format: 'fixture-package/1',
      id: 'echo',
      title: 'Echo',
      roles: { lead: { who: 'developer' }, peer: { who: 'tester' } },
      logs: [],
      steps: [
        { id: 'peer-do', role: 'peer', action: 'app.do', args: { thing: 'x' }, ...(o.peerTimeout ? { timeout: o.peerTimeout } : {}) },
        { id: 'lead-do', role: 'lead', action: 'app.do', args: { thing: 'y' } },
      ],
    },
    FIXTURE_VOCABULARY,
  );
  if (parsed.ok === false) throw new Error(parsed.errors.join('; '));
  return { pkg: parsed.pkg, hash: 'h'.repeat(64), text: '' };
}

/**
 * Peers that deliver each other's payloads on a later microtask, as JSON text. A peer that has
 * dropped sends nothing and receives nothing; `isOnline` reports it offline.
 */
export function createMemoryNetwork(channel: string) {
  const handlers = new Map<string, (from: PeerRef, payload: unknown) => void>();
  const dropped = new Set<string>();
  return {
    transportFor(peer: string, maxPayloadBytes = 4096): Transport {
      return {
        maxPayloadBytes,
        send(to, payload) {
          if (dropped.has(peer) || to.channel !== channel) return false;
          const text = JSON.stringify(payload);
          queueMicrotask(() => {
            if (!dropped.has(to.peer) && !dropped.has(peer)) handlers.get(to.peer)?.({ channel, peer }, JSON.parse(text));
          });
          return true;
        },
        subscribe(handler) {
          handlers.set(peer, handler);
          return () => handlers.delete(peer);
        },
        isOnline: (to) => handlers.has(to.peer) && !dropped.has(to.peer),
      };
    },
    drop(peer: string): void {
      dropped.add(peer);
    },
  };
}

/** One machine's driver: `app.do` passes, leftovers come from `left`. */
function fixtureDriver(left: FixtureLeft = { things: 0 }, now: () => number = () => Date.now(), act?: DriverHandler) {
  const part: DriverPart = {
    handlers: {
      'app.do': act ?? (async (_run, args) => succeed({ did: args.thing })),
      'app.status': async () => succeed({ running: true }),
    },
    queries: { 'app.state': async () => succeed({ ok: true }) },
    cleanup: async () => ({ removed: [], failed: [] }),
    leftovers: async () => ({ things: left.things }),
    clearLeftovers: async () => {
      const removed = left.things;
      left.things = 0;
      return { removed, failed: [] };
    },
  };
  return createHostDriver({ parts: [part], now, leftoversQuery: 'app.leftovers', clearLeftoversAction: 'app.clear' });
}

/** A card queue that answers every card with `answer` on the next microtask. */
function answeringCards(clock: FixtureClock, answer: (card: Card) => string | null = (card) => (card.kind === 'question' ? 'Yes' : 'allowed')) {
  const queue: CardQueue = new CardQueue({
    clock: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    publish: (open) => {
      const card = open[0];
      if (!card) return;
      queueMicrotask(() => {
        const given = answer(card);
        if (given !== null) queue.answer(card.id, given);
      });
    },
  });
  return queue;
}

type Timer = ReturnType<typeof setTimeout>;
type Interval = ReturnType<typeof setInterval>;
/** The timers a fixture host runs on. */
export interface FixtureClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): Timer;
  clearTimeout(t: Timer): void;
  setInterval(fn: () => void, ms: number): Interval;
  clearInterval(t: Interval): void;
}

/** Looked up at call time, so fake timers installed after import apply. */
const CLOCK: FixtureClock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (t: Timer) => clearTimeout(t),
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  clearInterval: (t: Interval) => clearInterval(t),
};

/**
 * A clock that moves only when `advance` is called, firing due timers in order. For tests whose
 * messages travel over real sockets, where `vi.useFakeTimers` would also stop the socket's own
 * timers.
 */
export function createManualClock(start = 1_000_000): FixtureClock & { advance(ms: number): void } {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void; every?: number }>();
  const add = (fn: () => void, ms: number, every?: number) => {
    timers.set(++seq, { at: now + Math.max(0, ms), fn, every });
    return seq;
  };
  const remove = (t: unknown): void => void timers.delete(t as number);
  return {
    now: () => now,
    setTimeout: (fn, ms) => add(fn, ms) as unknown as Timer,
    clearTimeout: remove,
    setInterval: (fn, ms) => add(fn, Math.max(1, ms), Math.max(1, ms)) as unknown as Interval,
    clearInterval: remove,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void; every?: number }] | null = null;
        for (const entry of timers) if (entry[1].at <= end && (due === null || entry[1].at < due[1].at)) due = entry;
        if (due === null) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every === undefined) timers.delete(id);
        else timer.at += timer.every;
        timer.fn();
      }
      now = end;
    },
  };
}

interface FixtureHostOptions {
  packages?: BundledPackage[];
  left?: FixtureLeft;
  /** Default: the real timers, looked up at call time. */
  clock?: FixtureClock;
}

/** A conductor on `transport`, with the fixture policy and driver. */
export function fixtureConductor(transport: Transport, o: FixtureHostOptions & { me?: string; keeps?: RunKeeps; transportRunning?: () => boolean } = {}) {
  const clock = o.clock ?? CLOCK;
  const writeReport = vi.fn(async (report: RunReport) => `/reports/${report.run}.json`);
  const cards = answeringCards(clock);
  const conductor = new Conductor<FixtureLeft>({
    driver: fixtureDriver(o.left, clock.now),
    cards,
    ...(o.keeps ? { keeps: o.keeps } : {}),
    transport,
    policy: fixturePolicy(),
    confirmations: new RunConfirmations(),
    packages: o.packages ?? [fixturePackage()],
    recordReport: vi.fn(),
    clock,
    log: () => undefined,
    writeReport,
    me: () => ({ identity: o.me ?? 'lead', name: 'Dana' }),
    nameOf: (to) => (to.peer === 'peer' ? 'Sam' : 'Someone'),
    newRunId: (() => {
      let n = 0;
      return () => (++n).toString(16).padStart(16, '0');
    })(),
    transportRunning: o.transportRunning ?? (() => true),
  });
  const unsubscribe = transport.subscribe((from, payload) => conductor.receive(from, payload));
  return { conductor, cards, writeReport, unsubscribe };
}

/** A tester host on `transport` that allows runs from `allowed` channels and answers every card. */
export function fixtureTester(
  transport: Transport,
  o: FixtureHostOptions & { allowed?: boolean; act?: DriverHandler } = {},
) {
  const clock = o.clock ?? CLOCK;
  const recordRun = vi.fn();
  const driver = fixtureDriver(o.left, clock.now, o.act);
  const tester = new TesterHost({
    driver,
    cards: answeringCards(clock),
    transport,
    policy: fixturePolicy(),
    testerPolicy: { allows: () => o.allowed ?? true, onChange: () => () => undefined, recordRun },
    packages: o.packages ?? [fixturePackage()],
    clock,
    log: () => undefined,
    nameOf: (from) => (from.peer === 'lead' ? 'Dana' : 'Someone'),
    channelName: () => 'Testers',
  });
  transport.subscribe((from, payload) => tester.receive(from, payload));
  return { tester, driver, recordRun };
}
