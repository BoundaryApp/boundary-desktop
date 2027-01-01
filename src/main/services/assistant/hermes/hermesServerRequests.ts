import type {
  HermesChatApprovalEvent,
  HermesChatClarifyRequestEvent,
  HermesChatCredentialRequestEvent,
} from '../../../../shared/types/hermesChat';
import type { GatewayEvent, JsonRpcGatewayClient } from './vendor';
import type { ServerRequest } from './vendor/json-rpc-channel';
import {
  clearParkedApprovals,
  dropCancelledApprovals,
  dropParkedApproval,
  listParkedApprovals,
  parkApprovalRequest,
  REPLAYED_APPROVAL_PREFIX,
  respondToParkedApproval,
} from './hermesApprovals';
import {
  clearParkedCredentialRequests,
  dropParkedCredentialRequest,
  isCredentialRequestKind,
  parkCredentialRequest,
  respondToCredentialRequest,
} from './hermesCredentialRequests';
import {
  CLARIFY_METHOD,
  clearParkedClarifyRequests,
  dropParkedClarifyRequest,
  parkClarifyRequest,
  respondToClarifyRequest,
} from './hermesClarifyRequests';
import type { GatewayConnection } from './hermesGatewayConnection';
import type { SessionIdMap } from './hermesSessionIdMap';
import type { ParkedResponder } from './parkedRequests';

export type ApprovalNotifier = (event: HermesChatApprovalEvent) => void;
/** Returns false when no renderer could be asked. */
export type CredentialRequestNotifier = (event: HermesChatCredentialRequestEvent) => boolean;
/** Returns false when no renderer could be asked. */
export type ClarifyRequestNotifier = (event: HermesChatClarifyRequestEvent) => boolean;

/**
 * Why main cleared an approval card: Hermes cancelled the request (`request-cancel`) or the
 * session's approvals (`cancelled`), the socket dropped (`socket`), or Stop denied it (`stop-deny`).
 */
export type ApprovalClearReason = 'request-cancel' | 'cancelled' | 'socket' | 'stop-deny';
export type ApprovalClearedNotifier = (rpcRequestId: string, reason: ApprovalClearReason) => void;

/** Why an answer to a parked request could not be sent. */
const GATEWAY_DROPPED_MESSAGE =
  'The connection to the assistant stack dropped, so that answer was not sent. Hermes asks again once it reconnects.';

export interface PendingApprovalAnswer {
  sessionId: string;
  approvalRequestId: string;
  choice: string;
  all?: boolean;
}

interface Notifiers {
  approval?: ApprovalNotifier | null;
  approvalCleared?: ApprovalClearedNotifier | null;
  credential?: CredentialRequestNotifier | null;
  credentialCleared?: ((rpcRequestId: string) => void) | null;
  clarify?: ClarifyRequestNotifier | null;
  clarifyCleared?: ((rpcRequestId: string) => void) | null;
}

/** What one kind of request does at each point where the kinds differ. */
interface RequestKindSpec<E extends { rpcRequestId: string; sessionId: string }> {
  handles: (method: string) => boolean;
  /** Null when Boundary can't show the request. */
  park: (request: ServerRequest, respond: ParkedResponder) => E | null;
  /** Answers a request `park` turned down. */
  refuse: (request: ServerRequest) => void;
  /** Tells the windows; false when none could be asked. */
  show: (event: E) => boolean;
  /** Answers a parked request `show` found no window for. */
  skip?: (rpcRequestId: string) => Promise<unknown>;
  /** True when the request was parked. */
  drop: (rpcRequestId: string) => boolean;
  clear: () => E[];
  /** Whether a dropped socket makes the session's approvals worth asking for again. */
  replays: boolean;
  /** Hears of a request that left main because Hermes withdrew it or the socket dropped. */
  cleared?: (rpcRequestId: string, reason: 'request-cancel' | 'socket') => void;
}

