/**
 * Readers for WebRTC stats reports, shared by live calls (the peer and the call log) and the call
 * transport check. Pure functions of a report, so editing the check can't break a call.
 */
import type { ADDRESS_CLASSES, CallCheckMedia, CallCheckResult } from '@boundary/circles/shared';
import { isOneOf } from '../../../../shared/utils/isOneOf';

/**
 * This Mac's tunnel endpoint as a remote candidate. Its priority is below any real candidate's,
 * so ICE uses it only when no direct pair works.
 */
export function tunnelCandidate(port: number, sdpMid: string | null): RTCIceCandidateInit {
  return { candidate: `candidate:tunnel 1 udp 1000 127.0.0.1 ${port} typ host`, sdpMid, sdpMLineIndex: 0 };
}

export type StatsList = Array<Record<string, unknown> & { id: string; type: string }>;

function statsList(report: RTCStatsReport | StatsList): StatsList {
  return Array.isArray(report) ? report : ([...report.values()] as StatsList);
}

type CandidateType = NonNullable<CallCheckResult['localType']>;

/**
 * The selected pair's candidate types and round trip, and the audio delay, from one stats report.
 * With `tunnelPort`, also whether the pair runs through the tunnel endpoint.
 */
export function readConnectStats(report: RTCStatsReport | StatsList, tunnelPort?: number): Partial<CallCheckResult> {
  const stats = statsList(report);
  const byId = new Map(stats.map((entry) => [entry.id, entry]));
  const pair = selectedPair(stats, byId);
  const out: Partial<CallCheckResult> = {};
  if (pair) {
    const local = byId.get(String(pair.localCandidateId));
    const remote = byId.get(String(pair.remoteCandidateId));
    if (local?.candidateType) out.localType = local.candidateType as CandidateType;
    if (remote?.candidateType) out.remoteType = remote.candidateType as CandidateType;
    if (typeof pair.currentRoundTripTime === 'number') out.rttMs = pair.currentRoundTripTime * 1000;
    if (tunnelPort !== undefined && remote) {
      out.path = remote.address === '127.0.0.1' && remote.port === tunnelPort ? 'tunnel' : 'direct';
    }
  }
  const audio = stats.find((entry) => entry.type === 'inbound-rtp' && entry.kind === 'audio');
  const emitted = Number(audio?.jitterBufferEmittedCount ?? 0);
  if (audio && emitted > 0 && out.rttMs !== undefined) {
    out.audioDelayMs = out.rttMs / 2 + (Number(audio.jitterBufferDelay) / emitted) * 1000;
  }
  return out;
}

/**
 * The selected candidate pair: the one the transport names, else a nominated pair that succeeded.
 * Undefined when the report has neither.
 */
function selectedPair(stats: StatsList, byId: Map<string, StatsList[number]>): StatsList[number] | undefined {
  const transport = stats.find((entry) => entry.type === 'transport');
  return (
    (transport?.selectedCandidatePairId ? byId.get(String(transport.selectedCandidatePairId)) : undefined) ??
    stats.find((entry) => entry.type === 'candidate-pair' && entry.nominated === true && entry.state === 'succeeded')
  );
}

/** The selected candidate pair's id, to notice the connection switching paths. */
export function selectedPairId(report: RTCStatsReport | StatsList): string | null {
  const stats = statsList(report);
  const transport = stats.find((entry) => entry.type === 'transport');
  if (transport?.selectedCandidatePairId) return String(transport.selectedCandidatePairId);
  const nominated = stats.find((entry) => entry.type === 'candidate-pair' && entry.nominated === true && entry.state === 'succeeded');
  return nominated ? nominated.id : null;
}

/**
 * How much a counter grew between two reports, summed over the entries of `type` (and `kind`) in
 * `after`. Each entry counts against its own earlier reading by id: one new in the window counts
 * from 0, and one whose counter went backwards (a stream replaced mid-window) counts as 0, so a
 * replaced stream can't show as negative.
 */
function deltaOf(before: StatsList, after: StatsList): (type: string, field: string, kind?: string) => number {
  const earlier = new Map(before.map((entry) => [entry.id, entry]));
  const count = (entry: StatsList[number] | undefined, field: string) => (typeof entry?.[field] === 'number' ? (entry[field] as number) : 0);
  return (type, field, kind) =>
    after
      .filter((entry) => entry.type === type && (kind === undefined || entry.kind === kind))
      .reduce((sum, entry) => sum + Math.max(0, count(entry, field) - count(earlier.get(entry.id), field)), 0);
}

