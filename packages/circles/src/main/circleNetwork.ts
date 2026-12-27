/**
 * The Circles runtime inside the network utilityProcess (ADR 0032). It holds one Corestore and one
 * Hyperswarm, and opens an Autobase for each Circle in its own Corestore namespace. Main hands it
 * the user's seeds and each Circle's secrets, and keeps them; this side keeps blocks and the list of removed devices (`removed-devices.json`).
 *
 * Replication is limited to known people: a connection replicates only when its device is a
 * member of one of this user's Circles, or while a Circle is still joining and knows no one yet.
 * A device removed from every Circle shared with this user is disconnected.
 */
import path from 'node:path';
import Autobase from 'autobase';
import BlindPairing, { type BlindCandidate } from 'blind-pairing';
import Corestore from 'corestore';
import crypto from 'hypercore-crypto';
import Hyperbee from 'hyperbee';
import Hyperswarm from 'hyperswarm';
import z32 from 'z32';
import { ChatScan } from './circleChat';
import { CircleChatActions } from './circleChatActions';
import {
  type CircleChannel,
  type CircleChatUpdate,
  type CircleDayUsage,
  type CircleLimits,
  type CircleMessage,
  type CircleMessageRef,
  type CircleReadPosition,
  type CircleRole,
  type CircleServing,
  shortKey,
} from '../shared';
import { indexReactions } from './circleReactions';
import {
  applyCircleNodes,
  CIRCLE_FORMAT,
  CIRCLE_KEY,
  INVITES_PREFIX,
  lostMembership,
  MEMBERS_PREFIX,
  OFFERS_PREFIX,
  type CircleHeader,
  type CircleInviteRecord,
  type CircleMemberRecord,
  type CircleMessageMentions,
  type CircleMessageShared,
  type CircleOffer,
  type CircleOfferRecord,
  type CircleOp,
  type CircleRecordScope,
} from './circleOps';
import { addressClass } from './addressClass';
import { beeView } from './autobaseApply';
import { CallTunnels, type CallTunnelStats } from './callTunnel';
import { CircleLinks } from './circleLinks';
import { CircleMembership, hasOtherAdmin, refusalMessage } from './circleMembership';
import { CirclePeers } from './circlePeers';
import { CircleRecordActions } from './circleRecordActions';
import type { CircleSignal } from './circleSignals';
import type { SharedModelResponse } from './inferenceChannel';
import type { GatewayUpstream } from './inferenceGateway';
import type {
  CirclePublicAddress,
  CircleRecordChange,
  CircleRecordEntry,
  CircleSecrets,
  CircleSnapshot,
  CallContext,
  CirclesSnapshot,
  ServiceSharing,
  SharedModelCall,
} from './networkMessages';
import { listPrefix, type CircleAccess, type CircleCounts, type OpenCircle } from './openCircle';
import { PeerSignals } from './peerSignals';
import { RemovedDevices } from './removedDevices';
import { SharedFolders } from './sharedFolders';
import type { ServiceRequest } from './serviceGateway';
import { errorName } from './errorKind';

export interface CircleNetworkOptions {
  storageDir: string;
  identitySeed: Buffer;
  deviceSeed: Buffer;
  /** The name other members see. */
  name: string;
  /** DHT bootstrap nodes as `host:port`; Hyperswarm's public ones when omitted. */
  bootstrap?: string[];
  /** How often to dial known devices that aren't connected, in ms; every 30 seconds when omitted. */
  redialMs?: number;
  /** How often an admin's device acks, in ms. Autobase debounces it, so confirmation takes longer. */
  ackInterval?: number;
  /** Stands in for a build with a different `CIRCLE_FORMAT`, in tests. */
  supportedFormat?: number;
  /** What members have used of this user's models today. */
  usage?: CircleDayUsage;
  onUsage?: (served: CircleDayUsage | undefined, serving: CircleServing) => void;
  /** What members have used of this user's services today. */
  serviceUsage?: CircleDayUsage;
  onServiceUsage?: (served: CircleDayUsage) => void;
  /** Called whenever what `snapshot()` returns may have changed. */
  onChange?: () => void;
  /** A peer signal on a topic passed to `setSignalTopics`, from a current member of its Circle. */
  onSignal?: (signal: CircleSignal) => void;
  /** A record of an app passed to `setRecordApps` changed. */
  onRecord?: (change: CircleRecordChange) => void;
  /** Messages in one channel of a Circle were added, changed or settled away. */
  onChat?: (update: CircleChatUpdate) => void;
  /** An admin admitted this device. Main keeps the secrets now: the Circle opens from here on. */
  onPaired?: (secrets: CircleSecrets) => void;
  /**
   * This device was removed from a Circle, or its leave was confirmed, and it has closed the
   * Circle. Main forgets its secrets.
   */
  onRemoved?: (key: string) => void;
  /** As an admin, this device saw a member leave a Circle. */
  onMemberLeft?: (left: { key: string; circle: string; name: string }) => void;
  /** A shared folder's view may have changed (ADR 0049). */
  onFolderChange?: (key: string) => void;
  log?: (message: string, data?: Record<string, unknown>) => void;
  /**
   * Diagnostics events for a test run (metadata only: key prefixes, counts, timings, address
   * classes; never names, codes, keys, prompts or replies).
   */
  diag?: (event: string, data: Record<string, unknown>) => void;
}

const LAST_ADMIN = 'The last admin can’t leave. Make someone else an admin first.';