interface RequestKind {
  handles: (method: string) => boolean;
  receive: (request: ServerRequest, respond: ParkedResponder) => void;
  withdraw: (rpcRequestId: string) => void;
  /** Adds the sessions to ask again for to `replaySessions`. */
  socketDropped: (replaySessions: Set<string>) => void;
  forgetAll: () => void;
}

function requestKind<E extends { rpcRequestId: string; sessionId: string }>(spec: RequestKindSpec<E>): RequestKind {
  return {
    handles: spec.handles,
    receive: (request, respond) => {
      const event = spec.park(request, respond);
      if (!event) spec.refuse(request);
      else if (!spec.show(event)) void spec.skip?.(event.rpcRequestId);
    },
    withdraw: (rpcRequestId) => {
      if (spec.drop(rpcRequestId)) spec.cleared?.(rpcRequestId, 'request-cancel');
    },
    socketDropped: (replaySessions) => {
      for (const event of spec.clear()) {
        if (spec.replays) replaySessions.add(event.sessionId);
        spec.cleared?.(event.rpcRequestId, 'socket');
      }
    },
    forgetAll: () => {
      spec.clear();
    },
  };
}

interface ServerRequestDeps {
  /** For what must not dial: answering over the socket that asked, and Stop. */
  connection: Pick<GatewayConnection, 'client' | 'isOpen'>;
  /** Dials when the connection is down. */
  ensureConnected: () => Promise<JsonRpcGatewayClient>;
  sessionIds: Pick<SessionIdMap, 'stored'>;
  /** Every session id a running turn goes by. */
  runningSessionIds: () => Iterable<string>;
}

/**
 * The requests Hermes asks the person: approvals, credentials and clarify questions. Parks each
 * one, tells the windows, and clears it when Hermes withdraws it, Stop denies it or the socket
 * that asked drops. Approvals are asked for again (`approval.pending`) once the socket is back.
 */
export class GatewayServerRequests {
  /** Sessions whose parked requests a dropped socket cleared: their approvals are asked for again. */
  private readonly replaySessions = new Set<string>();
  private notifiers: Notifiers = {};

  /** Requests are withdrawn and cleared in this order. */
  private readonly kinds: readonly RequestKind[] = [
    requestKind({
      handles: (method) => method === 'approval',
      park: parkApprovalRequest,
      refuse: (request) => request.fail(-32603, 'invalid approval request'),
      // Counts as shown even with no window: it stays parked, and a window that opens later lists it.
      show: (event) => {
        this.notifiers.approval?.(event);
        return true;
      },
      drop: dropParkedApproval,
      clear: clearParkedApprovals,
      // One Hermes still waits on comes back from `approval.pending` on redial.
      replays: true,
      cleared: (rpcRequestId, reason) => this.notifiers.approvalCleared?.(rpcRequestId, reason),
    }),
    requestKind({
      handles: isCredentialRequestKind,
      park: parkCredentialRequest,
      // Answer "skipped" now rather than leave Hermes waiting.
      refuse: (request) => request.respond({ value: '' }),
      show: (event) => this.notifiers.credential?.(event) ?? false,
      skip: (rpcRequestId) => respondToCredentialRequest({ rpcRequestId }),
      drop: dropParkedCredentialRequest,
      clear: clearParkedCredentialRequests,
      replays: true,
      cleared: (rpcRequestId) => this.notifiers.credentialCleared?.(rpcRequestId),
    }),
    requestKind({
      handles: (method) => method === CLARIFY_METHOD,
      park: parkClarifyRequest,
      refuse: (request) => request.fail(-32602, 'invalid clarify request'),
      show: (event) => this.notifiers.clarify?.(event) ?? false,
      // Skips every question now rather than leave the turn waiting.
      skip: (rpcRequestId) => respondToClarifyRequest({ rpcRequestId }),
      drop: dropParkedClarifyRequest,
      clear: clearParkedClarifyRequests,
      // Hermes sends an unanswered clarify again when the session resumes on the next socket.
      replays: false,
      cleared: (rpcRequestId) => this.notifiers.clarifyCleared?.(rpcRequestId),
    }),
  ];

