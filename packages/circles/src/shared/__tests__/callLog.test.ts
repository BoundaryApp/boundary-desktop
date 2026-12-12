import { describe, expect, it } from 'vitest';
import { ADDRESS_CLASSES, cleanCallLog } from '../calls/callLog';

describe('cleanCallLog', () => {
  it('keeps the known fields of a connect, rounded', () => {
    expect(
      cleanCallLog({
        kind: 'connect',
        s: '0123abcd',
        peer: 'ff2e6bbf',
        role: 'offer',
        path: 'tunnel',
        localType: 'host',
        remoteType: 'host',
        ms: 812.345,
        rttMs: 67.89,
        extra: 'dropped',
      })
    ).toEqual({
      ev: 'call.connect',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', role: 'offer', path: 'tunnel', localType: 'host', remoteType: 'host', ms: 812.3, rttMs: 67.9 },
    });
  });

  it('keeps the known fields of an end', () => {
    expect(
      cleanCallLog({ kind: 'end', s: '0123abcd', peer: 'ff2e6bbf', path: 'direct', seconds: 95, pathSwitches: 1, lossInPct: 0.25, kbpsIn: 410.04, kbpsOut: 398, freezes: 2 })
    ).toEqual({
      ev: 'call.end',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', path: 'direct', seconds: 95, pathSwitches: 1, lossInPct: 0.3, kbpsIn: 410, kbpsOut: 398, freezes: 2 },
    });
  });

  it('drops wrong values but keeps the rest', () => {
    expect(cleanCallLog({ kind: 'end', s: '0123abcd', peer: 'ff2e6bbf', path: 'sideways', seconds: -1, lossInPct: Number.NaN, freezes: '3' })).toEqual({
      ev: 'call.end',
      fields: { s: '0123abcd', peer: 'ff2e6bbf' },
    });
  });

  it('refuses an event without a kind, session or peer', () => {
    expect(cleanCallLog({ kind: 'ring', s: '0123abcd', peer: 'ff2e6bbf' })).toBeNull();
    expect(cleanCallLog({ kind: 'end', s: 'not hex!', peer: 'ff2e6bbf' })).toBeNull();
    expect(cleanCallLog({ kind: 'end', s: '0123abcd', peer: 'ff2e6bbf00' })).toBeNull();
    expect(cleanCallLog(null)).toBeNull();
  });

  const SHAPE = {
    localClass: 'v6-link-local',
    remoteClass: 'v4-private',
    protocol: 'udp',
    localNetwork: 'wifi',
    localVpn: 'no',
  };
  const CANDIDATES = { localClasses: 'v4-private,v6-link-local', pairs: 3, pairsSucceeded: 2 };

  it('keeps the path shape of a connect, and leaves the candidate counts to their own line', () => {
    expect(cleanCallLog({ kind: 'connect', s: '0123abcd', peer: 'ff2e6bbf', role: 'offer', ...SHAPE, ...CANDIDATES })).toEqual({
      ev: 'call.connect',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', role: 'offer', ...SHAPE },
    });
  });

  it('keeps the local classes and pair counts of a candidates line', () => {
    expect(cleanCallLog({ kind: 'candidates', s: '0123abcd', peer: 'ff2e6bbf', ...CANDIDATES, ...SHAPE })).toEqual({
      ev: 'call.candidates',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', ...CANDIDATES },
    });
    expect(cleanCallLog({ kind: 'candidates', s: '0123abcd', peer: 'ff2e6bbf', localClasses: 'v4-private,10.0.0.1', pairs: 2 })).toEqual({
      ev: 'call.candidates',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', pairs: 2 },
    });
  });

  it('keeps every event’s longest line under the test-run probe’s 500-character cut', () => {
    const big = 123_456_789.9;
    // A sample covers about 5 s, so no count or rate in it reaches six digits.
    const window = 99_999.9;
    const word = (list: readonly string[]) => list.reduce((a, b) => (b.length > a.length ? b : a));
    const inputs = [
      { kind: 'connect', role: 'answer', path: 'direct', localType: 'prflx', remoteType: 'srflx', localClass: 'v4-link-local', remoteClass: 'v6-link-local', protocol: 'udp', localNetwork: 'bluetooth', localVpn: 'yes', ms: big, rttMs: big },
      {
        kind: 'candidates',
        localClasses: ADDRESS_CLASSES.join(','),
        localHosts: Array.from({ length: 5 }, () => 'bluetooth/v4-link-local:9').join(','),
        sharedV4Prefix: 'yes',
        pairs: big,
        pairsSucceeded: big,
      },
      { kind: 'sample', limitation: 'bandwidth', pair: '0a1b2c3d', ...Object.fromEntries(['seconds', 'lossInPct', 'packetsLost', 'kbpsIn', 'freezes', 'nacksSent', 'plisSent', 'fpsIn', 'kbpsOut', 'targetKbps', 'retransmitted', 'remoteLossPct', 'remoteRttMs'].map((k) => [k, window])) },
      { kind: 'path-switch', localType: 'prflx', remoteType: 'prflx', localClass: 'v4-link-local', remoteClass: 'v6-link-local', protocol: 'udp', localNetwork: 'bluetooth', pair: '0a1b2c3d' },
      { kind: 'end', path: 'direct', ...Object.fromEntries(['seconds', 'pathSwitches', 'lossInPct', 'rttMs', 'kbpsIn', 'kbpsOut', 'freezes'].map((k) => [k, big])) },
    ];
    expect(word(ADDRESS_CLASSES)).toBe('v4-link-local');
    for (const input of inputs) {
      const event = cleanCallLog({ s: '0123abcd', peer: 'ff2e6bbf', ...input });
      expect(event, input.kind).not.toBeNull();
      // diag's envelope: time, ms since start, a run id of base-36 time and pid, the source and the event.
      const line = JSON.stringify({ t: '2026-11-24T12:34:56.789Z', ms: 9_999_999_999, ...event!.fields, run: 'mietbr2x-9999999', src: 'main', ev: event!.ev });
      expect(line.length, input.kind).toBeLessThanOrEqual(480);
    }
  });

  it('keeps the fields of a sample, rounded', () => {
    const sample = {
      seconds: 5.0004,
      lossInPct: 20.04,
      packetsLost: 100,
      kbpsIn: 999.96,
      freezes: 2,
      nacksSent: 7,
      plisSent: 2,
      fpsIn: 23.97,
      kbpsOut: 400,
      limitation: 'bandwidth',
      targetKbps: 600,
      retransmitted: 12,
      remoteLossPct: 25,
      remoteRttMs: 4.04,
      pair: '0a1b2c3d',
    };
    expect(cleanCallLog({ kind: 'sample', s: '0123abcd', peer: 'ff2e6bbf', ...sample, localClass: 'v4-private' })).toEqual({
      ev: 'call.sample',
      fields: {
        s: '0123abcd',
        peer: 'ff2e6bbf',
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
        pair: '0a1b2c3d',
      },
    });
  });

  it('keeps the new path of a path switch', () => {
    expect(
      cleanCallLog({ kind: 'path-switch', s: '0123abcd', peer: 'ff2e6bbf', localClass: 'v4-private', remoteClass: 'v4-private', protocol: 'udp', pair: '0a1b2c3d', lossInPct: 3 })
    ).toEqual({
      ev: 'call.path-switch',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', localClass: 'v4-private', remoteClass: 'v4-private', protocol: 'udp', pair: '0a1b2c3d' },
    });
  });

  it('keeps a path switch’s candidate types and adapter', () => {
    expect(
      cleanCallLog({ kind: 'path-switch', s: '0123abcd', peer: 'ff2e6bbf', localType: 'host', remoteType: 'prflx', localNetwork: 'ethernet', localVpn: 'no' })
    ).toEqual({
      ev: 'call.path-switch',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', localType: 'host', remoteType: 'prflx', localNetwork: 'ethernet' },
    });
  });

  it('keeps a candidates line’s host list only when every part is a known adapter and class', () => {
    const line = (localHosts: string, sharedV4Prefix?: unknown) =>
      cleanCallLog({ kind: 'candidates', s: '0123abcd', peer: 'ff2e6bbf', localHosts, sharedV4Prefix })?.fields;
    expect(line('ethernet/v4-private:1,wifi/v4-private:1', 'yes')).toEqual({
      s: '0123abcd',
      peer: 'ff2e6bbf',
      localHosts: 'ethernet/v4-private:1,wifi/v4-private:1',
      sharedV4Prefix: 'yes',
    });
    for (const bad of ['en0/v4-private:1', 'wifi/192.168.1.2:1', 'wifi/v4-private', 'wifi/v4-private:10', 'wifi/v4-private:0', Array(6).fill('wifi/v4-private:1').join(',')]) {
      expect(line(bad, true), bad).toEqual({ s: '0123abcd', peer: 'ff2e6bbf' });
    }
  });

  it('drops addresses, interface names, raw ids and unknown words', () => {
    const bad = {
      localClass: '192.168.1.2',
      remoteClass: 'host.local',
      localNetwork: 'en0',
      localVpn: true,
      protocol: 'quic',
    };
    expect(cleanCallLog({ kind: 'connect', s: '0123abcd', peer: 'ff2e6bbf', ...bad })).toEqual({ ev: 'call.connect', fields: { s: '0123abcd', peer: 'ff2e6bbf' } });
    expect(cleanCallLog({ kind: 'sample', s: '0123abcd', peer: 'ff2e6bbf', pair: 'RTCIceCandidatePair_x', limitation: 'gpu' })).toEqual({
      ev: 'call.sample',
      fields: { s: '0123abcd', peer: 'ff2e6bbf' },
    });
    expect(cleanCallLog({ kind: 'path-switch', s: '0123abcd', peer: 'ff2e6bbf', ...bad, pair: '192.168.1.2' })).toEqual({
      ev: 'call.path-switch',
      fields: { s: '0123abcd', peer: 'ff2e6bbf' },
    });
  });

  it('keeps an end to its existing fields', () => {
    expect(cleanCallLog({ kind: 'end', s: '0123abcd', peer: 'ff2e6bbf', path: 'direct', seconds: 9, ...SHAPE, ...CANDIDATES, packetsLost: 4, pair: '0a1b2c3d' })).toEqual({
      ev: 'call.end',
      fields: { s: '0123abcd', peer: 'ff2e6bbf', path: 'direct', seconds: 9 },
    });
  });
});