/** How long a join waits to become a writer. A member can read and be served without it. */
const JOIN_WRITABLE_MS = 60_000;

export class CircleNetwork {
  readonly identity: { publicKey: Buffer; secretKey: Buffer };
  readonly device: { publicKey: Buffer; secretKey: Buffer };
  /** Shared folders, which replicate over this network's connections (ADR 0049 §2). */
  readonly folders: SharedFolders;
  private readonly store: Corestore;
  private readonly swarm: Hyperswarm;
  private readonly pairing: BlindPairing;
  private readonly circles = new Map<string, OpenCircle>();
  private readonly peers: CirclePeers;
  /** Kept so a device offline when it was removed hears on return. */
  private readonly removedDevices: RemovedDevices;
  /** The inference and service links, and what this user shares over them. */
  private readonly links: CircleLinks;
  private readonly signals: PeerSignals;
  private readonly records: CircleRecordActions;
  private readonly chat: CircleChatActions;
  private readonly membership: CircleMembership;
  private stopJoin: (() => void) | null = null;
  /** Call packets carried over peer connections, for the call check's tunnel modes. */
  private readonly tunnels = new CallTunnels((event, data) => this.diag(event, data));
  private name: string;
  private closed = false;

  constructor(private readonly options: CircleNetworkOptions) {
    this.identity = crypto.keyPair(options.identitySeed);
    this.device = crypto.keyPair(options.deviceSeed);
    this.name = options.name;
    this.store = new Corestore(path.join(options.storageDir, 'corestore'));
    this.removedDevices = new RemovedDevices(options.storageDir);
    this.swarm = new Hyperswarm({
      keyPair: this.device,
      ...(options.bootstrap ? { bootstrap: options.bootstrap } : {}),
    });
    this.peers = new CirclePeers({
      swarm: this.swarm,
      store: this.store,
      identity: this.identityHex,
      device: this.device.publicKey.toString('hex'),
      redialMs: options.redialMs,
      members: () => new Map([...this.circles].map(([key, circle]) => [key, circle.state.members])),
      removedDevices: this.removedDevices,
      onConnected: (device, connection) => {
        this.links.listen(device, connection);
        this.signals.listen(device, connection);
        this.tunnels.attach(device, connection);
      },
      onReplicating: (device) => {
        this.links.attach(device);
        this.signals.attach(device);
      },
      onRemoved: (key) => this.closeRemovedCircle(this.circles.get(key)!),
      onChange: () => this.changed(),
      closed: () => this.closed,
      log: (message, data) => this.log(message, data),
      diag: (event, data) => this.diag(event, data),
    });
    this.pairing = new BlindPairing(this.swarm);
    const dht = this.swarm.dht;
    dht.on('nat-update', () => this.diag('dht.nat-update', this.dhtState()));
    dht.on('network-change', () => this.diag('dht.network-change', this.dhtState()));
    dht.on('persistent', () => this.diag('dht.persistent', this.dhtState()));
    this.folders = new SharedFolders({
      store: this.store,
      identity: this.identity,
      device: this.device,
      name: () => this.name,
      ackInterval: options.ackInterval,
      onChange: (key) => options.onFolderChange?.(key),
      log: (message, data) => this.log(message, data),
    });
    this.links = new CircleLinks({
      identity: this.identityHex,
      peer: (device) => this.peers.get(device),
      circle: (key) => this.circle(key),
      liveCircle: (key) => this.liveCircle(key),
      usage: options.usage,
      onUsage: options.onUsage,
      serviceUsage: options.serviceUsage,
      onServiceUsage: options.onServiceUsage,
      log: (message, data) => this.log(message, data),
      diag: (event, data) => this.diag(event, data),
    });
    this.signals = new PeerSignals({
      identity: this.identityHex,
      peer: (device) => this.peers.get(device),
      circle: (key) => this.circle(key),
      liveCircle: (key) => this.liveCircle(key),
      onSignal: options.onSignal,
    });
    const access: CircleAccess = {
      identity: this.identityHex,
      circle: (key) => this.circle(key),
      append: (circle, op) => this.append(circle, op),
      myMember: (circle) => this.myMember(circle),
      requireMe: (circle) => this.requireMe(circle),
    };
    this.records = new CircleRecordActions({
      access,
      onScanned: (circle) => this.chat.indexReactions(circle),
      onRecord: options.onRecord,
      closed: () => this.closed,
      log: (message, data) => this.log(message, data),
    });
    this.chat = new CircleChatActions({
      access,
      records: this.records,
      onChat: options.onChat,
      closed: () => this.closed,
      log: (message, data) => this.log(message, data),
    });
    this.membership = new CircleMembership({
      access,
      identitySecretKey: this.identity.secretKey,
      device: this.device.publicKey.toString('hex'),
      name: () => this.name,
      log: (message, data) => this.log(message, data),
      diag: (event, data) => this.diag(event, data),
    });
  }

  async ready(): Promise<void> {
    await this.store.ready();
    this.diag('net.ready', {
      identity: shortKey(this.identityHex),
      device: shortKey(this.device.publicKey.toString('hex')),
      customBootstrap: Boolean(this.options.bootstrap),
    });
  }

  private diag(event: string, data: Record<string, unknown> = {}): void {
    this.options.diag?.(event, data);
  }