  constructor(private readonly deps: ServerRequestDeps) {
    // Attached once: the client keeps them across every socket it opens.
    const { client } = deps.connection;
    client.onRequest((request) => this.handleServerRequest(request));
    client.on('request.cancel' as never, (event: GatewayEvent) => {
      const id = (event.payload as { id?: unknown } | undefined)?.id;
      if (typeof id !== 'string') return;
      for (const kind of this.kinds) kind.withdraw(id);
    });
    // Stop (`session.interrupt`) deny-resolves the session's approvals and broadcasts this with
    // their queue ids, which is the only notice that reaches an approval replayed under `pending:`.
    client.on('approval.cancelled' as never, (event: GatewayEvent) => {
      const payload = (event.payload ?? {}) as { session_id?: unknown; stored_session_id?: unknown; request_ids?: unknown };
      const requestIds = Array.isArray(payload.request_ids)
        ? payload.request_ids.filter((id): id is string => typeof id === 'string')
        : [];
      const sessionIds = [payload.session_id, payload.stored_session_id].filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      );
      for (const gone of dropCancelledApprovals(sessionIds, requestIds)) {
        this.notifiers.approvalCleared?.(gone.rpcRequestId, 'cancelled');
      }
    });
  }

  /** `cleared` hears of each approval that left main without an answer from the card, and why. */
  setApprovalNotifier(notifier: ApprovalNotifier | null, cleared: ApprovalClearedNotifier | null = null): void {
    this.notifiers.approval = notifier;
    this.notifiers.approvalCleared = cleared;
  }

  /** `cleared` hears of each request Hermes withdrew (it timed out) or a dropped socket took. */
  setCredentialRequestNotifier(
    notifier: CredentialRequestNotifier | null,
    cleared: ((rpcRequestId: string) => void) | null = null
  ): void {
    this.notifiers.credential = notifier;
    this.notifiers.credentialCleared = cleared;
  }

  /** `notifier` returns false when no window can show the questions. */
  setClarifyRequestNotifier(
    notifier: ClarifyRequestNotifier | null,
    cleared: ((rpcRequestId: string) => void) | null = null
  ): void {
    this.notifiers.clarify = notifier;
    this.notifiers.clarifyCleared = cleared;
  }

  /** Requests a closed socket asked are gone with it. */
  clearDropped(): void {
    for (const kind of this.kinds) kind.socketDropped(this.replaySessions);
  }

  /** Answers over the socket that asked, and throws when that socket is gone. */
  private responderFor(request: ServerRequest): ParkedResponder {
    return (result) => {
      if (this.deps.connection.client.connectionState !== 'open') throw new Error(GATEWAY_DROPPED_MESSAGE);
      request.respond(result);
    };
  }

  private handleServerRequest(request: ServerRequest): boolean {
    const kind = this.kinds.find(({ handles }) => handles(request.method));
    kind?.receive(request, this.responderFor(request));
    return kind !== undefined;
  }

  /** After a dial: ask again for approvals the last socket took with it. */
  replayAfterOpen(): void {
    void this.replayPendingApprovals(this.sessionsToReplay()).catch((): void => undefined);
  }

  /** Sessions to ask `approval.pending` for: those whose requests a drop cleared, and running turns'. */
  private sessionsToReplay(): string[] {
    const ids = new Set(this.replaySessions);
    this.replaySessions.clear();
    for (const id of this.deps.runningSessionIds()) ids.add(id);
    return [...ids];
  }

  /**
   * Ask Hermes for approvals still waiting in its queue for these sessions and park them,
   * answered with `approval.respond`. An approval already parked live is kept as it is.
   */
  async replayPendingApprovals(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    const client = await this.deps.ensureConnected();
    await Promise.all(
      sessionIds.map(async (askedId) => {
        let rows: Array<Record<string, unknown>>;
        try {
          const result = (await client.request('approval.pending', { session_id: askedId })) as {
            approvals?: Array<Record<string, unknown>>;
          };
          rows = result.approvals ?? [];
        } catch {
          return;
        }
        for (const row of rows) this.parkReplayedApproval(row, askedId);
      })
    );
  }

  private parkReplayedApproval(row: Record<string, unknown>, askedId: string): void {
    const requestId = typeof row.request_id === 'string' ? row.request_id : null;
    if (!requestId) return;
    const sessionId = typeof row.session_id === 'string' && row.session_id ? row.session_id : askedId;
    const synthetic: ServerRequest = {
      id: `${REPLAYED_APPROVAL_PREFIX}${requestId}`,
      method: 'approval',
      params: {
        session_id: sessionId,
        request_id: requestId,
        command: typeof row.command === 'string' ? row.command : undefined,
        description: typeof row.description === 'string' ? row.description : undefined,
        tool_name: typeof row.tool_name === 'string' ? row.tool_name : undefined,
        choices: row.choices as never,
        allow_session: row.allow_session as never,
        allow_permanent: row.allow_permanent as never,
        smart_denied: row.smart_denied as never,
        mcp: row.mcp as never,
      },
      replayed: true,
      respond: () => undefined,
      fail: () => undefined,
    };
    const event = parkApprovalRequest(synthetic, (result) =>
      this.respondPendingApproval({
        sessionId,
        approvalRequestId: requestId,
        choice: String(result.choice),
        all: result.all === true,
      })
    );
    if (event?.rpcRequestId === synthetic.id) this.notifiers.approval?.(event);
  }

  async respondPendingApproval(opts: PendingApprovalAnswer): Promise<void> {
    const client = await this.deps.ensureConnected();
    await client.request('approval.respond', {
      session_id: opts.sessionId,
      request_id: opts.approvalRequestId,
      choice: opts.choice,
      ...(opts.all ? { all: true } : {}),
    });
  }

  async ackApprovalReceived(opts: {
    sessionId: string;
    approvalRequestId: string;
  }): Promise<void> {
    const client = await this.deps.ensureConnected();
    await client.request('approval.received', {
      session_id: opts.sessionId,
      request_id: opts.approvalRequestId,
    });
  }

  /**
   * Stop a session's turn. Hermes's `session.interrupt` deny-resolves the session's approvals, but
   * the interrupt can fail, so every approval of the session still parked here is answered `deny`
   * as well, right after the interrupt frame goes out, and its card is cleared. Hermes treats the
   * second deny of one approval as a no-op.
   */
  async cancelPrompt(sessionId: string): Promise<void> {
    if (!this.deps.connection.isOpen()) return;
    const interrupted = this.deps.connection.client
      .request('session.interrupt', { session_id: sessionId })
      .catch((): void => undefined /* best-effort */);
    await this.denyParkedApprovals(sessionId);
    await interrupted;
  }

  /** Stops a live session's turn. Rejects when Hermes couldn't be told, or has no such live session. */
  async interruptTurn(runtimeId: string): Promise<void> {
    const client = await this.deps.ensureConnected();
    await client.request('session.interrupt', { session_id: runtimeId });
    await this.denyParkedApprovals(runtimeId);
  }

  private async denyParkedApprovals(sessionId: string): Promise<void> {
    const ids = [...new Set([sessionId, this.deps.sessionIds.stored(sessionId)])];
    const deniable = listParkedApprovals(ids).filter((event) => event.choices.includes('deny'));
    await Promise.all(
      deniable.map(async ({ rpcRequestId }) => {
        const result = await respondToParkedApproval({ rpcRequestId, choice: 'deny' });
        // A failed answer leaves the card up: approval.cancelled or a socket drop still clears it.
        if (result.success) this.notifiers.approvalCleared?.(rpcRequestId, 'stop-deny');
      })
    );
  }

  /** Run before the connection closes, so its last `closed` finds nothing parked and tells no window. */
  dispose(): void {
    this.notifiers = {};
    for (const kind of this.kinds) kind.forgetAll();
  }
}
