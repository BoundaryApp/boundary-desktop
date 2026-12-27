/** A Circle this device has open, as `CircleNetwork` keeps it. */
import type Autobase from 'autobase';
import type { BlindMember } from 'blind-pairing';
import type Hyperbee from 'hyperbee';
import type { ChatScan } from './circleChat';
import type { CircleInviteRecord, CircleMemberRecord, CircleOfferRecord, CircleOp } from './circleOps';
import type { ReactionIndex } from './circleReactions';
import type { CircleRecordEntry, CircleSecrets } from './networkMessages';

/** How often a Circle's work ran, to show work that repeats without changing anything. */
export interface CircleCounts {
  /** Autobase `update` events. */
  updates: number;
  /** Re-reads of the view (refreshCircle). */
  refreshes: number;
  /** Record and chat scans that finished. */
  scans: number;
  /** Scans waiting behind the one running. */
  scansQueued: number;
  /** Calls to apply, and the nodes they were given. Autobase reapplies unconfirmed nodes. */
  applies: number;
  appliedNodes: number;
}

export interface OpenCircle {
  secrets: CircleSecrets;
  base: Autobase<Hyperbee>;
  view: Hyperbee;
  member: BlindMember | null;
  /** Read from the view after each update. */
  state: {
    name: string;
    format: number;
    members: CircleMemberRecord[];
    invites: CircleInviteRecord[];
    offers: CircleOfferRecord[];
  };
  /** Autobase stopped applying at a format this build can't apply. */
  needsUpdate: boolean;
  /** Each record seen by the last scan, by view key, to tell what changed. */
  records: Map<string, CircleRecordEntry>;
  /** Reactions from `records`. */
  reactions: ReactionIndex;
  /** Messages whose reactions changed since the last chat scan; the next one reports them. */
  changedReactions: { channel: string; author: string; id: string }[];
  /** Follows the chat across updates. */
  chat: ChatScan;
  /** The scan in progress; scans run one at a time. */
  scan: Promise<void>;
  /** The last state written to diagnostics, to log changes only. */
  lastDiag: string;
  /** Running totals since the Circle opened, for the heartbeat. */
  counts: CircleCounts;
  /** Leaving or being removed: this device's own removal closes the Circle only once. */
  closing: boolean;
  /**
   * This user left, and the Circle stays open, out of the snapshot, until an admin confirms it.
   * Until then the removal is only in this device's log, so it has to stay online to send it.
   */
  leaving: boolean;
  /** Whether each removal `apply` saw was the member leaving, by identity. */
  departures: Map<string, boolean>;
}

/** What the modules split out of `CircleNetwork` use to read and write a Circle. */
export interface CircleAccess {
  /** This user's identity key, in hex. */
  identity: string;
  /** An open Circle this user hasn't left; throws when there is none. */
  circle(key: string): OpenCircle;
  /** Write an operation, and re-read the view with it applied. */
  append(circle: OpenCircle, op: CircleOp): Promise<void>;
  /** This user's entry in a Circle's member list. */
  myMember(circle: OpenCircle): CircleMemberRecord | undefined;
  /** The same; throws when this user isn't in the list. */
  requireMe(circle: OpenCircle): CircleMemberRecord;
}

/** Values under a key prefix of a Hyperbee. */
export async function listPrefix(bee: Hyperbee, prefix: string): Promise<unknown[]> {
  const values: unknown[] = [];
  for await (const entry of bee.createReadStream({ gte: prefix, lt: `${prefix}\xff` })) values.push(entry.value);
  return values;
}