  /** This device's address as the DHT sees it. Main passes it only to the renderer, never to a log. */
  publicAddress(): CirclePublicAddress {
    const dht = this.swarm.dht;
    return { host: dht.host, port: dht.port, firewalled: dht.firewalled, randomizedNat: dht.randomized };
  }

  private dhtState(): Record<string, unknown> {
    const dht = this.swarm.dht;
    return {
      addr: addressClass(dht.host),
      firewalled: dht.firewalled,
      randomizedNat: dht.randomized,
      ephemeral: dht.ephemeral,
    };
  }

  /**
   * Hyperswarm's dial and connection counters, to tell a device that tried to reach a peer and
   * failed (attempts rising, nothing opened) from one that never found it (no attempts).
   */
  private swarmState(): Record<string, number> {
    const { client, server } = this.swarm.stats.connects;
    return {
      attempted: client.attempted,
      clientOpened: client.opened,
      clientClosed: client.closed,
      serverOpened: server.opened,
      serverClosed: server.closed,
      explicit: this.swarm.explicitPeers.size,
      topics: [...this.swarm.topics()].length,
    };
  }

  /**
   * A summary for the periodic health record: peers, each Circle's members, offers and
   * confirmation, the gateway's queue and the DHT's view of this network.
   */
  diagnostics(): Record<string, unknown> {
    const online = this.peers.online();
    return {
      dht: this.dhtState(),
      swarm: this.swarmState(),
      peers: this.peers.summary(),
      circles: [...this.circles.values()].map((circle) => ({
        circle: shortKey(circle.secrets.key),
        members: circle.state.members.length,
        online: circle.state.members.filter((member) => online.has(member.device)).length,
        offers: circle.state.offers.map((offer) => ({
          provider: shortKey(offer.identity),
          models: offer.models.length,
          available: offer.available,
          online: offer.identity === this.identityHex || circle.state.members.some((m) => m.identity === offer.identity && online.has(m.device)),
        })),
        viewLength: circle.view.core.length,
        signedLength: circle.view.core.signedLength,
        indexers: circle.base.system?.indexers.length ?? 0,
        isIndexer: circle.base.isIndexer,
        counts: { ...circle.counts },
      })),
      ...this.links.stats(),
      signals: this.signals.summary(),
    };
  }

  private log(message: string, data?: Record<string, unknown>): void {
    this.options.log?.(message, data);
  }

  private changed(): void {
    if (!this.closed) this.options.onChange?.();
  }

  // ---- Signals and call tunnels --------------------------------------------------------------

  /** The topics to deliver through `onSignal`; replaces the previous list. */
  setSignalTopics(topics: string[]): void {
    this.signals.setTopics(topics);
  }

  /**
   * Send a signal to the Circle's connected members, or to one of them. Nothing is kept, so a
   * member who is offline misses it. Returns how many peers it went to.
   */
  sendSignal(key: string, topic: string, payload: unknown, toIdentity?: string): number {
    return this.signals.send(key, topic, payload, toIdentity);
  }

  /** Devices of one member of a Circle, other than this user. */
  private memberDevices(key: string, identity: string): string[] {
    if (identity === this.identityHex) throw new Error('That is you.');
    const devices = this.circle(key)
      .state.members.filter((member) => member.identity === identity)
      .map((member) => member.device);
    if (devices.length === 0) throw new Error('Not a member of that Circle.');
    return devices;
  }

  /**
   * Open a call tunnel to a member's connected device; resolves to the local UDP port. The
   * caller picks `id` and sends it in its offer, and the answerer opens the same id. With
   * `wanted`, the tunnel goes to that device, which must be one of the member's; without it, to
   * the first of the member's devices that is connected.
   */
  async openCallTunnel(key: string, identity: string, id: number, wanted?: string): Promise<number> {
    const devices = this.memberDevices(key, identity);
    if (wanted !== undefined && !devices.includes(wanted)) throw new Error("That device isn't theirs.");
    const device = wanted ?? devices.find((candidate) => this.peers.has(candidate));
    if (!device || !this.peers.has(device)) throw new Error('No connection to that member.');
    const port = await this.tunnels.open(device, id);
    this.diag('call.tunnel-open', { device: shortKey(device), open: this.tunnels.count() });
    return port;
  }

  /** The DHT's view of this network and the Circles connection to one member, for a call check result. */
  callContext(key: string, identity: string): CallContext {
    const dht = this.swarm.dht;
    const device = this.memberDevices(key, identity).find((candidate) => this.peers.has(candidate));
    const peer = device ? this.peers.get(device) : undefined;
    const raw = peer?.connection.rawStream;
    return {
      natFirewalled: dht.firewalled,
      natRandomized: dht.randomized,
      peerConnected: Boolean(peer),
      ...(peer
        ? {
            peerAddr: addressClass(raw?.remoteHost),
            peerAgeS: Math.round((Date.now() - peer.connectedAt) / 1000),
            ...(raw ? { peerRttMs: raw.rtt, peerRetransmits: raw.retransmits, peerMtu: raw.mtu } : {}),
          }
        : {}),
    };
  }

  /** A tunnel's counts, and with `close` the final ones as it closes. Null when it's gone. */
  callTunnelStats(key: string, identity: string, id: number, { close = false } = {}): CallTunnelStats | null {
    const devices = new Set(this.memberDevices(key, identity));
    const device = this.tunnels.devicesWith(id).find((candidate) => devices.has(candidate));
    if (!device) return null;
    return close ? this.tunnels.close(device, id) : this.tunnels.stats(device, id);
  }

