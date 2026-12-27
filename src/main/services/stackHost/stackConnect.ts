import { errorText } from '../../../shared/utils/errorText';
import type { SshStackHostLocation } from '../../../shared/types/stackHostLocation';
import { defaultSelectionDeps } from './activeStack';
import type { SshConnection } from './sshConnection';
import {
  connectTarget,
  isAuthFailure,
  sshTargetFor,
  type SshStackSelectionDeps,
  type SshStackSelectionFailure,
} from './stackHostSelection';

/** A connect that failed, with the reason a stack selection would give, for {@link stopsReconnecting}. */
export class StackConnectError extends Error {
  constructor(
    readonly reason: SshStackSelectionFailure,
    message: string
  ) {
    super(message);
    this.name = 'StackConnectError';
  }
}

/**
 * Connects with the location's confirmed host key, refusing any other. Rejects with
 * {@link StackConnectError}. @internal Exported for tests, which pass their own deps.
 */
export async function connectConfirmed(
  location: SshStackHostLocation,
  selection: SshStackSelectionDeps = defaultSelectionDeps()
): Promise<SshConnection> {
  const signIn = await sshTargetFor(location, selection);
  if ('error' in signIn) throw new StackConnectError(signIn.reason, signIn.error);
  let offered: string | null = null;
  try {
    return await connectTarget(
      signIn.target,
      (fingerprint) => {
        offered = fingerprint;
        return fingerprint === location.hostKeyFingerprint;
      },
      selection
    );
  } catch (error) {
    const message = errorText(error);
    if (offered !== null && offered !== location.hostKeyFingerprint) {
      throw new StackConnectError(location.hostKeyFingerprint ? 'host_key_changed' : 'host_key_unconfirmed', message);
    }
    throw new StackConnectError(isAuthFailure(error) ? 'auth_failed' : 'connect_failed', message);
  }
}
