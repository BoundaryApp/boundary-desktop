/**
 * The devices this one is connected to: which of them it replicates with, dialling known devices
 * that aren't connected, and telling a removed device so before it is dropped (ADR 0032 §6).
 * A device is known when it is a member of one of this user's Circles.
 */
import type Corestore from 'corestore';
import type Hyperswarm from 'hyperswarm';
import type { SecretStream } from 'hyperswarm';
import { shortKey } from '../shared';
import { addressClass } from './addressClass';
import type { LinkPeer } from './circleLinks';
import type { CircleMemberRecord } from './circleOps';
import { errorName } from './errorKind';
import type { SignalPeer } from './peerSignals';
import { RemovalLink } from './removalNotice';
import type { RemovedDevices } from './removedDevices';

/**
 * How often known devices that aren't connected are dialled again. Hyperswarm stops dialling an
 * explicit peer after five failed attempts and a topic peer after four, until a topic refresh.
 */
const REDIAL_MS = 30_000;
/** How long a removed device stays connected, for its notice to go out first. */
const REMOVAL_NOTICE_MS = 2_000;

/**
 * A connected device: whether this side is replicating with it, and the inference, service, signal
 * and removal channels, which open alongside replication.
 */
interface Peer extends LinkPeer, SignalPeer {
  removal: RemovalLink | null;
  /** Circles this connection has been told it was removed from. */
  noticed: Set<string>;
  dropTimer: NodeJS.Timeout | null;
  connectedAt: number;
}

export interface CirclePeersOptions {
  swarm: Hyperswarm;
  store: Corestore;
  /** This user's identity key, in hex. */
  identity: string;
  /** This device's key, in hex. */
  device: string;
  /** How often to dial known devices that aren't connected, in ms; `REDIAL_MS` when omitted. */
  redialMs?: number;
  /** The members of every open Circle, by Circle key. A Circle still joining has none. */
  members: () => Map<string, CircleMemberRecord[]>;
  removedDevices: RemovedDevices;
  /** A device connected; listen for the channels it opens. */
  onConnected: (device: string, connection: SecretStream) => void;
  /** This side replicates with a device; open its channels. Called on every refresh. */
  onReplicating: (device: string) => void;
  /** An admin of a Circle told this device it was removed from it. */
  onRemoved: (circle: string) => void;
  onChange: () => void;
  closed: () => boolean;
  log: (message: string, data?: Record<string, unknown>) => void;
  diag: (event: string, data?: Record<string, unknown>) => void;
}

export class CirclePeers {
  /** By device key. */
  private readonly peers = new Map<string, Peer>();
  /** Dials known devices that aren't connected; see `redial`. */
  private readonly redialTimer: NodeJS.Timeout;

  constructor(private readonly options: CirclePeersOptions) {
    options.swarm.on('connection', (connection, peer) => this.onConnection(connection, peer.publicKey));
    this.redialTimer = setInterval(() => this.redial(), options.redialMs ?? REDIAL_MS);
    this.redialTimer.unref();
  }

  get(device: string): Peer | undefined {
    return this.peers.get(device);
  }

  has(device: string): boolean {
    return this.peers.has(device);
  }

  /** The connected devices' keys. */
  online(): Set<string> {
    return new Set(this.peers.keys());
  }

  /** Each connection, for the periodic health record. */
  summary(): Record<string, unknown>[] {
    return [...this.peers.entries()].map(([device, peer]) => ({
      device: shortKey(device),
      replicating: peer.replicating,
      link: peer.inference ? (peer.inference.closed ? 'closed' : 'open') : null,
      ageS: Math.round((Date.now() - peer.connectedAt) / 1000),
      rttMs: peer.connection.rawStream?.rtt ?? null,
      addr: addressClass(peer.connection.rawStream?.remoteHost),
    }));
  }

  /** A removed device joined a Circle again, so a later removal must be announced again. */
  forgetNotice(device: string, circle: string): void {
    this.peers.get(device)?.noticed.delete(circle);
  }

  /** Stop redialling. The swarm's owner closes the connections. */
  close(): void {
    clearInterval(this.redialTimer);
  }

