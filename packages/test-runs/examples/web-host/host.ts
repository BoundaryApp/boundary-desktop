/**
 * A web page with a counter, as a test-runs host: its vocabulary, policy, driver part and one
 * package, and the two functions that start a tester host and a conductor on any transport.
 * `page.ts` runs the tester in a browser and `conductor.ts` runs the conductor on Bun; the
 * package's tests run both over a relay.
 */
import { Conductor, RunConfirmations } from '@boundaryapp/test-runs/conductor';
import { parseTestPackage, type BundledPackage, type RunReport } from '@boundaryapp/test-runs/core';
import { createHostDriver, fail, succeed, type DriverPart } from '@boundaryapp/test-runs/driver';
import type { HostPolicy } from '@boundaryapp/test-runs/host';
import type { PeerRef, Transport } from '@boundaryapp/test-runs/protocol';
import { CardQueue, TesterHost, type Card } from '@boundaryapp/test-runs/tester';

/** Where `relay.ts` listens. */
export const RELAY_PORT = 8787;
export const RELAY_URL = `ws://127.0.0.1:${RELAY_PORT}`;
/** The relay room both sides join, and its token. A real host gives each run its own. */
export const ROOM = 'counter-demo';
export const TOKEN = 'demo-token';

/** The counter the page shows. */
export interface Counter {
  value: number;
  /** Called after each change, so the page can redraw. */
  onChange?: () => void;
}

/** What earlier runs left on a machine. The counter page keeps nothing, so always none. */
interface Left {
  items: number;
}

const POLICY: HostPolicy<Left> = {
  vocabulary: {
    format: 'counter-test-package/1',
    actions: ['counter.add', 'page.status', 'page.clear', 'logs.collect'],
    stateQueries: ['counter.value', 'page.leftovers'],
    events: ['counter.changed'],
    logFiles: [],
    logsAction: 'logs.collect',
    requiredArgs: { 'counter.add': ['by'], 'logs.collect': ['probes'] },
    developerOnlyActions: [],
    developerOnlyQueries: [],
    statusAction: 'page.status',
    leftoversQuery: 'page.leftovers',
    clearLeftoversAction: 'page.clear',
  },
  reportFormat: 'counter-test-report/1',
  packageRefusal: (pkg) => (pkg.format === 'counter-test-package/1' ? null : 'This page doesn’t read that package format.'),
  flagRefusal: () => null,
  partCards: () => true,
  maxOfflineBackMs: 0,
  describeAction: (action, args) => (action === 'counter.add' ? `Add ${String(args.by)} to the counter` : action),
  describeStart: () => ['Changes the number on the counter page.'],
  leftovers: {
    read: (data) => ({ items: typeof (data as Partial<Left>).items === 'number' ? (data as Left).items : 0 }),
    total: (left) => left.items,
    counts: (left) => ({ items: left.items }),
    message: (stuck) => `Earlier runs left things on ${stuck.map((s) => s.who).join(', ')}.`,
  },
  cleanupLeft: (failed) => (failed.length > 0 ? { left: [], error: 'Cleanup failed.' } : { left: [] }),
};

/** The one package: the tester adds two, the counter says so, and the person confirms it. */
export const COUNTER_PACKAGE: BundledPackage = (() => {
  const parsed = parseTestPackage(
    {
      format: 'counter-test-package/1',
      id: 'count-to-two',
      title: 'Count to two',
      roles: { lead: { who: 'developer' }, tester: { who: 'tester' } },
      logs: [],
      steps: [
        { id: 'look', role: 'tester', ready: { where: 'The counter page', watch: 'the number', title: 'Watch the counter' } },
        { id: 'add', role: 'tester', action: 'counter.add', args: { by: 2 } },
        { id: 'reads-two', role: 'tester', expect: { state: 'counter.value', args: {}, match: { value: 2 }, within: '5s' } },
        { id: 'saw-two', role: 'tester', human: { ask: 'Does the page show 2?', answers: ['Yes', 'No'], pass: 'Yes', after: 'look' } },
      ],
    },
    POLICY.vocabulary,
  );
  if (parsed.ok === false) throw new Error(parsed.errors.join('\n'));
  // A host that ships packages pins each one's hash; any 64 hex characters do for a demo.
  return { pkg: parsed.pkg, hash: '0'.repeat(64), text: '' };
})();

