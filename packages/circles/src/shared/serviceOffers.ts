/**
 * A provider's offer of a service to a Circle (ADR 0048 §2): one `member`-scope Circle record per
 * offered service, in the `services` app, keyed by the service's id. Every member can read it and
 * keeps it after leaving, so it carries no grants and no keys. Records come from other members'
 * devices, so readers check each value with `parseServiceOffer`.
 */

/** The Circle record app that holds offers. */
export const SERVICES_APP = 'services';

/** What a grant lets a member do: look things up, or also change records. */
export type ShareLevel = 'read' | 'write';

/**
 * The add-on a shared service is an instance of, by its short id (`twenty`, `actual`, `vikunja`):
 * any add-on whose stack manifest has a `share` block (ADR 0076).
 */
export type ServiceKind = string;

/** An add-on short id as the stack writes it, at most 64 characters. */
const KIND_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** A service id: `<add-on>.<instance slug>` (ADR 0072 §1). */
export const serviceIdOf = (kind: ServiceKind, slug: string): string => `${kind}.${slug}`;

/**
 * Whose key a member's calls use (ADR 0072 §3): keys minted for that member, or the instance's
 * own keys, so Twenty shows every member's changes under the provider's key.
 */
export type ServiceCredential = 'member' | 'instance';

/** The service id of this Mac's own Twenty, the workspace the stack runs (slug `main`). */
export const LOCAL_TWENTY_SERVICE = 'twenty.main';

/** A Twenty workspace's service id: `twenty.<slug>` (ADR 0072 §1). */
export const twentyServiceId = (slug: string): string => `twenty.${slug}`;

/** The workspace slug in a Twenty service id, or null when `service` isn't one. */
export function twentySlugOf(service: string): string | null {
  return service.startsWith('twenty.') && service.length > 'twenty.'.length ? service.slice('twenty.'.length) : null;
}

/** An Actual budget's service id: `actual.<slug>` (ADR 0072 §1). */
export const actualServiceId = (slug: string): string => serviceIdOf('actual', slug);

/** The add-on and instance slug a service id names, or null when it isn't `<add-on>.<slug>`. */
export function serviceKindOf(service: string): { kind: ServiceKind; slug: string } | null {
  const dot = service.indexOf('.');
  if (dot < 1 || dot === service.length - 1) return null;
  const kind = service.slice(0, dot);
  return KIND_RE.test(kind) ? { kind, slug: service.slice(dot + 1) } : null;
}

/**
 * The credential this build uses for a service (ADR 0072 §3): member keys for this Mac's own
 * Twenty, and for a hosted workspace that `mintsMemberKeys` says Boundary can mint keys in (the
 * provider gave it the owner's sign-in); the instance's own keys for any other hosted workspace.
 */
export const serviceCredential = (
  service: string,
  mintsMemberKeys: (service: string) => boolean = () => false
): ServiceCredential => (service === LOCAL_TWENTY_SERVICE || mintsMemberKeys(service) ? 'member' : 'instance');

/** A method a provider's gateway may pass on (the stack's `share.forward.methods`). */
export type ServiceMethod = 'POST' | 'GET' | 'DELETE';

/**
 * What a provider's gateway passes on to an instance: the add-on manifest's `share.forward`
 * (stack v0.3.20). `path` is empty or a path from `/` under the instance's MCP endpoint, `query`
 * the parameter names kept, and `headers` the header names passed each way, in lower case.
 */
export interface ServiceForward {
  methods: ServiceMethod[];
  path: string;
  query: string[];
  headers: { request: string[]; response: string[] };
}

/** Twenty's `share.forward`, used when a provider's stack doesn't say and for offers without rules. */
export const TWENTY_FORWARD: ServiceForward = {
  methods: ['POST'],
  path: '',
  query: ['mode'],
  headers: { request: [], response: [] },
};

const METHODS: readonly string[] = ['POST', 'GET', 'DELETE'];
const PATH_RE = /^\/[A-Za-z0-9._~\-/]*$/;
const QUERY_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const MAX_NAMES = 16;
/**
 * Headers the gateway and listener set themselves or that belong to one connection. A rule that
 * names one is ignored for that name, so the member's key or a cookie never crosses.
 */