  // ---- Circles -------------------------------------------------------------------------------

  /** Open a Circle this device already belongs to, or one it was just confirmed into. */
  async openCircle(secrets: CircleSecrets): Promise<void> {
    const circle = await this.bootAndServe(secrets);
    if (circle) await this.joinTopic(circle);
  }

  /**
   * Open this device's Circles at start, in order. One that won't open doesn't keep the others
   * offline. Announcing a topic takes seconds, and a member can connect through the first Circle
   * and ask for something in the last, which refuses them until it is open. So every Circle opens
   * before any announce is waited for.
   */
  async openCircles(all: CircleSecrets[]): Promise<void> {
    const joins: Promise<void>[] = [];
    for (const secrets of all) {
      const failed = (err: unknown) =>
        this.log('circle failed to open', { circle: shortKey(secrets.key), error: errorName(err) });
      try {
        const circle = await this.bootAndServe(secrets);
        if (circle) joins.push(this.joinTopic(circle).catch(failed));
      } catch (err) {
        failed(err);
      }
    }
    await Promise.all(joins);
  }

  /** Open a Circle's store and answer its members; null when it is already open. */
  private async bootAndServe(secrets: CircleSecrets): Promise<OpenCircle | null> {
    if (this.circles.has(secrets.key ?? '')) return null;
    const circle = await this.bootCircle(secrets);
    this.circles.set(circle.secrets.key!, circle);
    // A Circle still joining replicates with anyone, including peers already connected.
    this.peers.refresh();
    return circle;
  }

  private async bootCircle(secrets: CircleSecrets): Promise<OpenCircle> {
    const namespace = this.store.namespace(secrets.namespace);
    const departures = new Map<string, boolean>();
    const counts: CircleCounts = { updates: 0, refreshes: 0, scans: 0, scansQueued: 0, applies: 0, appliedNodes: 0 };
    const base = new Autobase(namespace, secrets.key ? Buffer.from(secrets.key, 'hex') : null, {
      encrypt: true,
      encryptionKey: secrets.encryptionKey ? Buffer.from(secrets.encryptionKey, 'hex') : undefined,
      ackInterval: this.options.ackInterval ?? 10_000,
      open: (viewStore) =>
        new Hyperbee(viewStore.get({ name: 'view' }), { keyEncoding: 'utf-8', valueEncoding: 'json', extension: false }),
      apply: (nodes, view, host) => {
        counts.applies++;
        counts.appliedNodes += nodes.length;
        return applyCircleNodes(nodes, beeView(view), host, {
          verify: (message, signature, publicKey) => crypto.verify(message, signature, publicKey),
          supportedFormat: this.supportedFormat,
          onSkip: (reason) => this.log('circle op skipped', { reason }),
          onRemoveMember: (identity, byThemselves) => departures.set(identity, byThemselves),
        });
      },
      valueEncoding: 'json',
    });
    await base.ready();
    const { leaving = false, ...kept } = secrets;
    const circle: OpenCircle = {
      secrets: {
        ...kept,
        key: base.key.toString('hex'),
        encryptionKey: base.encryptionKey!.toString('hex'),
      },
      base,
      view: base.view,
      member: null,
      state: { name: '', format: this.supportedFormat, members: [], invites: [], offers: [] },
      needsUpdate: false,
      records: new Map(),
      reactions: indexReactions([]),
      changedReactions: [],
      chat: new ChatScan(),
      scan: Promise.resolve(),
      lastDiag: '',
      counts,
      closing: false,
      leaving,
      departures,
    };
    base.on('update', () => {
      counts.updates++;
      void this.refreshCircle(circle);
    });
    base.on('writable', () => this.changed());
    base.on('unwritable', () => this.changed());
    base.on('interrupt', () => {
      circle.needsUpdate = true;
      this.diag('circle.needs-update', { circle: shortKey(circle.secrets.key), supported: this.supportedFormat });
      this.changed();
    });
    base.on('error', (err: unknown) => {
      this.log('circle error', { error: errorName(err) });
      this.diag('circle.error', { circle: shortKey(circle.secrets.key), error: errorName(err) });
    });
    await this.refreshCircle(circle);
    return circle;
  }

  private async joinTopic(circle: OpenCircle): Promise<void> {
    const started = Date.now();
    const discovery = this.swarm.join(circle.base.discoveryKey, { server: true, client: true });
    await discovery.flushed();
    this.diag('circle.topic-flushed', { circle: shortKey(circle.secrets.key), ms: Date.now() - started, ...this.dhtState() });
  }

