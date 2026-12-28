import { mintDashboardWsTicket } from './hermesDashboardAuth';
import { buildHermesWebSocketUrl, JsonRpcGatewayClient, type GatewayEvent } from './vendor';
import { isStableOpen, reconnectBackoffDelayMs } from './vendor/reconnect-backoff';
import { AssistantStackTooOldError, refuseLocalStackOlderThanPin } from './stackPinCheck';
import { stackMode } from '../localStackMode';
import { persistDebugLog, serializeError } from '../../../persistDebugLog';

type EventHandler = (event: GatewayEvent) => void;

/**
 * Where the gateway connection stands. `reconnecting`: an open connection dropped and the
 * session is redialing it. `refused`: the local stack is older than the pin (decision D2), so
 * nothing redials until a caller asks again.
 */
export type GatewayConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'refused'
  | 'disposed';

interface ConnectionHooks {
  /** A dial opened a socket. Runs once the state is `open`, before any `onOpen` listener. */
  opened: () => void;
  /** The client's socket closed, whatever the state: mid-dial and on `dispose` too. */
  closed: () => void;
}

/**
 * The one connection to the Hermes gateway. It keeps a single vendored client for its whole life
 * and redials that client when its socket drops, with the vendored backoff. The client keeps its
 * event subscribers and per-session seq watermarks across sockets, so a turn listening through
 * `on()` gets the events it missed replayed (`session.events.since`) once the socket is back.
 */
export class GatewayConnection {
  readonly client = new JsonRpcGatewayClient({
    requestIdPrefix: 'b',
    requestTimeoutMs: 180_000,
  });
  private state: GatewayConnectionState = 'idle';
  private dialing: Promise<void> | null = null;
  private redialTimer: ReturnType<typeof setTimeout> | null = null;
  private redialAttempt = 0;
  private openedAt: number | null = null;
  // This connection's `gateway.capabilities`, asked once per connection ({} when unanswered).
  private capabilities: Promise<Record<string, unknown>> | null = null;
  private readonly openListeners = new Set<() => void>();

  constructor(private readonly hooks: ConnectionHooks) {
    // Attached once: the client keeps it across every socket it opens.
    this.client.onState((clientState) => {
      if (clientState === 'closed') this.onSocketClosed();
    });
  }

  get connectionState(): GatewayConnectionState {
    return this.state;
  }

  /** Called each time a dial opens a socket, the first one and every redial. Returns an unsubscribe. */
  onOpen(listener: () => void): () => void {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  /** Subscribe to a gateway event. Works before the first connection and across redials. */
  on(event: string, handler: EventHandler): () => void {
    return this.client.on(event as never, handler);
  }

  isOpen(): boolean {
    return this.state === 'open' && this.client.connectionState === 'open';
  }

  async ensureConnected(): Promise<JsonRpcGatewayClient> {
    if (this.state === 'disposed') throw new Error('Hermes gateway session was disposed');
    if (this.isOpen()) return this.client;
    // A caller waiting on the connection dials now rather than after the backoff.
    this.cancelRedial();
    await this.dial();
    if (!this.isOpen()) {
      throw new Error('Hermes gateway failed to connect');
    }
    return this.client;
  }

  /** One dial at a time; every caller waits on the same one. */
  private dial(): Promise<void> {
    if (this.dialing) return this.dialing;
    const redialing = this.state === 'reconnecting';
    if (!redialing) this.state = 'connecting';
    this.dialing = this.openSocket()
      .then(
        () => {
          this.state = 'open';
          this.openedAt = Date.now();
          this.capabilities = null;
          this.hooks.opened();
          for (const listener of this.openListeners) {
            try {
              listener();
            } catch (err) {
              // Boundary's own code, called without arguments, so its message and stack hold no content.
              persistDebugLog('gateway', 'open listener failed', serializeError(err));
            }
          }
        },
        (err: unknown) => {
          if (this.state === 'disposed') throw err;
          if (err instanceof AssistantStackTooOldError) {
            this.state = 'refused';
          } else if (redialing) {
            this.scheduleRedial();
          } else {
            this.state = 'idle';
          }
          throw err;
        }
      )
      .finally(() => {
        this.dialing = null;
      });
    return this.dialing;
  }

  private async openSocket(): Promise<void> {
    const { ticket, dashboardBaseUrl } = await mintDashboardWsTicket();
    const parsed = new URL(dashboardBaseUrl);
    const wsUrl = buildHermesWebSocketUrl({
      protocol: parsed.protocol,
      host: parsed.host,
      path: '/api/ws',
      authParam: ['ticket', ticket],
    });
    if (this.state === 'disposed') throw new Error('Hermes gateway session was disposed');

    // Wait for gateway.ready (or go on after 3s), and stop waiting if the socket closes.
    // Subscribed before the socket opens, so a ready that arrives at once isn't missed.
    let settle: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const timeout = setTimeout(settle, 3_000);
    const unsubReady = this.client.on('gateway.ready' as never, () => settle());
    try {
      await this.client.connect(wsUrl);
      const unsubState = this.client.onState((clientState) => {
        if (clientState !== 'open') settle();
      });
      // The vendored channel advertises `client.capabilities` itself when it sees gateway.ready.
      await ready;
      unsubState();
    } finally {
      clearTimeout(timeout);
      unsubReady();
    }

    const mode = stackMode();
    if (mode.kind === 'local') await refuseLocalStackOlderThanPin(this.client, mode.root);
    // A socket that closed while waiting for gateway.ready is a failed dial, not an open one.
    if (this.client.connectionState !== 'open') throw new Error('Hermes gateway closed while connecting');
  }

  /** The client's socket closed. When it was the open one, the session redials. */
  private onSocketClosed(): void {
    this.hooks.closed();
    if (this.state !== 'open') return;
    this.state = 'reconnecting';
    if (isStableOpen(this.openedAt)) this.redialAttempt = 0;
    this.openedAt = null;
    this.scheduleRedial();
  }

  private scheduleRedial(): void {
    if (this.redialTimer || this.state !== 'reconnecting') return;
    const delay = reconnectBackoffDelayMs(this.redialAttempt);
    this.redialAttempt += 1;
    this.redialTimer = setTimeout(() => {
      this.redialTimer = null;
      void this.dial().catch((): void => undefined);
    }, delay);
  }

  private cancelRedial(): void {
    if (this.redialTimer) clearTimeout(this.redialTimer);
    this.redialTimer = null;
  }

  /** What the open gateway says it can do. `client` is this connection's, from the caller's own dial. */
  getCapabilities(client: JsonRpcGatewayClient): Promise<Record<string, unknown>> {
    this.capabilities ??= client
      .request('gateway.capabilities', {})
      .then((caps) => (caps && typeof caps === 'object' ? (caps as Record<string, unknown>) : {}))
      .catch(() => ({}));
    return this.capabilities;
  }

  dispose(): void {
    this.state = 'disposed';
    this.cancelRedial();
    this.client.close();
  }
}
