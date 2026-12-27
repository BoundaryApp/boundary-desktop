/**
 * The provider's side of shared services in main (ADR 0048 §2, §4, §9; ADR 0072 §3–4): offers
 * written to a Circle's records, and the grants behind them. A grant uses member keys, minted in
 * Twenty for that member and kept encrypted on this Mac, or the instance's own keys, which the
 * grant doesn't store: they are read from the instance when the gateway is given its grants.
 * Either way the tokens reach the network process's gateway in memory only, never a Circle's log
 * or the renderer.
 *
 * Changes run one at a time, so two grants made together can't lose each other's keys. Taking
 * access away stops the gateway first and revokes member keys in Twenty after; a revoke that
 * fails is kept and tried again on the next sync, each service on its own, so one workspace that
 * refuses doesn't hold up another's. Grants for people no longer in the grant's Circle, and for
 * Circles this user has left, are dropped the same way on each sync.
 *
 * **Works while I'm offline** (ADR 0072 §7), per member-key grant of a hosted workspace whose
 * manifest allows it: the member's own keys go to that member in a peer signal, so their agent
 * reaches the workspace directly. Peer signals aren't kept, so the hand-out is sent again on each
 * start and whenever the member comes online, until they answer. Taking it back mints new keys
 * for the gateway, revokes the handed-out ones and tells the member, again until they answer.
 */
import {
  LOCAL_TWENTY_SERVICE,
  parseServiceOffer,
  SERVICE_KEYS_TOPIC,
  SERVICE_KEYS_WITHDRAWN_TOPIC,
  type ServiceKeysAck,
  type ServiceKeysPayload,
  serviceCredential,
  shortKey,
  type ServiceCredential,
  type ServiceOfferRecord,
  type ShareLevel,
} from '../shared';
import { createSerialQueue } from '../shared/utils';
import type { ServiceGrantEntry, ServiceSharing } from './networkMessages';
import type { ServiceUpstream } from './serviceGateway';
import { errorName } from './errorKind';

/** A key a service minted for one member. */
export interface MintedKey {
  id: string;
  token: string;
}

/** A grant's keys. A `write` grant has both, so unattended runs keep a read key. */
export interface MemberKeys {
  read: MintedKey;
  write?: MintedKey;
}

interface GrantBase {
  circle: string;
  service: string;
  identity: string;
  level: ShareLevel;
}

/**
 * Access through keys minted for the member (ADR 0048 §4). Grants saved before ADR 0072 have no
 * `credential` and are all of this kind.
 */
export interface MemberKeyGrant extends GrantBase {
  credential?: 'member';
  read: MintedKey;
  write?: MintedKey;
  /**
   * **Works while I'm offline** is on (ADR 0072 §7): the member holds these keys and reaches the
   * workspace at `url` directly. `acked` once the member answered the hand-out of these keys.
   */
  offline?: { url: string; acked?: boolean };
}

/** Access through the instance's own keys (ADR 0072 §3), which the grant doesn't hold. */
export interface InstanceGrant extends GrantBase {
  credential: 'instance';
}

/** One member's access to one service in one Circle. */
export type StoredServiceGrant = MemberKeyGrant | InstanceGrant;

/** The instance's own tokens for a service shared with them; a level without a key is left out. */
export interface InstanceKeys {
  read?: string;
  write?: string;
}

/**
 * Who is in each Circle this device keeps, for dropping grants (ADR 0048 §9). A Circle left out
 * is one this user has left. `null` members means the list can't be trusted yet (joining,
 * catching up, or a format this build can't apply), so its grants stay as they are.
 */
export type CircleMembership = Record<string, readonly string[] | null>;

/** A member key whose revoke hasn't gone through yet, and the service it was minted in. */
export interface QueuedRevoke {
  service: string;
  id: string;
}

/** A member told to stop using handed-out keys, until they answer. */
export interface PendingWithdrawal {
  circle: string;
  service: string;
  identity: string;
}

/** What main keeps, encrypted. */
export interface ServiceGrantsState {
  grants: StoredServiceGrant[];
  revoke: QueuedRevoke[];
  withdrawn: PendingWithdrawal[];
}

