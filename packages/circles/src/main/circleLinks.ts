/**
 * The gateway links between this device and its peers: the inference link (ADR 0034 §2) and the
 * service link (ADR 0048 §1), this side's gateway for each, and what this user shares through
 * them. Main sets what is shared; who may call it comes from the Circle.
 */
import type { SecretStream } from 'hyperswarm';
import {
  parseServiceOffer,
  SERVICES_APP,
  shortKey,
  type CircleDayUsage,
  type CircleLimits,
  type CircleServing,
} from '../shared';
import { addressClass } from './addressClass';
import { GatewayLink, onLinkOpen, type LinkGateway, type LinkSpec } from './gatewayLink';
import { INFERENCE_LINK, type InferenceLink, type SharedModelResponse } from './inferenceChannel';
import { InferenceGateway, type GatewayRequest, type GatewayUpstream } from './inferenceGateway';
import type { ServiceSharing, SharedModelCall } from './networkMessages';
import type { OpenCircle } from './openCircle';
import { SERVICE_LINK, type ServiceLink } from './serviceChannel';
import { ServiceGateway, type ServiceGrantKeys, type ServiceRequest, type ServiceUpstream } from './serviceGateway';

/** What the links use of a connected device. */
export interface LinkPeer {
  connection: SecretStream;
  replicating: boolean;
  inference: InferenceLink | null;
  services: ServiceLink | null;
}

export interface CircleLinksOptions {
  /** This user's identity key, in hex. */
  identity: string;
  /** A connected device, by device key. */
  peer: (device: string) => LinkPeer | undefined;
  /** An open Circle this user hasn't left; throws when there is none. */
  circle: (key: string) => OpenCircle;
  /** The same, or undefined. */
  liveCircle: (key: string) => OpenCircle | undefined;
  usage?: CircleDayUsage;
  onUsage?: (served: CircleDayUsage | undefined, serving: CircleServing) => void;
  serviceUsage?: CircleDayUsage;
  onServiceUsage?: (served: CircleDayUsage) => void;
  log: (message: string, data?: Record<string, unknown>) => void;
  diag: (event: string, data?: Record<string, unknown>) => void;
}

/**
 * One kind of gateway link a peer can have: its spec, this side's gateway, and the peer's slot
 * for it. Diagnostics events take their prefixes from `spec.events`.
 */
interface LinkKind<R extends { id: number; circle: string }> {
  spec: LinkSpec<R>;
  gateway: LinkGateway<R>;
  get(peer: LinkPeer): GatewayLink<R> | null;
  set(peer: LinkPeer, link: GatewayLink<R> | null): void;
}

const grantKey = (circle: string, service: string, identity: string): string => `${circle}/${service}/${identity}`;

export class CircleLinks {
  private readonly gateway: InferenceGateway;
  private readonly serviceGateway: ServiceGateway;
  /** The two links, which work alike. */
  private readonly inferenceLink: LinkKind<GatewayRequest>;
  private readonly serviceLink: LinkKind<ServiceRequest>;
  /** This user's model server, when they share; main sets it. */
  private shareUpstream: GatewayUpstream | null = null;
  /** Members' keys for this user's services, by `circle/service/identity`; main sets them. */
  private serviceGrants = new Map<string, ServiceGrantKeys>();
  private serviceUpstreams = new Map<string, ServiceUpstream>();

  constructor(private readonly options: CircleLinksOptions) {
    const { identity, liveCircle, log, diag } = options;
    this.gateway = new InferenceGateway({
      diag,
      offerFor: (key) => liveCircle(key)?.state.offers.find((offer) => offer.identity === identity) ?? null,
      memberFor: (key, device) => this.memberOfDevice(key, device),
      upstream: () => this.shareUpstream,
      log,
      usage: options.usage,
      onUsage: options.onUsage,
    });
    this.serviceGateway = new ServiceGateway({
      diag,
      memberFor: (key, device) => this.memberOfDevice(key, device),
      offerFor: (key, service) => this.myServiceOffer(key, service),
      grantFor: (key, service, member) => this.serviceGrants.get(grantKey(key, service, member)) ?? null,
      upstream: (service) => this.serviceUpstreams.get(service) ?? null,
      log,
      usage: options.serviceUsage,
      onUsage: (served) => options.onServiceUsage?.(served),
    });
    this.inferenceLink = {
      spec: INFERENCE_LINK,
      gateway: this.gateway,
      get: (peer) => peer.inference,
      set: (peer, link) => {
        peer.inference = link;
      },
    };
    this.serviceLink = {
      spec: SERVICE_LINK,
      gateway: this.serviceGateway,
      get: (peer) => peer.services,
      set: (peer, link) => {
        peer.services = link;
      },
    };
  }

  /** Accept links the other side opens on a new connection. */
  listen(device: string, connection: SecretStream): void {
    for (const kind of [this.inferenceLink, this.serviceLink] as const) {
      onLinkOpen(connection, kind.spec.protocol, () => this.attachLink(kind, device, 'remote'));
    }
  }

