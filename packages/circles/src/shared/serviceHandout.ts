/**
 * **Works while I'm offline** (ADR 0072 §7): the peer signals that hand a member the keys minted
 * for them in a hosted workspace, so their agent reaches the workspace directly, and take that
 * back. Peer signals aren't kept, so the provider sends again until the member answers.
 *
 * Payloads come from another member's device and are checked here before use.
 */
import { LOCAL_TWENTY_SERVICE, twentySlugOf, type ShareLevel } from './serviceOffers';

/** Provider to member: the member's own keys and where the workspace is. */
export const SERVICE_KEYS_TOPIC = 'service-keys';
/** Member to provider: the keys, or the withdrawal, arrived. */
export const SERVICE_KEYS_ACK_TOPIC = 'service-keys-ack';
/** Provider to member: stop using the handed-out keys and go through the provider's Mac again. */
export const SERVICE_KEYS_WITHDRAWN_TOPIC = 'service-keys-withdrawn';

/** A key minted for one member, as handed out. */
export interface HandedOutKey {
  id: string;
  token: string;
}

/** `service-keys`: a `write` hand-out carries both keys, so unattended runs keep a read key. */
export interface ServiceKeysPayload {
  service: string;
  level: ShareLevel;
  /** The workspace's MCP endpoint, `https://<host>/mcp`, with no query. */
  url: string;
  read: HandedOutKey;
  write?: HandedOutKey;
}

/** `service-keys-ack`: `read` names the hand-out's read key; `withdrawn` answers a withdrawal. */
export type ServiceKeysAck = { service: string; read: string } | { service: string; withdrawn: true };

/** `service-keys-withdrawn`. */
export interface ServiceKeysWithdrawn {
  service: string;
}

const MAX_KEY_ID = 128;
const MAX_TOKEN = 2048;
const MAX_URL = 512;

/** A hosted workspace's service id: one a hand-out may name. This Mac's Twenty is never handed out. */
const isHostedService = (service: unknown): service is string =>
  typeof service === 'string' && service !== LOCAL_TWENTY_SERVICE && twentySlugOf(service) !== null && service.length <= 64;

const BLOCKED_HOSTS = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i;

/**
 * Where a member's agent may reach a handed-out workspace: an `https` URL on a named host that
 * isn't on this machine or a local network, as `https://<host>[:port]/<path>/mcp`, without a
 * query. Null for anything else, such as an IP address, `localhost` or `host.docker.internal`,
 * so a hand-out can't point a member's agent at their own network.
 */
export function handoutUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_URL) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname;
  if (!host.includes('.') || BLOCKED_HOSTS.test(host)) return null;
  // IPv4 literals end in a digit label; IPv6 literals are bracketed.
  if (/^[\d.]+$/.test(host) || host.startsWith('[')) return null;
  url.search = '';
  url.hash = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '')}/mcp`;
  return url.toString();
}

function parseKey(value: unknown): HandedOutKey | null {
  const key = value as Partial<HandedOutKey> | null;
  if (typeof key !== 'object' || key === null) return null;
  if (typeof key.id !== 'string' || !key.id || key.id.length > MAX_KEY_ID) return null;
  if (typeof key.token !== 'string' || !key.token || key.token.length > MAX_TOKEN || /\s/.test(key.token)) return null;
  return { id: key.id, token: key.token };
}

/** The hand-out in a `service-keys` payload, or null when it isn't one this build takes. */
export function parseServiceKeys(value: unknown): ServiceKeysPayload | null {
  const payload = value as Partial<ServiceKeysPayload> | null;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  if (!isHostedService(payload.service)) return null;
  if (payload.level !== 'read' && payload.level !== 'write') return null;
  const url = handoutUrl(payload.url);
  const read = parseKey(payload.read);
  if (!url || !read) return null;
  if (payload.level === 'read') return { service: payload.service, level: 'read', url, read };
  const write = parseKey(payload.write);
  return write ? { service: payload.service, level: 'write', url, read, write } : null;
}

/** The answer in a `service-keys-ack` payload, or null. */
export function parseServiceKeysAck(value: unknown): ServiceKeysAck | null {
  const payload = value as { service?: unknown; read?: unknown; withdrawn?: unknown } | null;
  if (typeof payload !== 'object' || payload === null || !isHostedService(payload.service)) return null;
  if (payload.withdrawn === true) return { service: payload.service, withdrawn: true };
  if (typeof payload.read === 'string' && payload.read && payload.read.length <= MAX_KEY_ID) {
    return { service: payload.service, read: payload.read };
  }
  return null;
}

/** The withdrawal in a `service-keys-withdrawn` payload, or null. */
export function parseServiceKeysWithdrawn(value: unknown): ServiceKeysWithdrawn | null {
  const payload = value as { service?: unknown } | null;
  if (typeof payload !== 'object' || payload === null || !isHostedService(payload.service)) return null;
  return { service: payload.service };
}
