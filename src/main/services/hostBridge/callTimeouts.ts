/**
 * How long each layer of a host-bridge call waits, innermost first. Each must run out before the
 * next, so the agent hears what happened rather than a timeout from a layer further out
 * (`callTimeouts.test.ts` checks the order). The bridge process bundles this file, so it imports
 * nothing.
 */

/** An approval nobody answers is denied after this. */
export const APPROVAL_TIMEOUT_MS = 120_000;
/** What a `host_run` call may spend in main from arrival to answer. */
export const HOST_CALL_BUDGET_MS = 145_000;
/** How long the bridge process waits for main's answer to a call. */
export const BRIDGE_CALL_TIMEOUT_MS = 150_000;
/** Hermes's own limit on a call to the bridge, written to its `mcp_servers.boundary.timeout`. */
export const HERMES_BRIDGE_CALL_TIMEOUT_S = 180;
