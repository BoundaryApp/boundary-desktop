import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallLogInput } from '../../../../../../packages/circles/src/shared/calls/callLog';
import { CallLogger, LOG_SAMPLE_MS, type StatsSource } from '../callLogger';

const MAYA = 'ff2e6bbf'.repeat(8);
const SESSION = '0123abcd89abcdef';
const TUNNEL = 50123;

type Stats = Array<Record<string, unknown> & { id: string; type: string }>;

/** A stats report with one selected pair, through the tunnel or direct, and inbound counts. */
function stats({ pair = 'p1', tunnel = false, received = 0, lost = 0, bytes = 0, freezes = 0 } = {}): Stats {
  return [
    { id: 't', type: 'transport', selectedCandidatePairId: pair, bytesSent: bytes, bytesReceived: bytes },
    { id: pair, type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.068 },
    { id: 'l', type: 'local-candidate', candidateType: tunnel ? 'host' : 'srflx', address: '192.168.1.4', protocol: 'udp', networkType: 'wifi' },
    { id: 'l6', type: 'local-candidate', candidateType: 'host', address: 'fe80::1', protocol: 'udp' },
    tunnel
      ? { id: 'r', type: 'remote-candidate', candidateType: 'host', address: '127.0.0.1', port: TUNNEL }
      : { id: 'r', type: 'remote-candidate', candidateType: 'srflx', address: '203.0.113.9', port: 40000 },
    { id: 'in-v', type: 'inbound-rtp', kind: 'video', packetsReceived: received, packetsLost: lost, freezeCount: freezes },
  ];
}

class Source implements StatsSource {
  tunnelPort: number | null = TUNNEL;
  constructor(public next: Stats) {}
  async getStats() {
    return this.next;
  }
}

