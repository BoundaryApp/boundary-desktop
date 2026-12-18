/**
 * A conductor and a tester host on the fixture vocabulary, talking through the relay over real
 * sockets. Host timers run on a manual clock: `vi.useFakeTimers` would also stop the sockets'
 * own timers, so each loop lets the network go quiet, then moves the clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toCtrf } from '../ctrf';
import { SILENCE_MS, type PeerRef, type Transport } from '../protocol';
import { createManualClock, fixtureConductor, fixturePackage, fixtureTester } from './fixtureHost';
import { ROOM, createTraffic, startTestRelay, until } from './relayHarness';

let relay: Awaited<ReturnType<typeof startTestRelay>>;
let traffic: ReturnType<typeof createTraffic>;

beforeEach(async () => {
  relay = await startTestRelay({ ids: ['lead', 'peer'] });
  traffic = createTraffic(relay.url);
});

afterEach(async () => {
  traffic.closeAll();
  await relay.stop();
});

async function connectBoth() {
  const lead = await traffic.connect('Dana');
  const peer = await traffic.connect('Sam');
  await until(() => lead.isOnline(peer.me) && peer.isOnline(lead.me));
  return { lead, peer };
}

describe('a whole run over the relay', () => {
  it('runs a two-role package to a passed report and CTRF output', async () => {
    const clock = createManualClock();
    const { lead, peer } = await connectBoth();
    const { conductor, writeReport } = fixtureConductor(lead, { clock, me: lead.me.peer });
    const { recordRun } = fixtureTester(peer, { clock });

    let started: unknown = null;
    void conductor.start({ packageId: 'echo', channel: ROOM, assignments: { peer: peer.me.peer } }).then((r) => (started = r));
    await until(() => started !== null);
    expect(started).toMatchObject({ ok: true });
    for (let i = 0; i < 400 && conductor.state()?.status !== 'done'; i++) {
      await traffic.quiet();
      clock.advance(250);
    }

    expect(conductor.state()).toMatchObject({ status: 'done' });
    const report = writeReport.mock.calls[0][0];
    expect(report.status).toBe('passed');
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['peer-do', 'passed'],
      ['lead-do', 'passed'],
    ]);
    const ctrf = toCtrf(report, { name: 'fixture' });
    expect(ctrf.results.summary).toMatchObject({ tests: 2, passed: 2, failed: 0 });
    await until(() => recordRun.mock.calls.length > 0);
    expect(recordRun).toHaveBeenCalledWith(expect.objectContaining({ channel: ROOM, endedBy: 'developer' }));
  });

  it('takes the silence path when the tester’s socket drops during an act', async () => {
    const clock = createManualClock();
    const { lead, peer } = await connectBoth();
    // The act may take five minutes, so the dropped socket ends the step, not its timeout.
    const packages = [fixturePackage({ peerTimeout: '5m' })];
    const { conductor, writeReport } = fixtureConductor(lead, { clock, me: lead.me.peer, packages });
    let acting = false;
    const { recordRun } = fixtureTester(peer, {
      clock,
      packages,
      act: () => {
        acting = true;
        // An act that never finishes: the socket drops while it runs.
        return new Promise(() => undefined);
      },
    });

    let started: unknown = null;
    void conductor.start({ packageId: 'echo', channel: ROOM, assignments: { peer: peer.me.peer } }).then((r) => (started = r));
    await until(() => started !== null && acting);

    peer.close();
    await until(() => !lead.isOnline(peer.me));
    traffic.forgetInFlight();

    // The tester hears nothing from the conductor and ends its side after SILENCE_MS.
    const silenceEnds = clock.now() + SILENCE_MS + 1_000;
    for (let i = 0; i < 2_000 && (conductor.state()?.status !== 'done' || clock.now() < silenceEnds); i++) {
      await traffic.quiet();
      clock.advance(250);
    }

    expect(recordRun).toHaveBeenCalledWith(expect.objectContaining({ endedBy: 'silence' }));
    expect(conductor.state()).toMatchObject({ status: 'done' });
    const report = writeReport.mock.calls[0][0];
    expect(report.status).toBe('stopped');
    // The relay's presence frame marks the tester offline. The halt ends the pending call with
    // "The run ended." and the step takes the halt's wording in its place.
    expect(report.steps[0]).toMatchObject({ id: 'peer-do', status: 'failed', error: 'Sam’s machine went offline.' });
    expect(report.steps.map((s) => [s.id, s.status])).toEqual([['peer-do', 'failed'], ['lead-do', 'skipped']]);
    expect(vi.isFakeTimers()).toBe(false);
  });

  it('says this machine lost its connection when the conductor’s own socket drops', async () => {
    const clock = createManualClock();
    const { lead, peer } = await connectBoth();
    const packages = [fixturePackage({ peerTimeout: '5m' })];
    const { conductor, writeReport } = fixtureConductor(lead, { clock, me: lead.me.peer, packages, transportRunning: () => lead.connected });
    let acting = false;
    const { recordRun } = fixtureTester(peer, {
      clock,
      packages,
      act: () => {
        acting = true;
        return new Promise(() => undefined);
      },
    });

    let started: unknown = null;
    void conductor.start({ packageId: 'echo', channel: ROOM, assignments: { peer: peer.me.peer } }).then((r) => (started = r));
    await until(() => started !== null && acting);

    lead.close();
    await until(() => !lead.connected);
    traffic.forgetInFlight();

    const silenceEnds = clock.now() + SILENCE_MS + 1_000;
    for (let i = 0; i < 2_000 && (conductor.state()?.status !== 'done' || clock.now() < silenceEnds); i++) {
      await traffic.quiet();
      clock.advance(250);
    }

    expect(recordRun).toHaveBeenCalledWith(expect.objectContaining({ endedBy: 'silence' }));
    const report = writeReport.mock.calls[0][0];
    expect(report.status).toBe('stopped');
    expect(report.steps[0]).toMatchObject({ id: 'peer-do', status: 'failed', error: 'This machine lost its connection to the testers.' });
  });

  it('ends both sides when the link goes silent without a close', async () => {
    const clock = createManualClock();
    const { lead, peer } = await connectBoth();
    // The relay still lists the tester, but nothing reaches it or leaves it.
    let silent = false;
    const handlers = new Set<(from: PeerRef, payload: unknown) => void>();
    peer.subscribe((from, payload) => {
      if (!silent) for (const handler of handlers) handler(from, payload);
    });
    const deafPeer: Transport = {
      maxPayloadBytes: peer.maxPayloadBytes,
      send: (to, payload) => !silent && peer.send(to, payload),
      subscribe: (handler) => {
        handlers.add(handler);
        return () => void handlers.delete(handler);
      },
      isOnline: (to) => peer.isOnline(to),
    };
    const { conductor, writeReport } = fixtureConductor(lead, { clock, me: lead.me.peer });
    let acting = false;
    const { recordRun } = fixtureTester(deafPeer, {
      clock,
      act: () => {
        acting = true;
        return new Promise(() => undefined);
      },
    });

    let started: unknown = null;
    void conductor.start({ packageId: 'echo', channel: ROOM, assignments: { peer: peer.me.peer } }).then((r) => (started = r));
    await until(() => started !== null && acting);
    silent = true;

    for (let i = 0; i < 4_000 && conductor.state()?.status !== 'done'; i++) {
      await traffic.quiet();
      clock.advance(250);
    }

    expect(recordRun).toHaveBeenCalledWith(expect.objectContaining({ endedBy: 'silence' }));
    expect(conductor.state()).toMatchObject({ status: 'done' });
    const report = writeReport.mock.calls[0][0];
    // The relay still lists the tester online, so nothing halts the run: the step's own timeout
    // fails it, and the run ends without waiting on the tester.
    expect(report.status).toBe('failed');
    expect(report.steps[0]).toMatchObject({ id: 'peer-do', status: 'failed', error: 'Timed out after 30 s' });
  });
});