/**
 * The state as saved by any build. Builds before member keys for hosted workspaces queued bare
 * key ids, which were all minted in this Mac's Twenty.
 */
export interface StoredServiceGrantsState {
  grants: StoredServiceGrant[];
  revoke: Array<QueuedRevoke | string>;
  /** Builds before **Works while I'm offline** keep none. */
  withdrawn?: PendingWithdrawal[];
}

/** The saved state in the current shape: a bare queued id is `twenty.main`'s. */
function normalizeGrantsState(stored: StoredServiceGrantsState): ServiceGrantsState {
  return {
    grants: stored.grants,
    revoke: stored.revoke.flatMap((entry): QueuedRevoke[] => {
      if (typeof entry === 'string') return entry ? [{ service: LOCAL_TWENTY_SERVICE, id: entry }] : [];
      return entry && typeof entry.service === 'string' && typeof entry.id === 'string' ? [entry] : [];
    }),
    withdrawn: stored.withdrawn ?? [],
  };
}

export interface SharedServicesDeps {
  load(): Promise<StoredServiceGrantsState>;
  save(state: ServiceGrantsState): Promise<void>;
  /**
   * Whether this Mac can mint keys for members in a hosted workspace (ADR 0072 §3): the
   * provider gave Boundary the workspace owner's sign-in. This Mac's own Twenty always can.
   */
  mintsMemberKeys(service: string): boolean;
  /** Mints keys named `name` (what Twenty shows as a record's creator) in `service`. */
  mintKeys(service: string, name: string, level: ShareLevel): Promise<MemberKeys>;
  /** Revokes keys minted in `service`. A key the service no longer has counts as revoked. */
  revokeKeys(service: string, ids: string[]): Promise<void>;
  /**
   * Called once a service holds no grants and no queued revokes after access to it was taken
   * away, so the app can forget what it kept only for sharing it.
   */
  released?(service: string): Promise<void>;
  /** Where the gateway reaches a service on this Mac, or null when it can't be served now. */
  upstreamFor(service: string): Promise<ServiceUpstream | null>;
  /**
   * Readies an instance to be served at `levels` before its keys are checked, such as turning on
   * Actual's token-checked listeners and serving a budget read-write. Throws when it can't, and
   * the offer or grant then fails with that sentence.
   */
  prepare?(service: string, levels: ShareLevel[]): Promise<void>;
  /**
   * Called after a change to the grants of `changed` is saved and the gateway told, with every
   * grant now held, so the app can stop what only those grants needed; also after an offer or
   * grant fails once `prepare` ran. Each sync calls it too, with only what it dropped in
   * `changed` (often nothing), so a follow-up that failed earlier is tried again. A failure is
   * logged.
   */
  afterChange?(changed: string[], grants: Array<{ service: string; level: ShareLevel }>): Promise<void>;
  /** The instance's own keys for a service shared with them, or null when it has none here. */
  instanceKeys(service: string): Promise<InstanceKeys | null>;
  setOffer(circle: string, service: string, offer: ServiceOfferRecord): Promise<void>;
  deleteOffer(circle: string, service: string): Promise<void>;
  /** Hands the gateway what it serves. Does nothing while Circles aren't running. */
  push(sharing: ServiceSharing): Promise<void>;
  /**
   * Where members reach `service` directly when they hold their own keys (ADR 0072 §7): a hosted
   * workspace whose manifest allows handing keys out, with member keys. Null when it can't be.
   */
  handout?(service: string): Promise<{ url: string } | null>;
  /** Sends a peer signal to one member of a Circle. False when Circles aren't running. */
  send?(circle: string, identity: string, topic: string, payload: unknown): boolean;
  /** Metadata only. */
  log(message: string, data?: Record<string, unknown>): void;
}

export interface GrantInput {
  circle: string;
  service: string;
  identity: string;
  /** For the key's name: `<member name> · <Circle name>` (spec decision 2). */
  memberName: string;
  circleName: string;
  level: ShareLevel;
}

const KEY_NAME_MAX = 100;

const sameGrant = (grant: StoredServiceGrant, circle: string, service: string, identity?: string): boolean =>
  grant.circle === circle && grant.service === service && (identity === undefined || grant.identity === identity);

