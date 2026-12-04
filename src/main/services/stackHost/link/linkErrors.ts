/** Why a link to a stack listener could not be opened. */
export type LinkFailureReason = 'listener_not_found' | 'listener_unreachable' | 'listener_refused';

export class StackLinkError extends Error {
  constructor(
    readonly reason: LinkFailureReason,
    /** The DHT error code (or `LINK_PROCESS_EXITED` / `TIMEOUT`) behind the reason. */
    readonly code: string
  ) {
    super(`Stack link failed: ${reason} (${code})`);
    this.name = 'StackLinkError';
  }
}

const REASONS: Record<string, LinkFailureReason> = {
  PEER_NOT_FOUND: 'listener_not_found',
  PEER_CONNECTION_FAILED: 'listener_refused',
};

/** Every code not in the table, `TIMEOUT` included, is `listener_unreachable`. */
export function linkFailureReason(code: string): LinkFailureReason {
  return REASONS[code] ?? 'listener_unreachable';
}

/** This computer's link key can't be opened (no keychain, or the stored key won't decrypt). */
export class StackLinkKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StackLinkKeyError';
  }
}
