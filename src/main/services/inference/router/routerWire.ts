/**
 * What the inference router and its callers agree on over HTTP: the session header, the session
 * keys of one-off requests and the router's own error type. A module of its own, with no imports,
 * so tests that mock the router still get the real values.
 */

/**
 * The header Hermes sends with its session affinity key (`providers.<name>.session_affinity_header`),
 * spelled as Hermes's config writes it. Header names are case-insensitive.
 */
export const ROUTER_SESSION_HEADER_NAME = 'X-Boundary-Session';
/** The same header as Node's `req.headers` keys it (lowercased). */
export const ROUTER_SESSION_HEADER = ROUTER_SESSION_HEADER_NAME.toLowerCase();
/** Session keys `askChatModelOnce` sends; each is served the chain `routeOnce` set for it. */
export const ONCE_SESSION_PREFIX = 'once-';
/** `error.type` on the router's own error bodies, whose message names no secret. */
export const ROUTER_ERROR_TYPE = 'boundary_router_error';