describe('CallLogger', () => {
  let logged: CallLogInput[];
  let logger: CallLogger;
  beforeEach(() => {
    vi.useFakeTimers();
    logged = [];
    logger = new CallLogger(SESSION, (input) => logged.push(input));
  });
  afterEach(() => {
    logger.dispose();
    vi.useRealTimers();
  });

  it('logs a connect with the path, candidate types, setup time and round trip', async () => {
    const link = new Source(stats({ tunnel: true }));
    await logger.connected({ identity: MAYA, role: 'answer', ms: 812 }, link);
    expect(logged).toEqual([
      {
        kind: 'connect',
        s: '0123abcd',
        peer: 'ff2e6bbf',
        role: 'answer',
        ms: 812,
        path: 'tunnel',
        localType: 'host',
        remoteType: 'host',
        rttMs: 68,
        localClass: 'v4-private',
        remoteClass: 'loopback',
        protocol: 'udp',
        localNetwork: 'wifi',
      },
      {
        kind: 'candidates',
        s: '0123abcd',
        peer: 'ff2e6bbf',
        localClasses: 'v4-private,v6-link-local',
        localHosts: 'wifi/v4-private:1,unknown/v6-link-local:1',
        pairs: 1,
        pairsSucceeded: 1,
      },
    ]);
  });

  it('logs an end with length, path switches and loss over the call, from the last sample', async () => {
    const link = new Source(stats({ pair: 'p1', tunnel: true }));
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    link.next = stats({ pair: 'p2', received: 990, lost: 10, bytes: 1_250_000, freezes: 1 });
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    logger.ended({ identity: MAYA, seconds: 10 }, link);
    expect(logged.find((input) => input.kind === 'end')).toEqual({
      kind: 'end',
      s: '0123abcd',
      peer: 'ff2e6bbf',
      seconds: 10,
      path: 'direct',
      pathSwitches: 1,
      rttMs: 68,
      lossInPct: 1,
      kbpsIn: 2000,
      kbpsOut: 2000,
      freezes: 1,
    });
  });

  it('stops sampling a link once it has ended', async () => {
    const link = new Source(stats());
    const read = vi.spyOn(link, 'getStats');
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    logger.ended({ identity: MAYA, seconds: 1 }, link);
    read.mockClear();
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS * 3);
    expect(read).not.toHaveBeenCalled();
  });

  it('logs a connect without stats when they can’t be read', async () => {
    const link = new Source(stats());
    vi.spyOn(link, 'getStats').mockRejectedValue(new Error('closed'));
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    expect(logged).toEqual([{ kind: 'connect', s: '0123abcd', peer: 'ff2e6bbf', role: 'offer', ms: 500 }]);
  });

  it('does not sample a link that ended while its connect was still reading stats', async () => {
    const link = new Source(stats());
    let release: (value: Stats) => void = () => undefined;
    const read = vi.spyOn(link, 'getStats').mockImplementationOnce(() => new Promise<Stats>((resolve) => (release = resolve)));
    const connecting = logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    logger.ended({ identity: MAYA, seconds: 0 }, link);
    release(stats());
    await connecting;
    read.mockClear();
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS * 2);
    expect(read).not.toHaveBeenCalled();
    expect(logged.map((input) => input.kind)).toEqual(['end', 'connect', 'candidates']);
  });

  it('logs the path shape with a VPN flag as yes or no', async () => {
    const report = stats();
    (report[2] as Record<string, unknown>).vpn = true;
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, new Source(report));
    expect(logged[0]).toMatchObject({ kind: 'connect', localClass: 'v4-private', remoteClass: 'v4-public', localVpn: 'yes' });
  });

  it('logs each adapter’s host candidates and whether two adapters share an IPv4 prefix', async () => {
    const report: Stats = [
      ...stats(),
      { id: 'le', type: 'local-candidate', candidateType: 'host', address: '192.168.1.20', protocol: 'udp', networkAdapterType: 'ethernet' },
      { id: 'lw', type: 'local-candidate', candidateType: 'host', address: '192.168.1.21', protocol: 'udp', networkAdapterType: 'wifi' },
    ];
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, new Source(report));
    expect(logged[1]).toMatchObject({
      kind: 'candidates',
      localHosts: 'ethernet/v4-private:1,wifi/v4-private:1,unknown/v6-link-local:1',
      sharedV4Prefix: 'yes',
    });
    expect(JSON.stringify(logged)).not.toMatch(/192\.168/);
  });

  it('logs a sample for each window while connected', async () => {
    const link = new Source(stats({ received: 0, bytes: 0 }));
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    link.next = stats({ received: 500, bytes: 625_000 });
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    link.next = stats({ received: 990, lost: 10, bytes: 1_250_000 });
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    const samples = logged.filter((input) => input.kind === 'sample');
    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({ kind: 'sample', s: '0123abcd', peer: 'ff2e6bbf', seconds: 5, kbpsIn: 1000, packetsLost: 0 });
    expect(samples[1]).toMatchObject({ seconds: 5, kbpsIn: 1000, packetsLost: 10, lossInPct: 2 });
    expect(samples[0].pair).toMatch(/^[0-9a-f]{8}$/);
  });

  it('logs a path switch before that window’s sample, and still counts it at the end', async () => {
    const link = new Source(stats({ pair: 'p1' }));
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    link.next = stats({ pair: 'p2', tunnel: true });
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    expect(logged.map((input) => input.kind)).toEqual(['connect', 'candidates', 'path-switch', 'sample']);
    expect(logged[2]).toEqual({
      kind: 'path-switch',
      s: '0123abcd',
      peer: 'ff2e6bbf',
      localType: 'host',
      remoteType: 'host',
      localClass: 'v4-private',
      remoteClass: 'loopback',
      protocol: 'udp',
      localNetwork: 'wifi',
      pair: logged[3].pair,
    });
    logger.ended({ identity: MAYA, seconds: 5 }, link);
    expect(logged[4]).toMatchObject({ kind: 'end', pathSwitches: 1 });
  });

  it('skips a window whose stats can’t be read and covers it in the next sample', async () => {
    const link = new Source(stats());
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    vi.spyOn(link, 'getStats').mockRejectedValueOnce(new Error('busy'));
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    expect(logged.filter((input) => input.kind === 'sample')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    expect(logged.filter((input) => input.kind === 'sample')).toEqual([expect.objectContaining({ seconds: 10 })]);
  });

  it('logs no sample after the link ends, even one whose stats were still being read', async () => {
    const link = new Source(stats());
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    let release: (value: Stats) => void = () => undefined;
    vi.spyOn(link, 'getStats').mockImplementationOnce(() => new Promise<Stats>((resolve) => (release = resolve)));
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    logger.ended({ identity: MAYA, seconds: 5 }, link);
    release(stats({ received: 10 }));
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS * 2);
    expect(logged.map((input) => input.kind)).toEqual(['connect', 'candidates', 'end']);
  });

  it('skips a tick while the last reading is still in flight, so windows never overlap', async () => {
    const link = new Source(stats());
    await logger.connected({ identity: MAYA, role: 'offer', ms: 500 }, link);
    let release: (value: Stats) => void = () => undefined;
    const read = vi.spyOn(link, 'getStats').mockImplementationOnce(() => new Promise<Stats>((resolve) => (release = resolve)));
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS * 2);
    expect(read).toHaveBeenCalledTimes(1);
    release(stats({ received: 10 }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LOG_SAMPLE_MS);
    const samples = logged.filter((input) => input.kind === 'sample');
    expect(samples.map((input) => input.seconds)).toEqual([10, 5]);
  });
});