  /** Re-read the view, start or stop admitting invitees, and refresh peers. */
  private async refreshCircle(circle: OpenCircle): Promise<void> {
    if (this.closed) return;
    circle.counts.refreshes++;
    const view = circle.view;
    const header = (await view.get(CIRCLE_KEY))?.value as CircleHeader | undefined;
    const before = circle.state.members;
    circle.state = {
      name: header?.name ?? circle.secrets.name ?? '',
      format: header?.format ?? circle.state.format,
      members: (await listPrefix(view, MEMBERS_PREFIX)) as CircleMemberRecord[],
      invites: (await listPrefix(view, INVITES_PREFIX)) as CircleInviteRecord[],
      offers: (await listPrefix(view, OFFERS_PREFIX)) as CircleOfferRecord[],
    };
    const key = circle.secrets.key!;
    for (const device of this.removedDevices.track(key, before, circle.state.members)) this.peers.forgetNotice(device, key);
    if (circle.leaving) return this.refreshLeaving(circle);
    circle.counts.scansQueued++;
    circle.scan = circle.scan
      .then(() => {
        circle.counts.scansQueued--;
        return this.records.scan(circle);
      })
      .then(() => this.chat.scan(circle))
      .then(() => {
        circle.counts.scans++;
      });
    await circle.scan;
    const me = this.myMember(circle);
    this.diagCircleState(circle, me?.role ?? null);
    this.reportDepartures(circle, before);
    // With a third member, the removal entry can reach this device by replication instead.
    if (lostMembership(before, circle.state.members, { identity: this.identityHex, writer: this.writerHex(circle) })) {
      this.closeRemovedCircle(circle);
      return;
    }
    // Only an admin's device admits invitees (ADR 0032 §5).
    if (me?.role === 'admin' && me.writer === this.writerHex(circle) && !circle.member) {
      circle.member = this.pairing.addMember({
        discoveryKey: circle.base.discoveryKey,
        onadd: (candidate) => this.membership.admit(circle, candidate),
      });
    } else if (me?.role !== 'admin' && circle.member) {
      const member = circle.member;
      circle.member = null;
      await member.close();
    }
    this.peers.refresh();
    this.changed();
  }

  /**
   * A Circle this user is leaving reports nothing to main. It closes once an admin's device tells
   * it the removal arrived, or once the view that leaves this user out is confirmed.
   */
  private async refreshLeaving(circle: OpenCircle): Promise<void> {
    const me = this.myMember(circle);
    this.diagCircleState(circle, me?.role ?? null);
    if (!me && circle.view.core.signedLength >= circle.view.core.length) {
      this.closeRemovedCircle(circle);
      return;
    }
    if (circle.member && me?.role !== 'admin') {
      const member = circle.member;
      circle.member = null;
      await member.close();
    }
    this.peers.refresh();
    this.changed();
  }

  /**
   * As an admin, report members who left since the last update. Only a device that was already
   * an admin with its current writer reports, so one catching up on history stays quiet.
   */
  private reportDepartures(circle: OpenCircle, before: CircleMemberRecord[]): void {
    const self = this.myMember(circle, before);
    if (self?.role !== 'admin' || self.writer !== this.writerHex(circle)) return;
    const now = new Set(circle.state.members.map((member) => member.identity));
    for (const member of before) {
      if (member.identity === this.identityHex || now.has(member.identity)) continue;
      if (!circle.departures.get(member.identity)) continue;
      this.diag('member.left', { circle: shortKey(circle.secrets.key) });
      this.options.onMemberLeft?.({ key: circle.secrets.key!, circle: circle.state.name, name: member.name });
    }
  }

  /** Log a Circle's shape when it changes: membership, offers, invites and confirmation. */
  private diagCircleState(circle: OpenCircle, myRole: CircleRole | null): void {
    const summary = {
      circle: shortKey(circle.secrets.key),
      myRole,
      members: circle.state.members.map((member) => `${shortKey(member.identity)}:${member.role}`),
      offers: circle.state.offers.map(
        (offer) => `${shortKey(offer.identity)}:${offer.models.length}m:${offer.available ? 'on' : 'paused'}${offer.away ? ':away' : ''}`
      ),
      invites: circle.state.invites.length,
      writable: circle.base.writable,
      isIndexer: circle.base.isIndexer,
      indexers: circle.base.system?.indexers.length ?? 0,
    };
    const key = JSON.stringify(summary);
    if (key === circle.lastDiag) return;
    circle.lastDiag = key;
    this.diag('circle.state', {
      ...summary,
      viewLength: circle.view.core.length,
      signedLength: circle.view.core.signedLength,
    });
  }

  private get supportedFormat(): number {
    return this.options.supportedFormat ?? CIRCLE_FORMAT;
  }

  private get identityHex(): string {
    return this.identity.publicKey.toString('hex');
  }

  /** This user's entry in a Circle's member list, or in `members` when given an earlier one. */
  private myMember(circle: OpenCircle, members = circle.state.members): CircleMemberRecord | undefined {
    return members.find((member) => member.identity === this.identityHex);
  }

  private requireMe(circle: OpenCircle): CircleMemberRecord {
    const me = this.myMember(circle);
    if (!me) throw new Error('Not a member of that Circle.');
    return me;
  }

  private writerHex(circle: OpenCircle): string {
    return circle.base.local!.key.toString('hex');
  }

  private requireWritable(circle: OpenCircle): void {
    if (!circle.base.writable) throw new Error('This device is still joining this Circle.');
  }

  private async append(circle: OpenCircle, op: CircleOp): Promise<void> {
    if (circle.needsUpdate) throw new Error('This Circle needs a newer version of the app.');
    this.requireWritable(circle);
    await circle.base.append(op);
    await circle.base.update();
    await this.refreshCircle(circle);
  }

  private circle(key: string): OpenCircle {
    const circle = this.liveCircle(key);
    if (!circle) throw new Error('Not a member of that Circle.');
    return circle;
  }

  /** An open Circle this user hasn't left. */
  private liveCircle(key: string): OpenCircle | undefined {
    const circle = this.circles.get(key);
    return circle?.leaving ? undefined : circle;
  }