const isInstance = (grant: StoredServiceGrant): grant is InstanceGrant => grant.credential === 'instance';

/** The member keys a grant holds; none for a grant that uses the instance's own keys. */
const keyIds = (grant: StoredServiceGrant): string[] =>
  isInstance(grant) ? [] : grant.write ? [grant.read.id, grant.write.id] : [grant.read.id];

/** Who a member key grant names in its key, for the switch to member keys. */
export type GrantNames = (circle: string, identity: string) => { memberName: string; circleName: string } | null;

/**
 * A grant lowered to `read`; a member-key grant drops its write key. One the member holds is
 * handed out again at `read`, so their agent registers with the read key alone.
 */
function lowered(grant: StoredServiceGrant): StoredServiceGrant {
  if (isInstance(grant)) return { ...grant, level: 'read' };
  const { write: _write, ...rest } = grant;
  return { ...rest, level: 'read', ...(grant.offline ? { offline: { url: grant.offline.url } } : {}) };
}

/** A member-key grant whose keys the member holds. */
const isHandedOut = (grant: StoredServiceGrant): grant is MemberKeyGrant & { offline: { url: string; acked?: boolean } } =>
  !isInstance(grant) && grant.offline !== undefined;

/** The hand-out of a grant's keys. */
function handoutPayload(grant: MemberKeyGrant & { offline: { url: string } }): ServiceKeysPayload {
  return {
    service: grant.service,
    level: grant.level,
    url: grant.offline.url,
    read: { id: grant.read.id, token: grant.read.token },
    ...(grant.level === 'write' && grant.write ? { write: { id: grant.write.id, token: grant.write.token } } : {}),
  };
}

const sameWithdrawal = (a: PendingWithdrawal, b: PendingWithdrawal): boolean =>
  a.circle === b.circle && a.service === b.service && a.identity === b.identity;

/** The text a provider sees when an instance lacks the key a level needs (ADR 0072 §4). */
const MISSING_KEY_TEXT: Record<ShareLevel, string> = {
  read: 'Add a read-only key to this workspace before you share it. Every share lets members look things up.',
  write: 'Add a read-write key to this workspace before you let members make changes.',
};

/** Throws unless `keys` has a key for each of `levels`. */
function requireInstanceKeys(keys: InstanceKeys | null, levels: readonly ShareLevel[]): void {
  for (const level of levels) if (!keys?.[level]) throw new Error(MISSING_KEY_TEXT[level]);
}

/** The name a member's key carries in Twenty. */
export function memberKeyName(memberName: string, circleName: string): string {
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
  return `${clean(memberName) || 'Member'} · ${clean(circleName) || 'Circle'}`.slice(0, KEY_NAME_MAX);
}

/**
 * What the gateway needs: an upstream for each granted service it can reach, and the tokens. A
 * grant that uses the instance's own keys gets them now, read from the instance; one whose
 * read-only key has gone is left out, so the gateway refuses it.
 */
async function sharingFor(
  grants: StoredServiceGrant[],
  deps: Pick<SharedServicesDeps, 'upstreamFor' | 'instanceKeys'>
): Promise<ServiceSharing> {
  const upstreams: Record<string, ServiceUpstream> = {};
  const instanceKeys = new Map<string, InstanceKeys | null>();
  for (const service of new Set(grants.map((grant) => grant.service))) {
    const upstream = await deps.upstreamFor(service);
    if (upstream) upstreams[service] = upstream;
    if (grants.some((grant) => grant.service === service && isInstance(grant))) {
      instanceKeys.set(service, await deps.instanceKeys(service));
    }
  }
  const entries: ServiceGrantEntry[] = [];
  for (const grant of grants) {
    const at = { circle: grant.circle, service: grant.service, identity: grant.identity };
    if (!isInstance(grant)) {
      entries.push({ ...at, read: grant.read.token, ...(grant.write ? { write: grant.write.token } : {}) });
      continue;
    }
    const keys = instanceKeys.get(grant.service);
    if (!keys?.read) continue;
    entries.push({ ...at, read: keys.read, ...(grant.level === 'write' && keys.write ? { write: keys.write } : {}) });
  }
  return { upstreams, grants: entries };
}

