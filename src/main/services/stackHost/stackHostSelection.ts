import { errorText } from '../../../shared/utils/errorText';
import { sshLocationLabel, type SshStackHostLocation } from '../../../shared/types/stackHostLocation';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { Duplex } from 'node:stream';
import type { HostKeyCheck, SshConnection, SshSignIn, SshTarget } from './sshConnection';
import { SshStackHostError, type SshStackHost, type SshStackHostDeps, type SshStackHostErrorCode } from './sshStackHost';
import { StackLinkError, StackLinkKeyError, type LinkFailureReason } from './link/linkErrors';
import { readInstalledStack, type InstalledStack } from './sshStackInstall';
import { expandHome } from '../../expandHome';
import { STACK_LISTENER_STATUS_COMMAND } from '../../../shared/stackListenerCommand';
import type { PortForwards } from './sshPortForwards';
import type { ReverseForwards } from './sshReverseForwards';

/** Why an SSH stack location gave no host. */
export type SshStackSelectionFailure =
  /** The key reference can't be used: no agent socket, or the key file can't be read. */
  | 'key_unavailable'
  /** No fingerprint is stored yet; `fingerprint` is the one the host offered, for the user to confirm. */
  | 'host_key_unconfirmed'
  /** The host offered another key than the stored fingerprint. */
  | 'host_key_changed'
  /** The SSH connection failed: unreachable, refused, or dropped before signing in. */
  | 'connect_failed'
  /** The host refused every sign-in method (ssh2's `client-authentication` error level). */
  | 'auth_failed'
  /** The stack folder is missing or empty. */
  | 'needs_install'
  /** The stack is another version than the pin; `found` says which. */
  | 'needs_upgrade'
  /** The stack folder holds files that aren't a stack install or checkout. */
  | 'not_a_stack'
  /** Connected at the pin, but the stack host refused (`hostError` has its code). */
  | 'host_failed'
  /** No listener answers to the stored key. */
  | 'listener_not_found'
  /** The listener was found but no direct path opened to it. */
  | 'listener_unreachable'
  /** The listener didn't let this computer in. */
  | 'listener_refused';

export type SshStackSelection =
  | { ok: true; host: SshStackHost }
  | {
      ok: false;
      reason: SshStackSelectionFailure;
      message: string;
      /** For `host_key_unconfirmed` and `host_key_changed`: the host's key fingerprint. */
      fingerprint?: string;
      /** What the stack folder holds, once SFTP could read it. */
      installed?: InstalledStack;
      /** For `needs_upgrade`: the version on the host, when known. */
      found?: string;
      /** For `host_failed`: the stack host's error code. */
      hostError?: SshStackHostErrorCode;
    };

export interface SshStackSelectionDeps {
  connect(target: SshTarget, checkHostKey: HostKeyCheck): Promise<SshConnection>;
  readKeyFile(file: string): Promise<string>;
  /** The SSH agent to use for `{ kind: 'agent' }`, or undefined when there is none. */
  agentSocket(): string | undefined;
  createHost(deps: SshStackHostDeps): Promise<SshStackHost>;
  /** Opens a link (a HyperDHT stream) to the stack listener with this public key. */
  openLink(listenerKey: string): Promise<Duplex>;
  /** This machine's home folder, for a key path that is `~` or starts with `~/`. */
  homeDir: string;
  /** The stack version this build needs. */
  version: string;
}


/** ssh2 gives a refused sign-in the error level `client-authentication` (lib/client.js). */
const isAuthFailure = (error: unknown) => (error as { level?: unknown } | null)?.level === 'client-authentication';

type ConnectFailure =
  | { reason: 'host_key_unconfirmed' | 'host_key_changed'; fingerprint: string }
  | { reason: 'auth_failed' | 'connect_failed' };

/**
 * Why a connect to `location` threw `error`. `offered` is the fingerprint its host key check was
 * given, or null when the connect failed before the host offered a key. A key that matches the
 * confirmed one isn't the cause, so the error itself decides then.
 */
export function classifyConnectFailure(
  error: unknown,
  offered: string | null,
  location: Pick<SshStackHostLocation, 'hostKeyFingerprint'>
): ConnectFailure {
  if (offered !== null && offered !== location.hostKeyFingerprint) {
    return { reason: location.hostKeyFingerprint ? 'host_key_changed' : 'host_key_unconfirmed', fingerprint: offered };
  }
  return { reason: isAuthFailure(error) ? 'auth_failed' : 'connect_failed' };
}

/** Connects to `target`; when that throws, the link under it (a `sock`) is destroyed before the error goes on. */
export async function connectTarget(
  target: SshTarget,
  checkHostKey: HostKeyCheck,
  deps: Pick<SshStackSelectionDeps, 'connect'>
): Promise<SshConnection> {
  try {
    return await deps.connect(target, checkHostKey);
  } catch (error) {
    if ('sock' in target) target.sock.destroy();
    throw error;
  }
}

const linkMessages: Record<LinkFailureReason, (label: string) => string> = {
  listener_not_found: () =>
    `No listener answers to that key. The listener isn't running on that computer, or the key is wrong. On a Mac it runs only while someone is logged in. Run ${STACK_LISTENER_STATUS_COMMAND} there.`,
  listener_unreachable: (label) =>
    `Found the listener for ${label}, but couldn't open a direct path to it. If ${STACK_LISTENER_STATUS_COMMAND} there shows NAT type randomized, connect this computer from another network.`,
  listener_refused: (label) =>
    `The listener for ${label} didn't let this computer in. Allow this computer there with the command below. If you already have, run ${STACK_LISTENER_STATUS_COMMAND} there to check that the listener is running.`,
};

