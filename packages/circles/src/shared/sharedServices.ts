/**
 * Shared services as Twenty's page shows them (ADR 0048). No key or token ever appears here.
 */
import type { ServiceCredential, ShareLevel } from './serviceOffers';

/**
 * Where a hosted instance stands on member keys (ADR 0072 §3, ADR 0076). Null for this Mac's own
 * server, and where they can't be offered (the agent stack isn't on this Mac). `askable` until the
 * provider gives the owner's sign-in, for an add-on that can share on the instance's own keys
 * instead (Twenty); `required` for one that can't, which is shared only after the sign-in; `saved`
 * once it is kept; `refused` when the server later refused it, so the provider must sign in again.
 */
export type OwnerSignIn = 'askable' | 'required' | 'saved' | 'refused' | null;

/** One Circle this user could share one of their Twenty workspaces with, and how they share it there. */
export interface SharingCircle {
  /** The workspace's service id: `twenty.main` for this Mac's Twenty, `twenty.<slug>` for a hosted one. */
  service: string;
  /** Whose key members' calls use: keys minted for each member, or the workspace's own (ADR 0072 §3). */
  credential: ServiceCredential;
  ownerSignIn: OwnerSignIn;
  /**
   * **Works while I'm offline** can be turned on for members here (ADR 0072 §7): a hosted
   * workspace with member keys whose manifest lets members hold them.
   */
  handout: boolean;
  circle: string;
  circleName: string;
  /** Null while this user doesn't share in this Circle. */
  offer: { levels: ShareLevel[]; away: boolean; available: boolean } | null;
  /** The other members, with the access each has now and today's calls. */
  members: Array<{
    identity: string;
    name: string;
    level: ShareLevel | null;
    callsToday: number;
    /** **Works while I'm offline** is on: they hold their own keys. */
    offline: boolean;
  }>;
}

/** A workspace another member shares with this user. */
export interface OfferedService {
  circle: string;
  circleName: string;
  provider: string;
  providerName: string;
  online: boolean;
  /** The offer's key in the provider's `services` record. */
  service: string;
  name: string;
  /** What the provider allows in this Circle; each member's own grant may be less. */
  levels: ShareLevel[];
  /** Whose key the member's calls use in Twenty: their own, or the provider's (ADR 0072 §3). */
  credential: ServiceCredential;
  available: boolean;
  /** Set while this user has **Use in my agent** on: the agents see `crm-<slug>`, or `entry` for another add-on. */
  slug: string | null;
  /**
   * The agent entry a used service of an add-on other than Twenty registers as, such as
   * `budget-<slug>`, from the add-on's manifest (ADR 0076). Left out for Twenty: `crm-<slug>`.
   */
  entry?: string;
  /**
   * The access a used service of an add-on other than Twenty registers with; set with `entry`.
   * Twenty's page reads a used workspace's access from its own workspaces.
   */
  access?: ShareLevel;
  /** Their agent reaches the workspace with keys the provider handed them, not through the provider's Mac. */
  direct: boolean;
  /** This user marked the provider **Trusted**; otherwise their agent asks before each change (ADR 0048 §7). */
  trusted: boolean;
  /**
   * Set on a used service whose Circle this user left, deleted or was removed from, while the
   * stack hasn't unregistered it yet. Names and levels are gone with the Circle; only **Stop
   * using** applies.
   */
  gone?: boolean;
}

export interface SharedServicesView {
  sharing: SharingCircle[];
  offered: OfferedService[];
}

/** A hosted workspace owner's sign-in, so Boundary can mint a key for each member. */
export interface ServiceOwnerLoginInput {
  service: string;
  email: string;
  password: string;
}

/** Share a Twenty workspace in a Circle, or change how. */
export interface ServiceShareInput {
  circle: string;
  /** The workspace's service id; this Mac's Twenty when left out. */
  service?: string;
  /** Members may make changes, for those given it; otherwise everyone only looks things up. */
  write: boolean;
  away: boolean;
  /** By identity: the level to give, or null to take access away. Members left out stay as they are. */
  members: Record<string, ShareLevel | null>;
  /** By identity: **Works while I'm offline** on or off. Members left out stay as they are. */
  offline?: Record<string, boolean>;
}