/** What a log line says about a failure: its kind, and the `reason` the app's own key errors carry. Never its message. */
function failure(error: unknown): { error: string; reason?: string } {
  const reason = (error as { reason?: unknown } | null | undefined)?.reason;
  return { error: errorName(error), ...(typeof reason === 'string' ? { reason } : {}) };
}

export function createSharedServices(deps: SharedServicesDeps) {
  const serial = createSerialQueue();
  const credentialOf = (service: string): ServiceCredential => serviceCredential(service, deps.mintsMemberKeys);
  const load = async (): Promise<ServiceGrantsState> => normalizeGrantsState(await deps.load());

  const push = async (state: ServiceGrantsState) => deps.push(await sharingFor(state.grants, deps));

  /** The levels a grant or offer at `level` needs served. */
  const levelsFor = (level: ShareLevel): ShareLevel[] => (level === 'write' ? ['read', 'write'] : ['read']);

  /** Runs `work` after `prepare`; when it fails, the app hears the grants unchanged, so it undoes the readying. */
  async function undoneOnFailure<T>(service: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      // The original failure is what the caller sees, whatever happens here.
      await load().then((state) => changed(state, [service]), (): void => undefined);
      throw error;
    }
  }

  /** Tells the app what a saved change left, logging rather than throwing: the change stands. */
  async function changed(state: ServiceGrantsState, services: Iterable<string>, always = false): Promise<void> {
    if (!deps.afterChange) return;
    const touched = [...new Set(services)];
    if (touched.length === 0 && !always) return;
    try {
      await deps.afterChange(
        touched,
        state.grants.map((grant) => ({ service: grant.service, level: grant.level }))
      );
    } catch (error) {
      deps.log('shared service follow-up failed', { services: touched, error: errorName(error) });
    }
  }

  /** A grant's member keys as queued revokes. */
  const queued = (grant: StoredServiceGrant): QueuedRevoke[] => keyIds(grant).map((id) => ({ service: grant.service, id }));
  const sameRevoke = (a: QueuedRevoke, b: QueuedRevoke): boolean => a.service === b.service && a.id === b.id;

  /**
   * Marks keys for revoking, in the same save that takes their grants away, so a gateway push
   * that fails afterwards can't lose them.
   */
  function queueRevoke(state: ServiceGrantsState, keys: QueuedRevoke[]): void {
    for (const key of keys) if (!state.revoke.some((other) => sameRevoke(other, key))) state.revoke = [...state.revoke, key];
  }

  /**
   * Revokes `keys`, one service at a time. Those that go through leave `state.revoke`; a service
   * that fails keeps its keys there for the next sync. Returns the services that failed.
   */
  async function revokeQueued(state: ServiceGrantsState, keys: QueuedRevoke[], what: string): Promise<Set<string>> {
    const failed = new Set<string>();
    for (const service of new Set(keys.map((key) => key.service))) {
      const ids = keys.filter((key) => key.service === service).map((key) => key.id);
      try {
        await deps.revokeKeys(service, ids);
        state.revoke = state.revoke.filter((key) => !(key.service === service && ids.includes(key.id)));
      } catch (error) {
        failed.add(service);
        deps.log(what, { service, keys: ids.length, ...failure(error) });
      }
    }
    if (failed.size < new Set(keys.map((key) => key.service)).size) await deps.save(state);
    return failed;
  }

  /** Tells the app about each of `services` that no longer holds a grant or a queued revoke. */
  async function release(state: ServiceGrantsState, services: Iterable<string>): Promise<void> {
    if (!deps.released) return;
    for (const service of new Set(services)) {
      if (state.grants.some((grant) => grant.service === service) || state.revoke.some((key) => key.service === service)) continue;
      await deps.released(service).catch((error: unknown) => deps.log('shared service release failed', { service, ...failure(error) }));
    }
  }

  /** Revokes keys once the gateway refuses them; any that fail stay queued for the next sync. */
  async function revokeOrKeep(state: ServiceGrantsState, keys: QueuedRevoke[]): Promise<void> {
    if (keys.length === 0) return;
    try {
      await revokeQueued(state, keys, 'shared service revoke deferred');
    } catch (error) {
      deps.log('shared service revoke deferred', { keys: keys.length, ...failure(error) });
    }
  }

  /**
   * Drops the grants `drop` picks: the gateway refuses them before their keys are revoked. A
   * member who held their keys is told to stop using them.
   */
  async function dropGrants(state: ServiceGrantsState, drop: (grant: StoredServiceGrant) => boolean): Promise<number> {
    const dropped = state.grants.filter(drop);
    if (dropped.length === 0) return 0;
    state.grants = state.grants.filter((grant) => !drop(grant));
    queueRevoke(state, dropped.flatMap(queued));
    const withdrawals = queueWithdrawals(state, dropped);
    await deps.save(state);
    await push(state);
    await revokeOrKeep(state, dropped.flatMap(queued));
    withdrawals.forEach(sendWithdrawn);
    await release(state, dropped.map((grant) => grant.service));
    await changed(state, dropped.map((grant) => grant.service));
    return dropped.length;
  }

  /** Mints a member's keys in a grant's service, named for the member and the Circle. */
  const mint = (service: string, names: { memberName: string; circleName: string }, level: ShareLevel) =>
    deps.mintKeys(service, memberKeyName(names.memberName, names.circleName), level);

  /** Revokes freshly minted keys that won't be kept, ignoring failures: there is nowhere to queue them. */
  const discard = async (service: string, keys: MemberKeys[]): Promise<void> => {
    const ids = keys.flatMap((key) => (key.write ? [key.read.id, key.write.id] : [key.read.id]));
    if (ids.length > 0) await deps.revokeKeys(service, ids).catch((): void => undefined);
  };

  /** Sends a peer signal; a failure is logged with the topic only, since the payload can hold keys. */
  const signal = (circle: string, identity: string, topic: string, payload: unknown): boolean => {
    try {
      return deps.send?.(circle, identity, topic, payload) ?? false;
    } catch (error) {
      deps.log('shared service signal not sent', { topic, error: errorName(error) });
      return false;
    }
  };

  /** Hands a member their keys. Peer signals aren't kept; `handOut` sends again until they answer. */
  const sendKeys = (grant: StoredServiceGrant): void => {
    if (isHandedOut(grant) && !grant.offline.acked) signal(grant.circle, grant.identity, SERVICE_KEYS_TOPIC, handoutPayload(grant));
  };

  const sendWithdrawn = (pending: PendingWithdrawal): void => {
    signal(pending.circle, pending.identity, SERVICE_KEYS_WITHDRAWN_TOPIC, { service: pending.service });
  };

  /** Queues a withdrawal for each grant the member held the keys of. Returns those queued. */
  function queueWithdrawals(state: ServiceGrantsState, grants: StoredServiceGrant[]): PendingWithdrawal[] {
    const added: PendingWithdrawal[] = [];
    for (const grant of grants.filter(isHandedOut)) {
      const pending = { circle: grant.circle, service: grant.service, identity: grant.identity };
      if (state.withdrawn.some((other) => sameWithdrawal(other, pending))) continue;
      state.withdrawn = [...state.withdrawn, pending];
      added.push(pending);
    }
    return added;
  }

  return {
    /**
     * Publish or change an offer. Narrowing it to `read` takes each member's write key away
     * (ADR 0048 §9); their read keys stay.
     */
    offer: (circle: string, service: string, offer: ServiceOfferRecord): Promise<void> =>
      serial(async () => {
        const checked = parseServiceOffer(offer);
        if (!checked) throw new Error('That isn’t an offer this build can share.');
        await deps.prepare?.(service, checked.levels);
        const credential = credentialOf(service);
        await undoneOnFailure(service, async () => {
          if (credential === 'instance') requireInstanceKeys(await deps.instanceKeys(service), checked.levels);
          // Members' listeners follow the rules the gateway will, so session-keeping servers work.
          const forward = (await deps.upstreamFor(service))?.forward;
          await deps.setOffer(circle, service, { ...checked, credential, ...(forward ? { forward } : {}) });
        });
        if (checked.levels.includes('write')) return;
        const state = await load();
        const narrowed = state.grants.filter((grant) => sameGrant(grant, circle, service) && grant.level === 'write');
        if (narrowed.length === 0) return;
        const writeKeys = narrowed.flatMap((grant) => (!isInstance(grant) && grant.write ? [{ service, id: grant.write.id }] : []));
        state.grants = state.grants.map((grant) => (narrowed.includes(grant) ? lowered(grant) : grant));
        queueRevoke(state, writeKeys);
        await deps.save(state);
        await push(state);
        await revokeOrKeep(state, writeKeys);
        state.grants.filter((grant) => sameGrant(grant, circle, service)).forEach(sendKeys);
        deps.log('shared service narrowed', { service, circle: shortKey(circle), grants: narrowed.length });
        await changed(state, [service]);
      }),

    /** Stop offering a service in a Circle and take every member's access to it away. */
    withdraw: (circle: string, service: string): Promise<void> =>
      serial(async () => {
        await deps.deleteOffer(circle, service);
        const state = await load();
        const dropped = await dropGrants(state, (grant) => sameGrant(grant, circle, service));
        if (dropped === 0) {
          await release(state, [service]);
          // An offer readied the instance even if nobody was granted it.
          await changed(state, [service]);
        }
        deps.log('shared service withdrawn', { service, circle: shortKey(circle), grants: dropped });
      }),

    /**
     * Give a member access at `level`. A member who had access at the other level gets new keys,
     * and the old ones are revoked; at the same level nothing changes.
     */
    grant: (input: GrantInput): Promise<void> =>
      serial(async () => {
        const state = await load();
        const existing = state.grants.find((grant) => sameGrant(grant, input.circle, input.service, input.identity));
        const credential = credentialOf(input.service);
        const sameKind = existing !== undefined && (existing.credential ?? 'member') === credential;
        if (sameKind && existing.level === input.level) return;
        if (sameKind && existing.level === 'write' && input.level === 'read') {
          const writeKeys = !isInstance(existing) && existing.write ? [{ service: input.service, id: existing.write.id }] : [];
          const lower = lowered(existing);
          state.grants = state.grants.map((grant) => (grant === existing ? lower : grant));
          queueRevoke(state, writeKeys);
          await deps.save(state);
          await push(state);
          await revokeOrKeep(state, writeKeys);
          sendKeys(lower);
          await changed(state, [input.service]);
          return;
        }
        const at = { circle: input.circle, service: input.service, identity: input.identity, level: input.level };
        let grant: StoredServiceGrant;
        await deps.prepare?.(input.service, levelsFor(input.level));
        if (credential === 'instance') {
          await undoneOnFailure(input.service, async () =>
            requireInstanceKeys(await deps.instanceKeys(input.service), levelsFor(input.level))
          );
          grant = { ...at, credential };
        } else {
          grant = { ...at, ...(await mint(input.service, input, input.level)) };
          // New keys for a member who held the old ones: hand the new ones out.
          if (existing && isHandedOut(existing)) grant = { ...grant, offline: { url: existing.offline.url } };
        }
        // Keys the member held that no new keys replace: tell them to stop using them.
        const withdrawals = existing && !isHandedOut(grant) ? queueWithdrawals(state, [existing]) : [];
        state.grants = [...state.grants.filter((other) => other !== existing), grant];
        if (existing) queueRevoke(state, queued(existing));
        try {
          await deps.save(state);
        } catch (error) {
          // Keys that can't be kept would be live in Twenty with no way to find them again.
          if (!isInstance(grant)) await discard(input.service, [grant]);
          await load().then((current) => changed(current, [input.service]), (): void => undefined);
          throw error;
        }
        await push(state);
        if (existing) await revokeOrKeep(state, queued(existing));
        sendKeys(grant);
        withdrawals.forEach(sendWithdrawn);
        deps.log('shared service granted', { service: input.service, circle: shortKey(input.circle), level: input.level, credential });
        await changed(state, [input.service]);
      }),

    /** Take one member's access away. */
    revoke: (circle: string, service: string, identity: string): Promise<void> =>
      serial(async () => {
        const dropped = await dropGrants(await load(), (grant) => sameGrant(grant, circle, service, identity));
        deps.log('shared service revoked', { service, circle: shortKey(circle), grants: dropped });
      }),

    /** The levels each member holds, without keys, for the provider's panel. */
    levels: (circle: string, service: string): Promise<Array<{ identity: string; level: ShareLevel; offline: boolean }>> =>
      serial(async () =>
        (await load()).grants
          .filter((grant) => sameGrant(grant, circle, service))
          .map((grant) => ({ identity: grant.identity, level: grant.level, offline: isHandedOut(grant) }))
      ),

    /** Every grant's service and level, without keys or members, for readying an instance again. */
    grants: (): Promise<Array<{ service: string; level: ShareLevel }>> =>
      serial(async () => (await load()).grants.map((grant) => ({ service: grant.service, level: grant.level }))),

    /**
     * Drop grants for people no longer in the grant's Circle and for Circles this user has left,
     * hand the gateway what it serves, then revoke the dropped grants' keys with any revokes that
     * failed before (ADR 0048 §9). Run whenever Circles start and whenever a Circle's members
     * change. A gateway that has just started holds no grants, so with none and nothing dropped
     * there is nothing to send.
     */
    sync: (membership?: CircleMembership): Promise<void> =>
      serial(async () => {
        const state = await load();
        const gone = (grant: StoredServiceGrant): boolean => {
          if (!membership) return false;
          if (!(grant.circle in membership)) return true;
          const members = membership[grant.circle];
          return members !== null && !members.includes(grant.identity);
        };
        const dropped = state.grants.filter(gone);
        const retried = state.revoke.length;
        // Someone no longer in the Circle can't be reached; their keys are revoked all the same.
        const unreachable = state.withdrawn.filter((pending) => gone({ ...pending, level: 'read', credential: 'instance' }));
        if (unreachable.length > 0) state.withdrawn = state.withdrawn.filter((pending) => !unreachable.includes(pending));
        if (dropped.length > 0 || unreachable.length > 0) {
          state.grants = state.grants.filter((grant) => !gone(grant));
          queueRevoke(state, dropped.flatMap(queued));
          await deps.save(state);
        }
        if (dropped.length > 0) {
          deps.log('shared service members removed', {
            grants: dropped.length,
            circles: new Set(dropped.map((grant) => grant.circle)).size,
          });
        }
        if (state.grants.length > 0 || dropped.length > 0) await push(state);
        await changed(state, dropped.map((grant) => grant.service), true);
        const keys = state.revoke;
        if (keys.length === 0) return;
        const failed = await revokeQueued(state, keys, 'shared service revoke still deferred');
        if (retried > 0 && failed.size === 0) deps.log('shared service revoke retried', { keys: retried });
        await release(state, keys.map((key) => key.service).filter((service) => !failed.has(service)));
      }),

    /**
     * Turns **Works while I'm offline** on or off for one member's grant (ADR 0072 §7). On, the
     * member's own keys are handed to them. Off, the gateway gets new keys first, then the keys
     * the member held are revoked and the member is told to stop using them; until this Mac next
     * opens Circles they keep working.
     */
    setOffline: (input: Omit<GrantInput, 'level'> & { offline: boolean }): Promise<void> =>
      serial(async () => {
        const state = await load();
        const existing = state.grants.find((grant) => sameGrant(grant, input.circle, input.service, input.identity));
        if (!existing) throw new Error('Give them access before you turn this on.');
        if (isHandedOut(existing) === input.offline) return;
        const at = { circle: shortKey(input.circle), service: input.service };
        if (input.offline) {
          if (isInstance(existing)) throw new Error('Only members with their own key can hold it while you’re offline.');
          const handout = await deps.handout?.(input.service);
          if (!handout) throw new Error('This workspace can’t hand members their keys.');
          const grant: MemberKeyGrant = { ...existing, offline: { url: handout.url } };
          state.grants = state.grants.map((other) => (other === existing ? grant : other));
          state.withdrawn = state.withdrawn.filter((pending) => !sameWithdrawal(pending, existing));
          await deps.save(state);
          sendKeys(grant);
          deps.log('shared service handed out', at);
          return;
        }
        const keys = await mint(input.service, input, existing.level);
        const { offline: _offline, read: _read, write: _write, ...base } = existing as MemberKeyGrant;
        const grant: MemberKeyGrant = { ...base, ...keys };
        state.grants = state.grants.map((other) => (other === existing ? grant : other));
        queueRevoke(state, queued(existing));
        const withdrawals = queueWithdrawals(state, [existing]);
        try {
          await deps.save(state);
        } catch (error) {
          await discard(input.service, [keys]);
          throw error;
        }
        await push(state);
        await revokeOrKeep(state, queued(existing));
        withdrawals.forEach(sendWithdrawn);
        deps.log('shared service hand-out withdrawn', at);
      }),

    /**
     * Sends again what members haven't answered: hand-outs, and withdrawals. `online` picks the
     * members to send to now. Run when Circles start and when a member comes online.
     */
    handOut: (online: (circle: string, identity: string) => boolean): Promise<number> =>
      serial(async () => {
        const state = await load();
        const keys = state.grants.filter((grant) => isHandedOut(grant) && !grant.offline.acked && online(grant.circle, grant.identity));
        const withdrawals = state.withdrawn.filter((pending) => online(pending.circle, pending.identity));
        keys.forEach(sendKeys);
        withdrawals.forEach(sendWithdrawn);
        return keys.length + withdrawals.length;
      }),

    /**
     * A member answered on `service-keys-ack`. A hand-out counts as answered only for the keys
     * the grant holds now, so an answer to keys since replaced changes nothing.
     */
    acknowledged: (circle: string, identity: string, ack: ServiceKeysAck): Promise<void> =>
      serial(async () => {
        const state = await load();
        const at = { circle, service: ack.service, identity };
        if ('withdrawn' in ack) {
          const kept = state.withdrawn.filter((pending) => !sameWithdrawal(pending, at));
          if (kept.length === state.withdrawn.length) return;
          state.withdrawn = kept;
          await deps.save(state);
          deps.log('shared service withdrawal answered', { circle: shortKey(circle), service: ack.service });
          return;
        }
        const grant = state.grants.find((candidate) => sameGrant(candidate, circle, ack.service, identity));
        if (!grant || !isHandedOut(grant) || grant.offline.acked || grant.read.id !== ack.read) return;
        state.grants = state.grants.map((other) => (other === grant ? { ...grant, offline: { ...grant.offline, acked: true } } : other));
        await deps.save(state);
        deps.log('shared service hand-out answered', { circle: shortKey(circle), service: ack.service });
      }),

    /**
     * Moves every grant of `service` that uses the instance's own keys onto keys minted for its
     * member, after the provider gave Boundary the workspace owner's sign-in (ADR 0072 §3). The
     * instance grants are dropped once all the new keys are saved; they hold nothing to revoke.
     * If one mint fails, the keys minted so far are revoked and every grant stays as it was.
     */
    adoptMemberKeys: (service: string, names: GrantNames): Promise<number> =>
      serial(async () => {
        if (credentialOf(service) !== 'member') return 0;
        const state = await load();
        const moving = state.grants.filter((grant): grant is InstanceGrant => grant.service === service && isInstance(grant));
        if (moving.length === 0) return 0;
        const minted = new Map<InstanceGrant, MemberKeys>();
        try {
          for (const grant of moving) {
            const named = names(grant.circle, grant.identity) ?? { memberName: '', circleName: '' };
            minted.set(grant, await mint(service, named, grant.level));
          }
        } catch (error) {
          await discard(service, [...minted.values()]);
          throw error;
        }
        state.grants = state.grants.map((grant) => {
          const keys = isInstance(grant) ? minted.get(grant) : undefined;
          if (!keys) return grant;
          const { credential: _instance, ...at } = grant;
          return { ...at, credential: 'member' as const, ...keys };
        });
        try {
          await deps.save(state);
        } catch (error) {
          await discard(service, [...minted.values()]);
          throw error;
        }
        await push(state);
        deps.log('shared service moved to member keys', { service, grants: moving.length });
        return moving.length;
      }),
  };
}