/** The page's driver part: the counter's action, its state query, and a reset at the run's end. */
function counterPart(counter: Counter, emit: (run: string, kind: string, data: Record<string, unknown>) => void): DriverPart {
  return {
    handlers: {
      'counter.add': async (run, args) => {
        if (typeof args.by !== 'number') return fail('by must be a number', 'bad-args');
        counter.value += args.by;
        counter.onChange?.();
        emit(run, 'counter.changed', { value: counter.value });
        return succeed({ value: counter.value });
      },
      'page.status': async () => succeed({ ok: true }),
      'logs.collect': async () => succeed({ lines: {} }),
    },
    queries: { 'counter.value': async () => succeed({ value: counter.value }) },
    cleanup: async () => {
      counter.value = 0;
      counter.onChange?.();
      return { removed: [], failed: [] };
    },
    leftovers: async () => ({ items: 0 }),
    clearLeftovers: async () => ({ removed: 0, failed: [] }),
  };
}

function driverFor(counter: Counter) {
  const parts: DriverPart[] = [];
  const driver = createHostDriver({ parts, now: () => Date.now(), leftoversQuery: 'page.leftovers', clearLeftoversAction: 'page.clear' });
  parts.push(counterPart(counter, driver.emit));
  return driver;
}

/** The host's timers. Tests pass a manual clock. */
export interface HostClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

const REAL_CLOCK: HostClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle),
};

/**
 * A tester host on `transport`. `showCards` gets the open cards, first one in front, each time
 * they change; call `answer(card.id, value)` with the person's choice.
 */
export function startTester(o: {
  transport: Transport;
  counter: Counter;
  showCards(cards: Card[], answer: (id: string, value: string) => void): void;
  nameOf(from: PeerRef): string;
  clock?: HostClock;
}) {
  const clock = o.clock ?? REAL_CLOCK;
  const cards: CardQueue = new CardQueue({
    clock,
    publish: (open) => o.showCards(open, (id, value) => void cards.answer(id, value)),
  });
  const tester = new TesterHost({
    driver: driverFor(o.counter),
    cards,
    transport: o.transport,
    policy: POLICY,
    // A real host asks the person which channels may start runs, and keeps their run history.
    testerPolicy: { allows: () => true, onChange: () => () => undefined, recordRun: () => undefined },
    packages: [COUNTER_PACKAGE],
    clock,
    log: () => undefined,
    nameOf: o.nameOf,
    channelName: () => 'Counter demo',
  });
  const unsubscribe = o.transport.subscribe((from, payload) => tester.receive(from, payload));
  return { tester, stop: unsubscribe };
}

/**
 * A conductor on `transport`, playing the package's developer role against a counter of its own.
 * `writeReport` gets each finished run's report and returns where it was saved.
 */
export function startConductor(o: {
  transport: Transport;
  me: { identity: string; name: string };
  nameOf(to: PeerRef): string;
  writeReport(report: RunReport): Promise<string>;
  transportRunning(): boolean;
  /** Answers this machine's own cards; the developer role here never asks any. */
  answerOwnCard?: (card: Card) => string;
  clock?: HostClock;
}) {
  const clock = o.clock ?? REAL_CLOCK;
  const cards: CardQueue = new CardQueue({
    clock,
    publish: (open) => {
      const card = open[0];
      if (card) queueMicrotask(() => void cards.answer(card.id, o.answerOwnCard?.(card) ?? 'allowed'));
    },
  });
  const conductor = new Conductor<Left>({
    driver: driverFor({ value: 0 }),
    cards,
    transport: o.transport,
    policy: POLICY,
    confirmations: new RunConfirmations(),
    packages: [COUNTER_PACKAGE],
    recordReport: () => undefined,
    clock,
    log: () => undefined,
    writeReport: o.writeReport,
    me: () => o.me,
    nameOf: o.nameOf,
    newRunId: () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join(''),
    transportRunning: o.transportRunning,
  });
  const unsubscribe = o.transport.subscribe((from, payload) => conductor.receive(from, payload));
  return { conductor, stop: unsubscribe };
}
