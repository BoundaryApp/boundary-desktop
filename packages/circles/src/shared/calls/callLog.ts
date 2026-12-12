/**
 * What the call service writes to the Circles diagnostics log: one `call.connect` when a
 * connection connects and a `call.candidates` with what ICE had to choose from, a `call.sample` every few seconds while it's connected, a
 * `call.path-switch` (with candidate types and this device's adapter) when ICE moves it to another
 * candidate pair, and one `call.end` when a
 * connected one ends. Metadata only, with no addresses, ports, interface names, hostnames or room
 * names: short session and identity prefixes, the path, candidate types and address classes, a
 * short hash of the pair, and numbers.
 */

const SHORT = /^[0-9a-f]{8}$/;
const PATHS = ['direct', 'tunnel'] as const;
const ROLES = ['offer', 'answer'] as const;
const CANDIDATES = ['host', 'srflx', 'prflx', 'relay'] as const;
/** Address classes a candidate can have; the renderer's `AddressClass` is this list's type. */
export const ADDRESS_CLASSES = [
  'v4-private',
  'v4-shared',
  'v4-public',
  'v4-link-local',
  'v6-link-local',
  'v6-ula',
  'v6-global',
  'loopback',
  'mdns',
  'unknown',
] as const;
const PROTOCOLS = ['udp', 'tcp'] as const;
/** Chromium's network adapter types, as candidate stats report them. */
const NETWORKS = ['ethernet', 'wifi', 'cellular', 'vpn', 'loopback', 'unknown', 'wimax', 'bluetooth'] as const;
const YES_NO = ['yes', 'no'] as const;
const LIMITATIONS = ['none', 'bandwidth', 'cpu', 'other'] as const;
const CONNECT_NUMBERS = ['ms', 'rttMs'] as const;
const CANDIDATE_NUMBERS = ['pairs', 'pairsSucceeded'] as const;
const END_NUMBERS = ['seconds', 'pathSwitches', 'lossInPct', 'rttMs', 'kbpsIn', 'kbpsOut', 'freezes'] as const;
const SAMPLE_NUMBERS = [
  'seconds',
  'lossInPct',
  'packetsLost',
  'kbpsIn',
  'freezes',
  'nacksSent',
  'plisSent',
  'fpsIn',
  'kbpsOut',
  'targetKbps',
  'retransmitted',
  'remoteLossPct',
  'remoteRttMs',
] as const;

type AddressClassWord = (typeof ADDRESS_CLASSES)[number];

export interface CallLogInput {
  kind: 'connect' | 'candidates' | 'end' | 'sample' | 'path-switch';
  /** This device's session, first 8 hex characters. */
  s: string;
  /** The other person's identity, first 8 hex characters. */
  peer: string;
  role?: (typeof ROLES)[number];
  path?: (typeof PATHS)[number];
  localType?: (typeof CANDIDATES)[number];
  remoteType?: (typeof CANDIDATES)[number];
  localClass?: AddressClassWord;
  remoteClass?: AddressClassWord;
  protocol?: (typeof PROTOCOLS)[number];
  localNetwork?: string;
  localVpn?: (typeof YES_NO)[number];
  /** Every local candidate's address class, comma-joined. */
  localClasses?: string;
  /** This device's host candidates as `network/class:count`, comma-joined. */
  localHosts?: string;
  /** Whether host candidates on two adapters share an IPv4 /24 prefix. */
  sharedV4Prefix?: (typeof YES_NO)[number];
  pairs?: number;
  pairsSucceeded?: number;
  ms?: number;
  rttMs?: number;
  seconds?: number;
  pathSwitches?: number;
  lossInPct?: number;
  packetsLost?: number;
  kbpsIn?: number;
  kbpsOut?: number;
  freezes?: number;
  nacksSent?: number;
  plisSent?: number;
  fpsIn?: number;
  limitation?: (typeof LIMITATIONS)[number];
  targetKbps?: number;
  retransmitted?: number;
  remoteLossPct?: number;
  remoteRttMs?: number;
  /** A hash of the selected pair's stats id, 8 hex characters. */
  pair?: string;
}