  private onConnection(connection: SecretStream, remoteKey: Buffer): void {
    const device = remoteKey.toString('hex');
    const connectedAt = Date.now();
    const replaced = this.peers.has(device);
    const removal = RemovalLink.attach(connection, (circleKey) => this.onRemovalNotice(device, circleKey));
    this.peers.set(device, {
      connection,
      replicating: false,
      inference: null,
      services: null,
      signals: null,
      removal,
      noticed: new Set(),
      dropTimer: null,
      connectedAt,
    });
    this.options.diag('peer.connect', {
      device: shortKey(device),
      initiator: connection.isInitiator,
      addr: addressClass(connection.rawStream?.remoteHost),
      circles: this.circlesOf(device),
      replaced,
      peers: this.peers.size,
    });
    this.options.onConnected(device, connection);
    connection.on('error', (err: unknown) => {
      this.options.log('peer connection error', { error: errorName(err) });
      const code = (err as { code?: string } | null)?.code;
      this.options.diag('peer.error', { device: shortKey(device), error: code ?? errorName(err) });
    });
    connection.once('close', () => {
      const raw = connection.rawStream;
      this.options.diag('peer.close', {
        device: shortKey(device),
        ms: Date.now() - connectedAt,
        rttMs: raw?.rtt ?? null,
        bytesOut: raw?.bytesTransmitted ?? null,
        bytesIn: raw?.bytesReceived ?? null,
        packetsOut: raw?.packetsTransmitted ?? null,
        packetsIn: raw?.packetsReceived ?? null,
        retransmits: raw?.retransmits ?? null,
        current: this.peers.get(device)?.connection === connection,
      });
      const current = this.peers.get(device);
      if (current?.connection === connection) {
        if (current.dropTimer) clearTimeout(current.dropTimer);
        this.peers.delete(device);
        if (this.knownDevices().has(device)) this.redial();
      }
      this.options.onChange();
    });
    this.refresh();
    this.options.onChange();
  }

  /** Every device that is a member of one of this user's Circles. */
  private knownDevices(): Set<string> {
    const devices = new Set<string>();
    for (const members of this.options.members().values()) {
      for (const member of members) devices.add(member.device);
    }
    return devices;
  }

  /**
   * Dial every known device that isn't connected, as the client, and stop dialling devices no
   * Circle knows any more. Both sides join each Circle topic, but Hyperswarm redials only
   * connections it opened as the client and gives up on a peer after a few failed attempts, so
   * after one side restarts neither may dial the other again. Leaving the peer before joining it
   * lets Hyperswarm drop its old attempt count, unless a dial or retry is still pending.
   */
  private redial(): void {
    if (this.options.closed()) return;
    const known = this.knownDevices();
    known.delete(this.options.device);
    for (const peer of [...this.options.swarm.explicitPeers]) {
      if (!known.has(peer.publicKey.toString('hex'))) this.options.swarm.leavePeer(peer.publicKey);
    }
    let dialling = 0;
    for (const device of known) {
      if (this.peers.has(device)) continue;
      const key = Buffer.from(device, 'hex');
      this.options.swarm.leavePeer(key);
      this.options.swarm.joinPeer(key);
      dialling++;
    }
    if (dialling > 0) this.options.diag('peer.redial', { dialling });
  }

  /** Replicate with known devices (and anyone while joining); drop devices no Circle knows. */
  refresh(): void {
    const known = this.knownDevices();
    const joining = [...this.options.members().values()].some((members) => members.length === 0);
    for (const [device, peer] of this.peers) {
      const notified = this.sendRemovalNotices(device, peer);
      if (known.has(device) || joining) {
        if (!peer.replicating) {
          peer.replicating = true;
          this.options.store.replicate(peer.connection);
          this.options.diag('peer.replicate', { device: shortKey(device), known: known.has(device), joining });
        }
        this.options.onReplicating(device);
      } else if (peer.replicating) {
        // It was replicating, so it was known: it has since been removed everywhere we meet.
        this.options.log('dropping a removed device', { device: shortKey(device) });
        this.options.diag('peer.drop-removed', { device: shortKey(device), notified });
        if (!notified) peer.connection.destroy();
        else if (!peer.dropTimer) {
          peer.dropTimer = setTimeout(() => peer.connection.destroy(), REMOVAL_NOTICE_MS);
          peer.dropTimer.unref();
        }
      }
    }
  }

  /** As an admin, tell a connected device about each Circle it was removed from. */
  private sendRemovalNotices(device: string, peer: Peer): boolean {
    for (const key of this.options.removedDevices.pendingFor(device)) {
      if (peer.noticed.has(key)) continue;
      const me = this.options.members().get(key)?.find((member) => member.identity === this.options.identity);
      if (me?.role !== 'admin' || !peer.removal) continue;
      peer.noticed.add(key);
      const sent = peer.removal.send(Buffer.from(key, 'hex'));
      this.options.diag(sent ? 'removal.notice-sent' : 'removal.notice-dropped', { circle: shortKey(key), device: shortKey(device) });
    }
    return peer.noticed.size > 0;
  }

  /** An admin says this device was removed. The connection names the sender; a frame can't. */
  private onRemovalNotice(device: string, circleKey: Buffer): void {
    const key = circleKey.toString('hex');
    const members = this.options.members().get(key);
    if (!members) return;
    const sender = members.find((member) => member.device === device);
    if (sender?.role !== 'admin') {
      this.options.diag('removal.notice-ignored', { circle: shortKey(key), device: shortKey(device) });
      return;
    }
    this.options.onRemoved(key);
  }

  /** The Circles a device belongs to here, by key prefix. */
  private circlesOf(device: string): string[] {
    return [...this.options.members()]
      .filter(([, members]) => members.some((member) => member.device === device))
      .map(([key]) => shortKey(key)!);
  }
}