  async createCircle(name: string): Promise<CircleSecrets> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('A Circle needs a name.');
    const circle = await this.bootCircle({ namespace: crypto.randomBytes(16).toString('hex'), name: trimmed });
    this.circles.set(circle.secrets.key!, circle);
    await this.append(circle, {
      type: 'create',
      name: trimmed,
      format: this.supportedFormat,
      member: this.membership.intro(circle.base.local!.key),
    });
    this.diag('circle.created', { circle: shortKey(circle.secrets.key) });
    await this.joinTopic(circle);
    return { ...circle.secrets, name: trimmed };
  }

  /** A new invite code, good for one person until `expiresAt` or until it is revoked. */
  createInvite(key: string, expiresAt: number): Promise<{ id: string; code: string; expires: number }> {
    return this.membership.createInvite(key, expiresAt);
  }

  /** The apps `onRecord` reports. Records of other apps still replicate and stay in the view. */
  setRecordApps(apps: string[]): void {
    this.records.setApps(apps);
  }

  /** `keep` makes a `member` record stay after this user leaves, until an admin deletes it. */
  setRecord(
    key: string,
    app: string,
    scope: CircleRecordScope,
    record: string,
    value: unknown,
    options: { keep?: boolean } = {}
  ): Promise<void> {
    return this.records.set(key, app, scope, record, value, options);
  }

  /** With `identity`, an admin deletes a kept record of someone who is no longer a member. */
  deleteRecord(key: string, app: string, scope: CircleRecordScope, record: string, identity?: string): Promise<void> {
    return this.records.delete(key, app, scope, record, identity);
  }

  /** One app's records in a Circle: its `circle` records and every member's. */
  listRecords(key: string, app: string): Promise<CircleRecordEntry[]> {
    return this.records.list(key, app);
  }

  // ---- Chat (ADR 0042) -------------------------------------------------------------------------

  /** Channels with unread counts after this device's read positions. */
  listChannels(key: string, reads: Record<string, CircleReadPosition>, channelMentions: boolean): Promise<CircleChannel[]> {
    return this.chat.listChannels(key, reads, channelMentions);
  }

  listMessages(
    key: string,
    channel: string,
    options: { before?: CircleMessageRef; limit: number }
  ): Promise<{ messages: CircleMessage[]; more: boolean }> {
    return this.chat.listMessages(key, channel, options);
  }

  /** One message of a channel by reference, or null when this view doesn't hold it. */
  getMessage(key: string, channel: string, ref: CircleMessageRef): Promise<CircleMessage | null> {
    return this.chat.getMessage(key, channel, ref);
  }

  /** Post as this user; returns the message's id. */
  postMessage(
    key: string,
    channel: string,
    text: string,
    extras: { shared?: CircleMessageShared; mentions?: CircleMessageMentions; reply?: CircleMessageRef } = {}
  ): Promise<string> {
    return this.chat.postMessage(key, channel, text, extras);
  }

  /** Only the author edits. */
  editMessage(key: string, channel: string, id: string, text: string, mentions?: CircleMessageMentions): Promise<void> {
    return this.chat.editMessage(key, channel, id, text, mentions);
  }

  /** The author or an admin deletes. */
  deleteMessage(key: string, channel: string, author: string, id: string): Promise<void> {
    return this.chat.deleteMessage(key, channel, author, id);
  }

  /** Add or take back this user's reaction. */
  reactMessage(key: string, channel: string, ref: CircleMessageRef, emoji: string, on: boolean): Promise<void> {
    return this.chat.reactMessage(key, channel, ref, emoji, on);
  }

  // ---- Membership ------------------------------------------------------------------------------

  /** Move a Circle to a later format. Builds that can't apply it stop until they update (ADR 0038). */
  async setFormat(key: string, format: number): Promise<void> {
    await this.append(this.circle(key), { type: 'set-format', format });
  }

  revokeInvite(key: string, id: string): Promise<void> {
    return this.membership.revokeInvite(key, id);
  }

  setRole(key: string, identity: string, role: CircleRole): Promise<void> {
    return this.membership.setRole(key, identity, role);
  }

  removeMember(key: string, identity: string): Promise<void> {
    return this.membership.removeMember(key, identity);
  }

  /**
   * Leave a Circle: write this member's removal and stop showing the Circle. It stays open here
   * until an admin confirms the removal, which can be after restarts, then closes and `onRemoved`
   * fires. Main keeps its secrets, marked as leaving, until then.
   */
  async leaveCircle(key: string): Promise<void> {
    const circle = this.circle(key);
    this.requireWritable(circle);
    if (this.myMember(circle)?.role === 'admin' && !hasOtherAdmin(circle.state.members, this.identityHex)) throw new Error(LAST_ADMIN);
    await this.membership.revokeInvitesFrom(circle, this.identityHex);
    circle.leaving = true;
    try {
      await this.append(circle, { type: 'remove-member', identity: this.identityHex });
    } catch (err) {
      circle.leaving = false;
      throw err;
    }
    if (circle.state.members.some((member) => member.identity === this.identityHex)) {
      circle.leaving = false;
      await this.refreshCircle(circle);
      throw new Error(LAST_ADMIN);
    }
    this.diag('circle.leaving', { circle: shortKey(key) });
  }

  /**
   * Delete a Circle whose only member is this user: close it, then purge its cores here. Nothing
   * goes in the log, because no other peer is a member. Main forgets its secrets.
   */
  async deleteCircle(key: string): Promise<void> {
    const circle = this.circle(key);
    const { members } = circle.state;
    if (members.length !== 1 || members[0].identity !== this.identityHex) {
      throw new Error('Only a Circle’s last member can delete it.');
    }
    circle.closing = true;
    let cores: Buffer[];
    try {
      cores = await this.circleCores(circle);
    } catch (err) {
      circle.closing = false;
      throw err;
    }
    await this.closeCircle(circle);
    this.removedDevices.drop(key);
    // A failed purge only leaves encrypted blocks on disk, and main still forgets the key.
    const purged = await this.store.purge(cores, { force: true }).catch((err: unknown): null => {
      this.log('purging a deleted Circle failed', { error: errorName(err) });
      return null;
    });
    this.diag('circle.deleted', { circle: shortKey(key), cores: cores.length, purged: purged?.length ?? 0 });
  }

  /**
   * The cores Autobase can name: first core, writers past and present, and current views. Views
   * from an earlier indexer set aren't listed anywhere, so those stay on disk, still encrypted.
   */
  private async circleCores(circle: OpenCircle): Promise<Buffer[]> {
    const { base } = circle;
    const keys = [base.key, base.core.key];
    if (base.local) keys.push(base.local.key);
    if (base.system) for await (const writer of base.system.list()) keys.push(writer.key);
    for (const view of base._viewStore.getViews()) if (view.core) keys.push(view.core.key);
    return [...new Map(keys.map((coreKey) => [coreKey.toString('hex'), coreKey])).values()];
  }

  private closeRemovedCircle(circle: OpenCircle): void {
    if (circle.closing) return;
    circle.closing = true;
    const key = circle.secrets.key!;
    this.diag(circle.leaving ? 'circle.left' : 'circle.removed-here', { circle: shortKey(key) });
    // Called from inside Autobase's update, so the close waits for that turn to finish.
    setImmediate(() => {
      this.closeCircle(circle)
        .then(() => this.options.onRemoved?.(key))
        .catch((err: unknown) => this.log('closing a removed Circle failed', { error: errorName(err) }));
    });
  }

  private async closeCircle(circle: OpenCircle): Promise<void> {
    this.circles.delete(circle.secrets.key!);
    if (circle.member) await circle.member.close();
    await this.swarm.leave(circle.base.discoveryKey);
    await circle.base.close();
    this.peers.refresh();
    this.changed();
  }

  /** Stop waiting for an admin. Nothing is kept: a device isn't in a Circle until it's admitted. */
  cancelJoin(): void {
    this.stopJoin?.();
  }

  /**
   * Join with an invite code. `onPaired` fires once an admin has admitted this device, after
   * which cancelling does nothing. Resolves once the Circle is writable here or the wait runs
   * out, with the secrets main must keep. Rejects when the invite is refused or the join is
   * cancelled.
   */
  async joinCircle(code: string): Promise<CircleSecrets> {
    let invite: Buffer;
    try {
      invite = z32.decode(code.trim());
    } catch {
      throw new Error('That isn’t a Circle invite.');
    }
    const started = Date.now();
    let candidate: BlindCandidate | null = null;
    let stopped = false;
    const cancelled = new Promise<never>((_resolve, reject) => {
      this.stopJoin = () => {
        stopped = true;
        void candidate?.close();
        this.diag('join.cancelled', { ms: Date.now() - started });
        reject(new Error('Join cancelled.'));
      };
    });
    cancelled.catch((): undefined => undefined);

    const namespace = crypto.randomBytes(16).toString('hex');
    const local = Autobase.getLocalCore(this.store.namespace(namespace));
    await local.ready();
    const writer = local.key;
    await local.close();
    if (stopped) throw new Error('Join cancelled.');

    this.diag('join.request', {});
    const asking: BlindCandidate = this.pairing.addCandidate({
      invite,
      userData: Buffer.from(JSON.stringify({ ...this.membership.intro(writer), format: this.supportedFormat })),
      onadd: async () => undefined,
    });
    candidate = asking;
    const refused = new Promise<never>((_resolve, reject) => {
      asking.request.once('rejected', (err: Error) => {
        void asking.close();
        this.diag('join.refused', { code: (err as Error & { code?: string }).code ?? null, ms: Date.now() - started });
        reject(new Error(refusalMessage(err)));
      });
    });
    const paired = await Promise.race([asking.pairing, refused, cancelled]).finally(() => {
      this.stopJoin = null;
    });
    if (!paired) throw new Error('The invite was not answered.');
    const secrets: CircleSecrets = {
      namespace,
      key: paired.key.toString('hex'),
      encryptionKey: paired.encryptionKey.toString('hex'),
    };
    this.diag('join.paired', { circle: shortKey(secrets.key), ms: Date.now() - started });
    this.options.onPaired?.(secrets);
    // Joining again before an admin confirmed the leave: the new membership replaces it.
    const left = this.circles.get(secrets.key!);
    if (left?.leaving) await this.closeCircle(left);
    await this.releaseLocalWriter(paired.key);
    await this.openCircle(secrets);
    const circle = this.circle(secrets.key!);
    const writable = await this.untilWritable(circle);
    this.diag(writable ? 'join.writable' : 'join.not-writable', {
      circle: shortKey(secrets.key),
      ms: Date.now() - started,
      members: circle.state.members.length,
    });
    return { ...secrets, name: circle.state.name };
  }

  /**
   * Autobase keeps the writer it last used under the Circle's first core, whichever namespace
   * opened it. After leaving, that writer is removed, so a join would open it and never write.
   */
  private async releaseLocalWriter(key: Buffer): Promise<void> {
    const bootstrap = this.store.get({ key, active: false });
    await bootstrap.ready();
    await bootstrap.setUserData('autobase/local', null);
    await bootstrap.close();
  }

  /** False when the wait ran out; the Circle stays open and can still become writable later. */
  private async untilWritable(circle: OpenCircle): Promise<boolean> {
    if (circle.base.writable) return true;
    let timer: NodeJS.Timeout | undefined;
    const writable = await new Promise<boolean>((resolve) => {
      circle.base.once('writable', () => resolve(true));
      timer = setTimeout(() => resolve(false), JOIN_WRITABLE_MS);
      timer.unref();
    });
    clearTimeout(timer);
    await this.refreshCircle(circle);
    return writable;
  }

  // ---- Shared models (ADR 0034) --------------------------------------------------------------

  /** Publish or replace this user's offer in a Circle. */
  async publishOffer(key: string, offer: CircleOffer): Promise<void> {
    await this.append(this.circle(key), { type: 'offer', offer });
    this.diag('offer.published', {
      circle: shortKey(key),
      models: offer.models.map((model) => model.id),
      available: offer.available,
      away: offer.away,
    });
  }

  async withdrawOffer(key: string): Promise<void> {
    await this.append(this.circle(key), { type: 'withdraw-offer' });
    this.diag('offer.withdrawn', { circle: shortKey(key) });
  }

  /** Where this user's gateway forwards to; null stops serving without touching offers. */
  setShareUpstream(upstream: GatewayUpstream | null, limits?: CircleLimits): void {
    this.links.setShareUpstream(upstream, limits);
  }

  /** What this user's service gateway serves; replaces what it served before. */
  setServiceSharing(sharing: ServiceSharing): void {
    this.links.setServiceSharing(sharing);
  }

  /**
   * Call a service a member shares (ADR 0048 §3). Rejects when they aren't connected; the
   * consumer's listener says the provider is offline (§11).
   */
  requestService(
    key: string,
    provider: string,
    request: Omit<ServiceRequest, 'id' | 'circle'>,
    signal?: AbortSignal
  ): Promise<SharedModelResponse> {
    return this.links.requestService(key, provider, request, signal);
  }

  /**
   * Ask a member's gateway for one of their shared models. Rejects when they aren't connected;
   * the router treats that as unreachable (ADR 0033 §6).
   */
  requestSharedModel(key: string, provider: string, request: SharedModelCall, signal?: AbortSignal): Promise<SharedModelResponse> {
    return this.links.requestSharedModel(key, provider, request, signal);
  }

  /**
   * How much of a Circle's view is ordered for good. View blocks at or past `signedLength` are
   * unconfirmed: a majority of the indexers (the admins' devices) haven't acked them yet, so
   * they can still be reordered (docs/circles-autobase-confirmation.md). `indexers` counts the
   * active indexers in the view: a newly promoted admin's device joins it only once its first ack
   * is applied. `indexer` is Autobase's `isIndexer`, which is also true for a while when this
   * device is only a pending indexer, so it is not a sign that it counts yet.
   */
  confirmation(key: string): { indexers: number; indexer: boolean; length: number; signedLength: number } {
    const circle = this.circle(key);
    return {
      indexers: circle.base.system?.indexers.length ?? 0,
      indexer: circle.base.isIndexer,
      length: circle.view.core.length,
      signedLength: circle.view.core.signedLength,
    };
  }

  setName(name: string): void {
    this.name = name.trim() || this.name;
  }

  snapshot(): CirclesSnapshot {
    const online = this.peers.online();
    const me = this.identityHex;
    const open = [...this.circles.values()];
    const circles: CircleSnapshot[] = open.filter((circle) => !circle.leaving).map((circle) => {
      const mine = this.myMember(circle);
      return {
        key: circle.secrets.key!,
        name: circle.state.name,
        myRole: mine?.role ?? null,
        needsUpdate: circle.needsUpdate,
        format: circle.state.format,
        writable: circle.base.writable,
        indexers: circle.base.system?.indexers.length ?? 0,
        members: circle.state.members.map((member) => ({
          identity: member.identity,
          name: member.name,
          role: member.role,
          isMe: member.identity === me,
          online: member.identity === me || online.has(member.device),
        })),
        invites: circle.state.invites.map((invite) => ({
          id: invite.id,
          expires: invite.expires,
          revoked: Boolean(invite.revoked),
          used: Boolean(invite.usedBy),
        })),
        offers: circle.state.offers.flatMap((offer) => {
          const provider = circle.state.members.find((member) => member.identity === offer.identity);
          if (!provider) return [];
          return [
            {
              identity: offer.identity,
              name: provider.name,
              isMine: offer.identity === me,
              models: offer.models,
              available: offer.available,
              away: offer.away,
              online: offer.identity === me || online.has(provider.device),
            },
          ];
        }),
      };
    });
    const leaving = open.filter((circle) => circle.leaving).map((circle) => ({ key: circle.secrets.key!, name: circle.state.name }));
    return { identity: me, circles, ...(leaving.length ? { leaving } : {}) };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.links.close();
    this.tunnels.closeAll();
    this.peers.close();
    await this.pairing.close();
    await this.swarm.destroy();
    for (const circle of this.circles.values()) await circle.base.close();
    await this.folders.close();
    await this.store.close();
  }
}