/**
 * The SSH target for a location: signed in through the agent or with the key file read now, and
 * reached at its host and port, or, for a `via` location, over a link opened to its listener. An
 * error says why the key reference or the link can't be used.
 */
export async function sshTargetFor(
  location: SshStackHostLocation,
  deps: Pick<SshStackSelectionDeps, 'agentSocket' | 'readKeyFile' | 'homeDir' | 'openLink'>
): Promise<{ target: SshTarget } | { error: string; reason: SshStackSelectionFailure }> {
  const label = sshLocationLabel(location);
  const signIn: SshSignIn = { username: location.user };
  if (location.key.kind === 'agent') {
    const agent = deps.agentSocket();
    if (!agent) return { error: `No SSH agent is running on this computer to sign in to ${label}.`, reason: 'key_unavailable' };
    signIn.agent = agent;
  } else {
    const keyPath = expandHome(location.key.path, deps.homeDir);
    try {
      signIn.privateKey = await deps.readKeyFile(keyPath);
    } catch (error) {
      return { error: `Can't read the SSH key ${keyPath}: ${errorText(error)}`, reason: 'key_unavailable' };
    }
  }
  if (!location.via) return { target: { ...signIn, host: location.host, port: location.port ?? 22 } };
  try {
    return { target: { ...signIn, sock: await deps.openLink(location.via.listenerKey) } };
  } catch (error) {
    if (error instanceof StackLinkError) return { error: linkMessages[error.reason](label), reason: error.reason };
    if (error instanceof StackLinkKeyError) return { error: error.message, reason: 'key_unavailable' };
    throw error;
  }
}

/**
 * Connects to the stack an SSH location names and returns it as a stack host (remote stack
 * plan, phase 4d). The host key must match the stored fingerprint. Before creating the host it
 * reads the installed version with `readInstalledStack`: a missing stack or one at another
 * version is reported as needing an install or upgrade, never installed from here, since
 * `createSshStackHost` refuses anything but the pin. Closes the connection on every failure.
 */
export async function connectSshStackLocation(
  location: SshStackHostLocation,
  deps: SshStackSelectionDeps,
  /**
   * `forwards` and `reverse`: a dropped host's, so a reconnect keeps the same local ports and asks
   * for the same remote ones.
   */
  options: { forwards?: PortForwards; reverse?: ReverseForwards } = {}
): Promise<SshStackSelection> {
  const label = sshLocationLabel(location);
  const where = `${label}:${location.stackFolder}`;

  const signIn = await sshTargetFor(location, deps);
  if ('error' in signIn) return { ok: false, reason: signIn.reason, message: signIn.error };
  const { target } = signIn;

  let offered: string | null = null;
  let connection: SshConnection;
  try {
    connection = await connectTarget(target, (fingerprint) => {
      offered = fingerprint;
      return !!location.hostKeyFingerprint && fingerprint === location.hostKeyFingerprint;
    }, deps);
  } catch (error) {
    const failure = classifyConnectFailure(error, offered, location);
    if (failure.reason === 'host_key_unconfirmed') {
      return {
        ok: false,
        ...failure,
        message: `${label}'s host key (${failure.fingerprint}) hasn't been confirmed yet.`,
      };
    }
    if (failure.reason === 'host_key_changed') {
      return {
        ok: false,
        ...failure,
        message: `${label} offered host key ${failure.fingerprint}, not the confirmed ${location.hostKeyFingerprint}. It may have been reinstalled, or something is in the way.`,
      };
    }
    return {
      ok: false,
      reason: failure.reason,
      message: `Can't connect to ${label}: ${errorText(error)}`,
    };
  }

  let installed: InstalledStack;
  try {
    installed = await readInstalledStack(connection.sftp, location.stackFolder);
  } catch (error) {
    connection.close();
    return { ok: false, reason: 'connect_failed', message: `Can't read ${where}: ${errorText(error)}` };
  }
  const refuse = (selection: Extract<SshStackSelection, { ok: false }>): SshStackSelection => {
    connection.close();
    return selection;
  };
  switch (installed.kind) {
    case 'none':
      return refuse({
        ok: false,
        reason: 'needs_install',
        message: `There is no agent stack at ${where}. Install ${deps.version} there.`,
        installed,
      });
    case 'other':
      return refuse({
        ok: false,
        reason: 'not_a_stack',
        message: `${where} holds files that aren't an agent stack. Choose an empty or missing folder, or the stack's own.`,
        installed,
      });
    case 'release':
      if (installed.version !== deps.version) {
        return refuse({
          ok: false,
          reason: 'needs_upgrade',
          message: `The agent stack at ${where} is ${installed.version || 'an unknown version'}, but this ${APP_NAME} needs ${deps.version}. Upgrade it.`,
          installed,
          found: installed.version,
        });
      }
      break;
    case 'checkout':
      // A git checkout has no `.stack-version`; its status command reports the version below.
      break;
  }

  try {
    const host = await deps.createHost({
      connection,
      stackRoot: location.stackFolder,
      hostLabel: label,
      version: deps.version,
      ...(options.forwards ? { forwards: options.forwards } : {}),
      ...(options.reverse ? { reverse: options.reverse } : {}),
    });
    return { ok: true, host };
  } catch (error) {
    // createSshStackHost closes the connection when it fails.
    if (error instanceof SshStackHostError && error.code === 'version_mismatch') {
      return {
        ok: false,
        reason: 'needs_upgrade',
        message:
          installed.kind === 'checkout'
            ? `${error.message} The stack there is a git checkout; update it with git.`
            : error.message,
        installed,
        found: error.found,
      };
    }
    return {
      ok: false,
      reason: 'host_failed',
      message: errorText(error),
      installed,
      ...(error instanceof SshStackHostError ? { hostError: error.code } : {}),
    };
  }
}
