/**
 * The web-host example, run as its README says to run it but in one process: a conductor and a
 * tester host from `examples/web-host/host.ts` over a relay, with a person who answers each card.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toCtrf } from '../ctrf';
import type { RunReport } from '../core';
import type { Card } from '../tester';
import { COUNTER_PACKAGE, startConductor, startTester, type Counter } from '../../examples/web-host/host';
import { createManualClock } from './fixtureHost';
import { ROOM, createTraffic, startTestRelay, until } from './relayHarness';

let relay: Awaited<ReturnType<typeof startTestRelay>>;
let traffic: ReturnType<typeof createTraffic>;

beforeEach(async () => {
  relay = await startTestRelay({ ids: ['lead', 'browser'] });
  traffic = createTraffic(relay.url);
});

afterEach(async () => {
  traffic.closeAll();
  await relay.stop();
});

/** The person at the page: allows the run, is ready, and answers each question with `answer`. */
function person(answer: string) {
  const seen: Card['kind'][] = [];
  const answered = new Set<string>();
  const showCards = (cards: Card[], reply: (id: string, value: string) => void) => {
    const card = cards[0];
    if (!card || answered.has(card.id)) return;
    answered.add(card.id);
    seen.push(card.kind);
    const value = card.kind === 'ready' ? 'ready' : card.kind === 'question' ? answer : 'allowed';
    queueMicrotask(() => reply(card.id, value));
  };
  return { seen, showCards };
}

async function run(answer: string) {
  const clock = createManualClock();
  const lead = await traffic.connect('Dana');
  const browser = await traffic.connect('Sam');
  await until(() => lead.isOnline(browser.me) && browser.isOnline(lead.me));

  const counter: Counter = { value: 0 };
  const values: number[] = [];
  counter.onChange = () => values.push(counter.value);
  const at = person(answer);
  startTester({ transport: browser, counter, showCards: at.showCards, nameOf: (from) => browser.nameOf(from.peer) ?? 'Someone', clock });
  const reports: RunReport[] = [];
  const { conductor } = startConductor({
    transport: lead,
    me: { identity: lead.me.peer, name: 'Dana' },
    nameOf: (to) => lead.nameOf(to.peer) ?? to.peer,
    writeReport: async (report) => (reports.push(report), 'memory'),
    transportRunning: () => lead.connected,
    clock,
  });

  let started: unknown = null;
  void conductor.start({ packageId: COUNTER_PACKAGE.pkg.id, channel: ROOM, assignments: { tester: browser.me.peer } }).then((r) => (started = r));
  await until(() => started !== null);
  expect(started).toMatchObject({ ok: true });
  for (let i = 0; i < 400 && conductor.state()?.status !== 'done'; i++) {
    await traffic.quiet();
    clock.advance(250);
  }
  expect(conductor.state()).toMatchObject({ status: 'done' });
  return { report: reports[0], values, seen: at.seen };
}

describe('the web-host example', () => {
  it('counts to two on the browser’s counter and passes when the person sees it', async () => {
    const { report, values, seen } = await run('Yes');
    expect(report.status).toBe('passed');
    expect(report.format).toBe('counter-test-report/1');
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['look', 'passed'],
      ['add', 'passed'],
      ['reads-two', 'passed'],
      ['saw-two', 'passed'],
    ]);
    // The run's cleanup puts the counter back.
    expect(values).toEqual([2, 0]);
    expect(seen).toEqual(['start', 'ready', 'question']);
    expect(toCtrf(report, { name: 'counter-demo' }).results.summary).toMatchObject({ tests: 4, passed: 4, failed: 0 });
  });

  it('fails the question step when the person says the page doesn’t show 2', async () => {
    const { report } = await run('No');
    expect(report.status).toBe('failed');
    expect(report.steps.find((s) => s.id === 'saw-two')).toMatchObject({ status: 'failed', answer: 'No' });
  });
});
