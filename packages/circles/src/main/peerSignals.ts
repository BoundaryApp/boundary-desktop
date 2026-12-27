/**
 * Peer signals over this device's connections: the channel with each peer, the topics main
 * listens to, and the counts. The frame rules are in circleSignals.ts and the Protomux channel in
 * signalChannel.ts.
 */
import type { SecretStream } from 'hyperswarm';
import { decodeSignal, encodeSignal, SignalStats, type CircleSignal } from './circleSignals';
import type { OpenCircle } from './openCircle';
import { onSignalOpen, SignalLink } from './signalChannel';

/** What signals use of a connected device. */
export interface SignalPeer {
  connection: SecretStream;
  replicating: boolean;
  signals: SignalLink | null;
}

export interface PeerSignalsOptions {
  /** This user's identity key, in hex. */
  identity: string;
  /** A connected device, by device key. */
  peer: (device: string) => SignalPeer | undefined;
  /** An open Circle this user hasn't left; throws when there is none. */
  circle: (key: string) => OpenCircle;
  /** The same, or undefined. */
  liveCircle: (key: string) => OpenCircle | undefined;
  /** A signal on a topic passed to `setTopics`, from a current member of its Circle. */
  onSignal?: (signal: CircleSignal) => void;
}

export class PeerSignals {
  /** The signal topics main listens to; others are dropped here and never cross to main. */
  private topics = new Set<string>();
  private readonly stats = new SignalStats();

  constructor(private readonly options: PeerSignalsOptions) {}

  /** Accept a signal channel the other side opens on a new connection. */
  listen(device: string, connection: SecretStream): void {
    onSignalOpen(connection, () => this.attach(device));
  }

  /** Open the signal channel with a known device, unless it is already open. */
  attach(device: string): void {
    const peer = this.options.peer(device);
    if (!peer?.replicating || (peer.signals && !peer.signals.closed)) return;
    const link = SignalLink.attach(
      peer.connection,
      (raw) => this.onFrame(device, raw),
      () => this.stats.onDropped('rate'),
      () => {
        if (peer.signals === link) peer.signals = null;
      }
    );
    peer.signals = link;
  }

  /**
   * A frame from a device. The sender is whoever that device is in the Circle the frame names,
   * so a member of one shared Circle can't reach, or speak in, another.
   */
  private onFrame(device: string, raw: Buffer): void {
    const frame = decodeSignal(raw);
    if (!frame) return this.stats.onDropped('malformed');
    const sender = this.options.liveCircle(frame.circle)?.state.members.find((member) => member.device === device);
    if (!sender) return this.stats.onDropped('not-member');
    if (!this.topics.has(frame.topic)) return this.stats.onDropped('unknown-topic');
    this.stats.onReceived(frame.topic, raw.length);
    this.options.onSignal?.({ ...frame, from: sender.identity, device });
  }

  /** The topics to deliver through `onSignal`; replaces the previous list. */
  setTopics(topics: string[]): void {
    this.topics = new Set(topics);
  }

  /**
   * Send a signal to the Circle's connected members, or to one of them. Nothing is kept, so a
   * member who is offline misses it. Returns how many peers it went to.
   */
  send(key: string, topic: string, payload: unknown, toIdentity?: string): number {
    const circle = this.options.circle(key);
    const frame = encodeSignal({ circle: key, topic, payload });
    let sent = 0;
    for (const member of circle.state.members) {
      if (member.identity === this.options.identity || (toIdentity && member.identity !== toIdentity)) continue;
      if (this.options.peer(member.device)?.signals?.send(frame)) {
        sent += 1;
        this.stats.onSent(topic, frame.length);
      }
    }
    return sent;
  }

  /** For the health record. */
  summary(): Record<string, unknown> {
    return this.stats.summary();
  }
}