type CallLogEvent = 'call.connect' | 'call.candidates' | 'call.end' | 'call.sample' | 'call.path-switch';

const EVENTS: Record<CallLogInput['kind'], CallLogEvent> = {
  connect: 'call.connect',
  candidates: 'call.candidates',
  end: 'call.end',
  sample: 'call.sample',
  'path-switch': 'call.path-switch',
};

const round = (value: number) => Math.round(value * 10) / 10;

/** At most this many `network/class:count` parts, so the candidates line stays under the probe's cut. */
const MAX_LOCAL_HOSTS = 5;

function cleanLocalHosts(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.split(',');
  if (parts.length > MAX_LOCAL_HOSTS) return undefined;
  const ok = parts.every((part) => {
    const match = /^([a-z]+)\/([a-z0-9-]+):[1-9]$/.exec(part);
    return (
      match !== null &&
      (NETWORKS as readonly string[]).includes(match[1]) &&
      (ADDRESS_CLASSES as readonly string[]).includes(match[2])
    );
  });
  return ok ? value : undefined;
}

/** The event name and its fields, or null when the input isn't a call log event. */
export function cleanCallLog(input: unknown): { ev: CallLogEvent; fields: Record<string, string | number> } | null {
  const raw = input as Record<string, unknown> | null;
  if (typeof raw !== 'object' || raw === null) return null;
  if (typeof raw.kind !== 'string' || !Object.hasOwn(EVENTS, raw.kind)) return null;
  if (typeof raw.s !== 'string' || !SHORT.test(raw.s) || typeof raw.peer !== 'string' || !SHORT.test(raw.peer)) return null;
  const kind = raw.kind as CallLogInput['kind'];
  const fields: Record<string, string | number> = { s: raw.s, peer: raw.peer };
  const word = (key: string, allowed: readonly string[]) => {
    if (typeof raw[key] === 'string' && allowed.includes(raw[key] as string)) fields[key] = raw[key] as string;
  };
  const number = (key: string) => {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) fields[key] = round(value);
  };
  const shape = () => {
    word('localClass', ADDRESS_CLASSES);
    word('remoteClass', ADDRESS_CLASSES);
    word('protocol', PROTOCOLS);
  };
  const pair = () => {
    if (typeof raw.pair === 'string' && SHORT.test(raw.pair)) fields.pair = raw.pair;
  };
  if (kind === 'connect') {
    word('role', ROLES);
    word('path', PATHS);
    word('localType', CANDIDATES);
    word('remoteType', CANDIDATES);
    shape();
    word('localNetwork', NETWORKS);
    word('localVpn', YES_NO);
    CONNECT_NUMBERS.forEach(number);
  } else if (kind === 'candidates') {
    // Its own line, so the connect line stays well under the 500 characters a test-run probe keeps.
    const classes = raw.localClasses;
    if (typeof classes === 'string' && classes.split(',').every((part) => (ADDRESS_CLASSES as readonly string[]).includes(part))) {
      fields.localClasses = classes;
    }
    const hosts = cleanLocalHosts(raw.localHosts);
    if (hosts !== undefined) fields.localHosts = hosts;
    word('sharedV4Prefix', YES_NO);
    CANDIDATE_NUMBERS.forEach(number);
  } else if (kind === 'sample') {
    SAMPLE_NUMBERS.forEach(number);
    word('limitation', LIMITATIONS);
    pair();
  } else if (kind === 'path-switch') {
    word('localType', CANDIDATES);
    word('remoteType', CANDIDATES);
    shape();
    word('localNetwork', NETWORKS);
    pair();
  } else {
    word('path', PATHS);
    END_NUMBERS.forEach(number);
  }
  return { ev: EVENTS[kind], fields };
}