const RESERVED_HEADERS = new Set([
  'accept',
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'keep-alive',
  'origin',
  'proxy-authorization',
  'set-cookie',
  'te',
  'transfer-encoding',
  'upgrade',
]);

/** Whether the gateway or listener sets header `name` itself, so no rule may pass it. */
export const isReservedHeader = (name: string): boolean => RESERVED_HEADERS.has(name.toLowerCase());

function headerNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_NAMES) return null;
  if (!value.every((name) => typeof name === 'string' && HEADER_NAME_RE.test(name))) return null;
  return [...new Set((value as string[]).map((name) => name.toLowerCase()))].filter((name) => !isReservedHeader(name));
}

/**
 * Forward rules in the shape the stack writes them, or null when they aren't valid by the
 * stack's own manifest checks (`methods` includes `POST`, no `..` path segment).
 */
export function parseServiceForward(value: unknown): ServiceForward | null {
  const forward = value as Partial<Record<keyof ServiceForward, unknown>> | null;
  if (typeof forward !== 'object' || forward === null || Array.isArray(forward)) return null;
  const { methods, path, query, headers } = forward;
  if (!Array.isArray(methods) || !methods.includes('POST')) return null;
  if (!methods.every((method) => typeof method === 'string' && METHODS.includes(method))) return null;
  if (new Set(methods).size !== methods.length) return null;
  if (typeof path !== 'string') return null;
  if (path !== '' && (!PATH_RE.test(path) || path.split('/').includes('..'))) return null;
  if (!Array.isArray(query) || query.length > MAX_NAMES) return null;
  if (!query.every((name) => typeof name === 'string' && QUERY_NAME_RE.test(name))) return null;
  const sides = headers as { request?: unknown; response?: unknown } | null;
  if (typeof sides !== 'object' || sides === null) return null;
  const request = headerNames(sides.request);
  const response = headerNames(sides.response);
  if (!request || !response) return null;
  return { methods: methods as ServiceMethod[], path, query: [...query] as string[], headers: { request, response } };
}

export interface ServiceOfferRecord {
  kind: ServiceKind;
  /** What members see, such as the workspace's name. */
  name: string;
  /** The levels the provider grants in this Circle: `['read']` or `['read', 'write']`. */
  levels: ShareLevel[];
  /** False while the provider has paused sharing; members see it but calls are refused. */
  available: boolean;
  /** The provider keeps their Mac awake for it (ADR 0048 §8). */
  away: boolean;
  /** Whose key members' calls use. Offers written before ADR 0072 leave it out: member keys. */
  credential?: ServiceCredential;
  /**
   * What the provider's gateway passes on, so a member's listener accepts the same methods and
   * headers. Offers without it, and offers from builds before it, mean `TWENTY_FORWARD`.
   */
  forward?: ServiceForward;
}

const MAX_NAME = 100;

/**
 * The offer in a record's value, or null when it isn't one. An offer of any add-on is kept; the
 * member's side decides whether it can use that add-on.
 */
export function parseServiceOffer(value: unknown): ServiceOfferRecord | null {
  const offer = value as Partial<ServiceOfferRecord> | null;
  if (typeof offer !== 'object' || offer === null || Array.isArray(offer)) return null;
  if (typeof offer.kind !== 'string' || !KIND_RE.test(offer.kind)) return null;
  if (typeof offer.name !== 'string') return null;
  const name = offer.name.trim();
  if (!name || name.length > MAX_NAME) return null;
  if (!Array.isArray(offer.levels)) return null;
  const levels: ShareLevel[] = offer.levels.includes('write') ? ['read', 'write'] : ['read'];
  if (!offer.levels.includes('read')) return null;
  if (offer.levels.some((level) => level !== 'read' && level !== 'write')) return null;
  if (typeof offer.available !== 'boolean' || typeof offer.away !== 'boolean') return null;
  const credential: ServiceCredential = offer.credential === 'instance' ? 'instance' : 'member';
  // Rules that don't parse are left out rather than refusing the offer: the member's listener then
  // passes POST only, and the provider's gateway still checks every call against its own.
  const forward = offer.forward === undefined ? null : parseServiceForward(offer.forward);
  return {
    kind: offer.kind,
    name,
    levels,
    available: offer.available,
    away: offer.away,
    credential,
    ...(forward ? { forward } : {}),
  };
}
