import { describe, expect, it } from 'vitest';
import { classifyAddress, pairTag, readPathShape, readSample, type StatsList } from '../callStats';

describe('classifyAddress', () => {
  it.each([
    ['192.168.1.4', 'v4-private'],
    ['10.0.0.2', 'v4-private'],
    ['172.20.1.1', 'v4-private'],
    ['100.72.0.1', 'v4-shared'],
    ['100.128.0.1', 'v4-public'],
    ['8.8.8.8', 'v4-public'],
    ['172.32.0.1', 'v4-public'],
    ['169.254.3.3', 'v4-link-local'],
    ['fe80::1', 'v6-link-local'],
    ['FE80::1%en0', 'v6-link-local'],
    ['fd12::1', 'v6-ula'],
    ['fc00::1', 'v6-ula'],
    ['2001:db8::1', 'v6-global'],
    ['127.0.0.1', 'loopback'],
    ['::1', 'loopback'],
    ['0b3c1d2e-aaaa-bbbb-cccc-111122223333.local', 'mdns'],
    ['::ffff:192.168.1.2', 'v4-private'],
    ['::FFFF:8.8.8.8', 'v4-public'],
    ['::ffff:169.254.1.1', 'v4-link-local'],
  ])('%s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  it.each([[undefined], [''], [42], ['not an address'], ['999.1.1.1'], ['::'], ['::ffff:999.1.1.1']])('%s is unknown', (address) => {
    expect(classifyAddress(address)).toBe('unknown');
  });
});

