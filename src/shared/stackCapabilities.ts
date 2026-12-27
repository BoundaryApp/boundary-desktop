import { APP_NAME } from './buildIdentity';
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
  engineControl: `Your agent runs on another computer, so ${APP_NAME} doesn't start or size its container engine.`,
};

/** The one feature below that exists only where Boundary runs on macOS. */
export const MAC_CALENDARS_FEATURE = 'calendars on this Mac';

/**
 * The features each capability gives, as a user names them, for text that lists what a stack on
 * another computer can't do yet (an SSH host has none of the four). Capabilities users don't see
 * as features list none. Keep in step with the capability table in the remote stack plan.
 */
export const STACK_CAPABILITY_FEATURES: Record<StackCapability, readonly string[]> = {
  hostFolders: ['shared folders', 'coding folders'],
  hostCallbacks: [MAC_CALENDARS_FEATURE, 'the agent browser'],
  provision: [],
  engineControl: [],
};

/**
 * The container engine a stack host runs on, from `host.engine_kind` in `scripts/status.sh --json`
 * (CR 0047 R2, stack v0.3.20, decided by `scripts/lib/engine.sh`). A stack before v0.3.20 prints
 * none, which reads as `unknown`, as does an engine that didn't answer.
 */
export const STACK_ENGINE_KINDS = [
  'docker-desktop',
  'docker-engine',
  'podman-machine',
  'podman-rootful',
  'podman-rootless',
  'unknown',
] as const;

export type StackEngineKind = (typeof STACK_ENGINE_KINDS)[number];

/**
 * Why callbacks from an SSH stack host are off (remote stack plan, phase 6b).
 * `containers_cannot_reach` carries the host's engine, so the message can say what to do on it.
 * `held_elsewhere` comes with the callback holder (6f).
 */
type CallbackOff =
  | { state: 'off'; reason: 'remote_forwarding_refused' | 'held_elsewhere' }
  | { state: 'off'; reason: 'containers_cannot_reach'; engineKind: StackEngineKind };

/**
 * Whether the stack host's containers reach listeners on this computer. `pending` until the
 * probe could run in `hermes`; `on` once a probe's nonce came back through a reverse forward.
 */
export type CallbackState = { state: 'on' } | { state: 'pending' } | CallbackOff;

const CANNOT_REACH = "The agent stack's containers can't reach this computer through the SSH connection.";

/**
 * What to tell a user whose containers can't reach this computer, by engine. The stack checked
 * `engine_kind` live only on Docker Desktop, and the Linux and Podman values against stubs, so
 * the advice for those stays to what CR 0047 records. CR 0047 R1, a stack command that makes
 * loopback ports reachable on Linux engines, is still open, so no text promises it.
 */
const CANNOT_REACH_BY_ENGINE: Record<StackEngineKind, string> = {
  'docker-desktop': `${CANNOT_REACH} Docker Desktop on the stack host usually lets them. Restart Docker Desktop there, then reconnect.`,
  'docker-engine': `${CANNOT_REACH} On Docker Engine, containers can't reach ports on the host's loopback, where SSH opens them, and the stack has no way around that yet.`,
  'podman-machine': `${CANNOT_REACH} A Podman machine usually lets them. Restart the machine on the stack host (podman machine stop, then start), then reconnect.`,
  'podman-rootful': `${CANNOT_REACH} On rootful Podman on Linux, containers may not reach ports on the host's loopback, where SSH opens them, and the stack has no way around that yet.`,
  'podman-rootless': `${CANNOT_REACH} On rootless Podman, whether containers reach the host's loopback depends on its network mode, and the stack doesn't set that up yet.`,
  unknown: `${CANNOT_REACH} The stack didn't say which container engine it runs on.`,
};

/** Why callbacks are off, as one sentence or two for a user. */
export function callbackOffText(state: CallbackOff): string {
  switch (state.reason) {
    case 'remote_forwarding_refused':
      return "The stack host's SSH server refuses forwards back to this computer (AllowTcpForwarding or PermitListen in its sshd_config).";
    case 'held_elsewhere':
      return 'Another computer holds callbacks for this agent stack.';
    case 'containers_cannot_reach':
      return CANNOT_REACH_BY_ENGINE[state.engineKind];
  }
}