/**
 * What kind of address a candidate has. The class is logged; the address never is. The list
 * lives in the call log's allowlist, so the two can't drift.
 */
export type AddressClass = (typeof ADDRESS_CLASSES)[number];

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function classifyAddress(address: unknown): AddressClass {
  if (typeof address !== 'string' || address === '') return 'unknown';
  const lower = address.toLowerCase();
  if (lower.endsWith('.local')) return 'mdns';
  // An IPv4 address carried in IPv6 (::ffff:a.b.c.d) is classed by the IPv4 address.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (mapped) return classifyAddress(mapped[1]);
  const v4 = IPV4.exec(lower);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if ([a, b, c, d].some((part) => part > 255)) return 'unknown';
    if (a === 127) return 'loopback';
    if (a === 169 && b === 254) return 'v4-link-local';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'v4-private';
    // Carrier-grade NAT space, which overlay VPNs such as Tailscale also use.
    if (a === 100 && b >= 64 && b <= 127) return 'v4-shared';
    return 'v4-public';
  }
  if (!lower.includes(':')) return 'unknown';
  const v6 = lower.split('%')[0];
  if (!/^[0-9a-f:.]+$/.test(v6)) return 'unknown';
  if (v6 === '::1') return 'loopback';
  if (v6 === '::') return 'unknown';
  const first = parseInt(v6.split(':')[0] || '0', 16);
  if ((first & 0xffc0) === 0xfe80) return 'v6-link-local';
  if ((first & 0xfe00) === 0xfc00) return 'v6-ula';
  return 'v6-global';
}

/**
 * The selected path's shape: each side's address class, the protocol, and the local candidate's
 * network type and VPN flag where Chromium reports them (non-standard fields), plus how many
 * pairs ICE tried. No addresses, ports or ids.
 */
export interface PathShape {
  localClass?: AddressClass;
  remoteClass?: AddressClass;
  protocol?: 'udp' | 'tcp';
  localNetwork?: string;
  localVpn?: boolean;
  pairs: number;
  pairsSucceeded: number;
  /** Every local candidate's class, sorted and without repeats. */
  localClasses: AddressClass[];
  /**
   * This Mac's host candidates as `network/class:count`, IPv4 first, at most five and counts up
   * to 9, so a Mac on Wi-Fi and a cable shows both adapters even when they have the same class.
   */
  localHosts: string[];
  /**
   * Whether two host candidates on different adapters share the first three octets of an IPv4
   * address (likely the same subnet). Undefined unless IPv4 host candidates sit on two adapters.
   */
  sharedV4Prefix?: boolean;
}

/** The call log keeps at most this many host entries (`MAX_LOCAL_HOSTS` in its cleaner). */
const MAX_LOCAL_HOSTS = 5;

/** A local candidate's adapter as Chromium reports it (non-standard fields), else undefined. */
function networkOf(candidate: StatsList[number]): string | undefined {
  const network = typeof candidate.networkAdapterType === 'string' ? candidate.networkAdapterType : candidate.networkType;
  return typeof network === 'string' ? network : undefined;
}

