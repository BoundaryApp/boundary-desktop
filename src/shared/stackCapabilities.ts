/** What a stack host can do beyond commands, files and endpoints (ADR 0062 §4). */
export interface StackHostCapabilities {
  /** Bind a folder on this machine into a container. */
  hostFolders: boolean;
  /** Containers reach listeners on this machine (host bridge, router, Circles listeners). */
  hostCallbacks: boolean;
  /** Boundary installs, upgrades and backs up the stack. */
  provision: boolean;
  /** Boundary starts, stops and sizes the container engine. */
  engineControl: boolean;
}

export type StackCapability = keyof StackHostCapabilities;

/** Every capability on, as the local host has them. */
export const ALL_STACK_CAPABILITIES: StackHostCapabilities = {
  hostFolders: true,
  hostCallbacks: true,
  provision: true,
  engineControl: true,
};

/**
 * What an SSH host can do: none of the four until remote stack phase 6 adds reverse forwards.
 * `getStackCapabilities` and `createSshStackHost` both report it.
 */
export const SSH_STACK_CAPABILITIES: StackHostCapabilities = {
  hostFolders: false,
  hostCallbacks: false,
  provision: false,
  engineControl: false,
};

/** What a feature says, where it appears, when its stack host lacks the capability. */
export const STACK_CAPABILITY_MISSING_TEXT: Record<StackCapability, string> = {
  hostFolders: "Your agent runs on another computer, so it can't use folders on this one.",
  hostCallbacks: "Your agent runs on another computer, so it can't reach apps and services on this one.",
  provision: 'Your agent runs on another computer. Install and update it there.',
  engineControl: "Your agent runs on another computer, so Boundary doesn't start or size its container engine.",
};

/**
 * The features each capability gives, as a user names them, for text that lists what a stack on
 * another computer can't do yet (an SSH host has none of the four). Capabilities users don't see
 * as features list none. Keep in step with the capability table in the remote stack plan.
 */
export const STACK_CAPABILITY_FEATURES: Record<StackCapability, readonly string[]> = {
  hostFolders: ['shared folders', 'coding folders'],
  hostCallbacks: ['calendars on this Mac', 'the agent browser'],
  provision: [],
  engineControl: [],
};

/**
 * Why callbacks from an SSH stack host are off (remote stack plan, phase 6b). `held_elsewhere`
 * comes with the callback holder (6f).
 */
type CallbackOffReason = 'remote_forwarding_refused' | 'containers_cannot_reach' | 'held_elsewhere';

/**
 * Whether the stack host's containers reach listeners on this computer. `pending` until the
 * probe could run in `hermes`; `on` once a probe's nonce came back through a reverse forward.
 */
export type CallbackState = { state: 'on' } | { state: 'pending' } | { state: 'off'; reason: CallbackOffReason };