describe('readPathShape', () => {
  it('reads the selected pair’s address classes, protocol, network and pair counts', () => {
    const report: StatsList = [
      { id: 't', type: 'transport', selectedCandidatePairId: 'p1' },
      { id: 'p1', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l1', remoteCandidateId: 'r1' },
      { id: 'p2', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l2', remoteCandidateId: 'r1' },
      { id: 'p3', type: 'candidate-pair', state: 'failed', localCandidateId: 'l2', remoteCandidateId: 'r1' },
      { id: 'l1', type: 'local-candidate', address: 'fe80::1', protocol: 'udp', networkType: 'wifi', vpn: false },
      { id: 'l2', type: 'local-candidate', address: '192.168.1.4', protocol: 'udp' },
      { id: 'r1', type: 'remote-candidate', address: '192.168.1.9', protocol: 'udp' },
    ];
    expect(readPathShape(report)).toEqual({
      localClass: 'v6-link-local',
      remoteClass: 'v4-private',
      protocol: 'udp',
      localNetwork: 'wifi',
      localVpn: false,
      pairs: 3,
      pairsSucceeded: 2,
      localClasses: ['v4-private', 'v6-link-local'],
      localHosts: [],
    });
  });

  it('prefers networkAdapterType over networkType', () => {
    const report: StatsList = [
      { id: 't', type: 'transport', selectedCandidatePairId: 'p1' },
      { id: 'p1', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l1', remoteCandidateId: 'r1' },
      { id: 'l1', type: 'local-candidate', address: '10.0.0.2', networkAdapterType: 'ethernet', networkType: 'wifi' },
    ];
    expect(readPathShape(report).localNetwork).toBe('ethernet');
  });

  it('omits the class fields when the pair’s candidates are missing', () => {
    const report: StatsList = [
      { id: 't', type: 'transport', selectedCandidatePairId: 'p1' },
      { id: 'p1', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'gone', remoteCandidateId: 'gone-too' },
    ];
    expect(readPathShape(report)).toEqual({ pairs: 1, pairsSucceeded: 1, localClasses: [], localHosts: [] });
  });

  it('counts host candidates per adapter and class, and notices two adapters on one IPv4 prefix', () => {
    const host = (id: string, address: string, networkAdapterType?: string) => ({
      id,
      type: 'local-candidate',
      candidateType: 'host',
      address,
      ...(networkAdapterType ? { networkAdapterType } : {}),
    });
    const both: StatsList = [
      host('e4', '192.168.1.20', 'ethernet'),
      host('e6', 'fd00::20', 'ethernet'),
      host('w4', '192.168.1.21', 'wifi'),
      host('x', '10.0.0.5'),
      { id: 's', type: 'local-candidate', candidateType: 'srflx', address: '203.0.113.9', networkAdapterType: 'wifi' },
    ];
    expect(readPathShape(both)).toMatchObject({
      localHosts: ['ethernet/v4-private:1', 'unknown/v4-private:1', 'wifi/v4-private:1', 'ethernet/v6-ula:1'],
      sharedV4Prefix: true,
    });
    const apart: StatsList = [host('e4', '192.168.1.20', 'ethernet'), host('w4', '192.168.7.21', 'wifi')];
    expect(readPathShape(apart).sharedV4Prefix).toBe(false);
    const one: StatsList = [host('w4', '192.168.1.21', 'wifi'), host('w6', 'fd00::21', 'wifi')];
    expect(readPathShape(one).sharedV4Prefix).toBeUndefined();
    expect(JSON.stringify(readPathShape(both))).not.toMatch(/192\.168|fd00|203\.0/);
  });

  it('never returns an address', () => {
    const report: StatsList = [
      { id: 't', type: 'transport', selectedCandidatePairId: 'p1' },
      { id: 'p1', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l1', remoteCandidateId: 'r1' },
      { id: 'l1', type: 'local-candidate', address: '0b3c1d2e-aaaa-bbbb-cccc-111122223333.local', protocol: 'udp' },
      { id: 'r1', type: 'remote-candidate', address: '203.0.113.9', protocol: 'tcp' },
    ];
    const shape = readPathShape(report);
    expect(shape).toMatchObject({ localClass: 'mdns', remoteClass: 'v4-public', protocol: 'udp' });
    expect(JSON.stringify(shape)).not.toMatch(/\.local|203\.0/);
  });
});

describe('pairTag', () => {
  it('is 8 hex characters, stable, and differs for a different id', () => {
    const tag = pairTag('RTCIceCandidatePair_abc');
    expect(tag).toMatch(/^[0-9a-f]{8}$/);
    expect(pairTag('RTCIceCandidatePair_abc')).toBe(tag);
    expect(pairTag('RTCIceCandidatePair_abd')).not.toBe(tag);
    expect(pairTag('')).toMatch(/^[0-9a-f]{8}$/);
  });
});

/** Two reports 5 s apart, with optional overrides for the later one's counters. */
function windowPair(after: Partial<Record<'received' | 'lost' | 'bytesIn' | 'limitation', unknown>> = {}) {
  const report = (v: {
    received: number;
    lost: number;
    freezes: number;
    nacks: number;
    plis: number;
    bytesIn: number;
    bytesOut: number;
    retransmitted: number;
    limitation?: unknown;
    fps?: number;
  }): StatsList => [
    { id: 't', type: 'transport', selectedCandidatePairId: 'RTCIceCandidatePair_x', bytesReceived: v.bytesIn, bytesSent: v.bytesOut },
    { id: 'RTCIceCandidatePair_x', type: 'candidate-pair', state: 'succeeded' },
    {
      id: 'in-v',
      type: 'inbound-rtp',
      kind: 'video',
      packetsReceived: v.received,
      packetsLost: v.lost,
      freezeCount: v.freezes,
      nackCount: v.nacks,
      pliCount: v.plis,
      ...(v.fps === undefined ? {} : { framesPerSecond: v.fps }),
    },
    {
      id: 'out-v',
      type: 'outbound-rtp',
      kind: 'video',
      targetBitrate: 600_000,
      retransmittedPacketsSent: v.retransmitted,
      ...(v.limitation === undefined ? {} : { qualityLimitationReason: v.limitation }),
    },
    { id: 'rin-v', type: 'remote-inbound-rtp', kind: 'video', localId: 'out-v', fractionLost: 0.25, roundTripTime: 0.004 },
  ];
  const before = report({ received: 1000, lost: 10, freezes: 1, nacks: 0, plis: 0, bytesIn: 0, bytesOut: 0, retransmitted: 0, limitation: 'bandwidth' });
  const later = report({
    received: (after.received as number) ?? 1400,
    lost: (after.lost as number) ?? 110,
    freezes: 3,
    nacks: 7,
    plis: 2,
    bytesIn: (after.bytesIn as number) ?? 625_000,
    bytesOut: 250_000,
    retransmitted: 12,
    limitation: 'limitation' in after ? after.limitation : 'bandwidth',
    fps: 24,
  });
  return { before, later };
}

describe('readSample', () => {
  it('reads both directions over the window', () => {
    const { before, later } = windowPair();
    expect(readSample(before, later, 5)).toEqual({
      seconds: 5,
      lossInPct: 20,
      packetsLost: 100,
      kbpsIn: 1000,
      freezes: 2,
      nacksSent: 7,
      plisSent: 2,
      fpsIn: 24,
      kbpsOut: 400,
      limitation: 'bandwidth',
      targetKbps: 600,
      retransmitted: 12,
      remoteLossPct: 25,
      remoteRttMs: 4,
      pair: pairTag('RTCIceCandidatePair_x'),
    });
  });

  it('clamps counters that went backwards at 0', () => {
    const { later } = windowPair();
    const { later: reset } = windowPair({ received: 50, lost: 0, bytesIn: 1000 });
    const sample = readSample(later, reset, 5);
    for (const [key, value] of Object.entries(sample)) {
      if (typeof value === 'number') expect(value, key).toBeGreaterThanOrEqual(0);
    }
    expect(sample.packetsLost).toBe(0);
    expect(sample.kbpsIn).toBe(0);
  });

  it('measures each stream against its own earlier reading, so a replaced stream isn’t counted as loss', () => {
    const before: StatsList = [
      { id: 'in-old', type: 'inbound-rtp', kind: 'video', packetsReceived: 10_000, packetsLost: 5 },
      { id: 'in-a', type: 'inbound-rtp', kind: 'audio', packetsReceived: 2_000, packetsLost: 0 },
    ];
    const after: StatsList = [
      { id: 'in-new', type: 'inbound-rtp', kind: 'video', packetsReceived: 400, packetsLost: 6 },
      { id: 'in-a', type: 'inbound-rtp', kind: 'audio', packetsReceived: 2_250, packetsLost: 0 },
    ];
    const sample = readSample(before, after, 5);
    expect(sample.packetsLost).toBe(6);
    expect(sample.lossInPct).toBeCloseTo((6 / 656) * 100, 5);
  });

  it.each([
    ['none', 'none'],
    ['cpu', 'cpu'],
    ['other', 'other'],
    ['something-new', 'other'],
  ])('maps limitation %s to %s', (reason, expected) => {
    const { before, later } = windowPair({ limitation: reason });
    expect(readSample(before, later, 5).limitation).toBe(expected);
  });

  it('leaves limitation out when the sender doesn’t report one', () => {
    const { before, later } = windowPair({ limitation: undefined });
    expect(readSample(before, later, 5)).not.toHaveProperty('limitation');
  });

  it('reads an empty window without throwing', () => {
    expect(readSample([], [], 0)).toEqual({ seconds: 0, packetsLost: 0, kbpsIn: 0, nacksSent: 0, plisSent: 0, kbpsOut: 0, retransmitted: 0 });
  });
});