/** The host candidates by adapter and class, and whether two adapters share an IPv4 prefix. */
function readLocalHosts(stats: StatsList): Pick<PathShape, 'localHosts' | 'sharedV4Prefix'> {
  const hosts = stats.filter((entry) => entry.type === 'local-candidate' && entry.candidateType === 'host');
  const counts = new Map<string, number>();
  const prefixes = new Map<string, Set<string>>();
  const v4Networks = new Set<string>();
  for (const host of hosts) {
    const network = networkOf(host) ?? 'unknown';
    const addressClass = classifyAddress(host.address);
    const key = `${network}/${addressClass}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const v4 = typeof host.address === 'string' ? IPV4.exec(host.address) : null;
    if (v4) {
      const prefix = v4.slice(1, 4).join('.');
      v4Networks.add(network);
      prefixes.set(prefix, (prefixes.get(prefix) ?? new Set()).add(network));
    }
  }
  const v4First = (key: string) => (key.includes('/v4-') ? 0 : 1);
  const out: Pick<PathShape, 'localHosts' | 'sharedV4Prefix'> = {
    localHosts: [...counts.keys()]
      .sort((a, b) => v4First(a) - v4First(b) || a.localeCompare(b))
      .slice(0, MAX_LOCAL_HOSTS)
      .map((key) => `${key}:${Math.min(9, counts.get(key) ?? 0)}`),
  };
  if (v4Networks.size > 1) out.sharedV4Prefix = [...prefixes.values()].some((networks) => networks.size > 1);
  return out;
}

export function readPathShape(report: RTCStatsReport | StatsList): PathShape {
  const stats = statsList(report);
  const byId = new Map(stats.map((entry) => [entry.id, entry]));
  const pairs = stats.filter((entry) => entry.type === 'candidate-pair');
  const shape: PathShape = {
    pairs: pairs.length,
    pairsSucceeded: pairs.filter((entry) => entry.state === 'succeeded').length,
    localClasses: [
      ...new Set(stats.filter((entry) => entry.type === 'local-candidate').map((entry) => classifyAddress(entry.address))),
    ].sort(),
    ...readLocalHosts(stats),
  };
  const pair = selectedPair(stats, byId);
  const local = pair ? byId.get(String(pair.localCandidateId)) : undefined;
  const remote = pair ? byId.get(String(pair.remoteCandidateId)) : undefined;
  if (local) {
    shape.localClass = classifyAddress(local.address);
    if (local.protocol === 'udp' || local.protocol === 'tcp') shape.protocol = local.protocol;
    const network = networkOf(local);
    if (network !== undefined) shape.localNetwork = network;
    if (typeof local.vpn === 'boolean') shape.localVpn = local.vpn;
  }
  if (remote) {
    shape.remoteClass = classifyAddress(remote.address);
    if (shape.protocol === undefined && (remote.protocol === 'udp' || remote.protocol === 'tcp')) shape.protocol = remote.protocol;
  }
  return shape;
}

/** 8 hex characters of an FNV-1a hash of a stats id, so a log can tell pairs apart without the id. */
export function pairTag(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Loss, jitter, bitrates and video trouble over a window between two stats reports. */
export function readMediaStats(
  before: RTCStatsReport | StatsList,
  after: RTCStatsReport | StatsList,
  seconds: number
): CallCheckMedia {
  const b = statsList(after);
  const delta = deltaOf(statsList(before), b);
  const out: CallCheckMedia = {};
  const received = delta('inbound-rtp', 'packetsReceived');
  const lost = delta('inbound-rtp', 'packetsLost');
  if (received + lost > 0) out.lossInPct = (lost / (received + lost)) * 100;
  const audio = b.find((entry) => entry.type === 'inbound-rtp' && entry.kind === 'audio');
  if (typeof audio?.jitter === 'number') out.jitterMs = audio.jitter * 1000;
  if (seconds > 0) {
    out.kbpsOut = (delta('transport', 'bytesSent') * 8) / 1000 / seconds;
    out.kbpsIn = (delta('transport', 'bytesReceived') * 8) / 1000 / seconds;
  }
  const pairId = selectedPairId(b);
  const pair = pairId ? b.find((entry) => entry.id === pairId) : undefined;
  if (typeof pair?.availableOutgoingBitrate === 'number') out.availableKbps = pair.availableOutgoingBitrate / 1000;
  if (b.some((entry) => entry.type === 'inbound-rtp' && entry.kind === 'video')) {
    out.framesDropped = delta('inbound-rtp', 'framesDropped', 'video');
    out.freezes = delta('inbound-rtp', 'freezeCount', 'video');
    out.freezeMs = delta('inbound-rtp', 'totalFreezesDuration', 'video') * 1000;
    out.plis = delta('inbound-rtp', 'pliCount', 'video');
  }
  out.nacks = delta('inbound-rtp', 'nackCount');
  const samples = delta('inbound-rtp', 'totalSamplesReceived', 'audio');
  if (samples > 0) out.concealedPct = (delta('inbound-rtp', 'concealedSamples', 'audio') / samples) * 100;
  return out;
}

/**
 * One window of a live call, for the `call.sample` log line. Incoming: loss, bitrate, freezes and
 * the repair requests this side sent. Outgoing: bitrate, what limits the sender, and the loss and
 * round trip the far end reports. Counters that went backwards (a stream replaced mid-window)
 * count as 0.
 */
export interface CallSample {
  seconds: number;
  lossInPct?: number;
  packetsLost: number;
  kbpsIn: number;
  freezes?: number;
  nacksSent: number;
  plisSent: number;
  fpsIn?: number;
  kbpsOut: number;
  limitation?: 'none' | 'bandwidth' | 'cpu' | 'other';
  targetKbps?: number;
  retransmitted: number;
  remoteLossPct?: number;
  remoteRttMs?: number;
  /** `pairTag` of the selected pair at the end of the window. */
  pair?: string;
}

const LIMITATIONS = ['none', 'bandwidth', 'cpu'] as const;

export function readSample(before: RTCStatsReport | StatsList, after: RTCStatsReport | StatsList, seconds: number): CallSample {
  const b = statsList(after);
  const delta = deltaOf(statsList(before), b);
  const rate = (bytes: number) => (seconds > 0 ? (bytes * 8) / 1000 / seconds : 0);

  const received = delta('inbound-rtp', 'packetsReceived');
  const lost = delta('inbound-rtp', 'packetsLost');
  const out: CallSample = {
    seconds,
    packetsLost: lost,
    kbpsIn: rate(delta('transport', 'bytesReceived')),
    nacksSent: delta('inbound-rtp', 'nackCount'),
    plisSent: delta('inbound-rtp', 'pliCount', 'video'),
    kbpsOut: rate(delta('transport', 'bytesSent')),
    retransmitted: delta('outbound-rtp', 'retransmittedPacketsSent'),
  };
  if (received + lost > 0) out.lossInPct = (lost / (received + lost)) * 100;
  const video = b.find((entry) => entry.type === 'inbound-rtp' && entry.kind === 'video');
  if (video) {
    out.freezes = delta('inbound-rtp', 'freezeCount', 'video');
    if (typeof video.framesPerSecond === 'number') out.fpsIn = video.framesPerSecond;
  }

  const sender =
    b.find((entry) => entry.type === 'outbound-rtp' && entry.kind === 'video') ??
    b.find((entry) => entry.type === 'outbound-rtp' && entry.kind === 'audio');
  if (sender) {
    const reason = sender.qualityLimitationReason;
    if (typeof reason === 'string') {
      out.limitation = isOneOf(LIMITATIONS, reason) ? reason : 'other';
    }
    if (typeof sender.targetBitrate === 'number') out.targetKbps = sender.targetBitrate / 1000;
    const remote =
      b.find((entry) => entry.type === 'remote-inbound-rtp' && entry.localId === sender.id) ??
      b.find((entry) => entry.type === 'remote-inbound-rtp' && entry.kind === sender.kind);
    if (typeof remote?.fractionLost === 'number') out.remoteLossPct = remote.fractionLost * 100;
    if (typeof remote?.roundTripTime === 'number') out.remoteRttMs = remote.roundTripTime * 1000;
  }
  const pairId = selectedPairId(b);
  if (pairId) out.pair = pairTag(pairId);
  return out;
}

/** Frames a second sent and received over a window, and why sending was held back. */
export function readLoadStats(
  before: RTCStatsReport | StatsList,
  after: RTCStatsReport | StatsList,
  seconds: number
): Partial<CallCheckResult> {
  const b = statsList(after);
  const delta = deltaOf(statsList(before), b);
  const outbound = b.find((entry) => entry.type === 'outbound-rtp' && entry.kind === 'video');
  const reason = String(outbound?.qualityLimitationReason ?? 'none');
  return {
    sentFps: delta('outbound-rtp', 'framesEncoded', 'video') / seconds,
    receivedFps: delta('inbound-rtp', 'framesDecoded', 'video') / seconds,
    limitedBy: (['none', 'cpu', 'bandwidth'].includes(reason) ? reason : 'other') as CallCheckResult['limitedBy'],
  };
}

/**
 * What ICE had to work with and what it tried: candidates on each side by type, pairs by
 * outcome, and its connectivity checks. Zero checks answered means no packet came back on any path.
 */
export function readIceStats(report: RTCStatsReport | StatsList): Partial<CallCheckResult> {
  const stats = statsList(report);
  const count = (type: string, candidateType: string) =>
    stats.filter((entry) => entry.type === type && entry.candidateType === candidateType).length;
  const pairs = stats.filter((entry) => entry.type === 'candidate-pair');
  const sum = (field: string) => pairs.reduce((total, pair) => total + Number(pair[field] ?? 0), 0);
  return {
    localHost: count('local-candidate', 'host'),
    localSrflx: count('local-candidate', 'srflx'),
    localRelay: count('local-candidate', 'relay'),
    remoteHost: count('remote-candidate', 'host'),
    remoteSrflx: count('remote-candidate', 'srflx'),
    remotePrflx: count('remote-candidate', 'prflx'),
    pairs: pairs.length,
    pairsSucceeded: pairs.filter((pair) => pair.state === 'succeeded').length,
    pairsFailed: pairs.filter((pair) => pair.state === 'failed').length,
    checksSent: sum('requestsSent'),
    checksAnswered: sum('responsesReceived'),
    checksReceived: sum('requestsReceived'),
  };
}