  /** Open both links with a known device, unless they are already open. */
  attach(device: string): void {
    this.attachLink(this.inferenceLink, device, 'local');
    this.attachLink(this.serviceLink, device, 'local');
  }

  /** Open a gateway link of `kind` with a known device, unless it is already open. */
  private attachLink<R extends { id: number; circle: string }>(kind: LinkKind<R>, device: string, opener: 'local' | 'remote'): void {
    const event = kind.spec.events.link;
    const peer = this.options.peer(device);
    if (!peer?.replicating) {
      // A remote open from a device not known here is turned down by Protomux.
      if (opener === 'remote') this.options.diag(`${event}.refused-unknown`, { device: shortKey(device), connected: Boolean(peer) });
      return;
    }
    const current = kind.get(peer);
    if (current && !current.closed) return;
    const link = GatewayLink.attach(
      kind.spec,
      peer.connection,
      device,
      kind.gateway,
      () => {
        if (kind.get(peer) === link) kind.set(peer, null);
      },
      this.options.diag
    );
    if (link) this.options.diag(`${event}.attach`, { device: shortKey(device), opener });
    kind.set(peer, link);
  }

  /** Who a device belongs to in a Circle this device has open, or null. */
  private memberOfDevice(key: string, device: string): string | null {
    return this.options.liveCircle(key)?.state.members.find((member) => member.device === device)?.identity ?? null;
  }

  /** This user's offer of `service` in a Circle, read from the Circle's records. */
  private myServiceOffer(key: string, service: string): { available: boolean } | null {
    const circle = this.options.liveCircle(key);
    if (!circle) return null;
    for (const record of circle.records.values()) {
      if (record.app !== SERVICES_APP || record.scope !== 'member' || record.key !== service) continue;
      if (record.identity !== this.options.identity) continue;
      const offer = parseServiceOffer(record.value);
      return offer ? { available: offer.available } : null;
    }
    return null;
  }

  /** Where this user's gateway forwards to; null stops serving without touching offers. */
  setShareUpstream(upstream: GatewayUpstream | null, limits?: CircleLimits): void {
    this.shareUpstream = upstream;
    this.gateway.setLimits(limits ?? null);
    let host: string | null = null;
    let port: string | null = null;
    try {
      if (upstream) ({ hostname: host, port } = new URL(upstream.baseUrl));
    } catch {
      host = 'unparseable';
    }
    this.options.diag('share.upstream', { set: Boolean(upstream), addr: host === 'localhost' ? 'loopback' : addressClass(host), port, apiKey: Boolean(upstream?.apiKey) });
  }

  /** What this user's service gateway serves; replaces what it served before. */
  setServiceSharing(sharing: ServiceSharing): void {
    this.serviceUpstreams = new Map(Object.entries(sharing.upstreams));
    this.serviceGrants = new Map(
      sharing.grants.map((grant) => [
        grantKey(grant.circle, grant.service, grant.identity),
        { read: grant.read, ...(grant.write ? { write: grant.write } : {}) },
      ])
    );
    this.options.diag('service.sharing', { services: this.serviceUpstreams.size, grants: this.serviceGrants.size });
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
    return this.request(this.serviceLink, key, provider, request, signal);
  }

  /**
   * Ask a member's gateway for one of their shared models. Rejects when they aren't connected;
   * the router treats that as unreachable (ADR 0033 §6).
   */
  requestSharedModel(key: string, provider: string, request: SharedModelCall, signal?: AbortSignal): Promise<SharedModelResponse> {
    return this.request(this.inferenceLink, key, provider, request, signal);
  }

  /** Send `request` over the `kind` link to `provider`'s device in Circle `key`. */
  private request<R extends { id: number; circle: string }>(
    kind: LinkKind<R>,
    key: string,
    provider: string,
    request: Omit<R, 'id' | 'circle'>,
    signal?: AbortSignal
  ): Promise<SharedModelResponse> {
    const member = this.options.circle(key).state.members.find((candidate) => candidate.identity === provider);
    const peer = member ? this.options.peer(member.device) : undefined;
    const link = peer ? kind.get(peer) : null;
    if (!link) {
      this.options.diag(`${kind.spec.events.call}.no-link`, {
        circle: shortKey(key),
        provider: shortKey(provider),
        member: Boolean(member),
        connected: Boolean(peer),
        replicating: peer?.replicating ?? false,
      });
      return Promise.reject(new Error('The provider is not connected.'));
    }
    return link.request({ ...request, circle: key } as Omit<R, 'id'>, signal);
  }

  /** For the health record. */
  stats(): Record<string, unknown> {
    return {
      gateway: this.gateway.stats(),
      serviceGateway: { ...this.serviceGateway.stats(), services: this.serviceUpstreams.size, grants: this.serviceGrants.size },
      sharing: Boolean(this.shareUpstream),
    };
  }

  close(): void {
    this.gateway.close();
    this.serviceGateway.close();
  }
}
