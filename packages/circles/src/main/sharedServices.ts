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
 * fails is kept and tried again on the next sync. Grants for people no longer in the grant's
 * Circle, and for Circles this user has left, are dropped the same way on each sync.
 */
import {
  LOCAL_TWENTY_SERVICE,
  parseServiceOffer,
  serviceCredential,
  type ServiceOfferRecord,
  type ShareLevel,
} from '../shared';
import { createSerialQueue } from '../shared/utils';
import type { ServiceGrantEntry, ServiceSharing } from './networkMessages';
import type { ServiceUpstream } from './serviceGateway';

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

/** What main keeps, encrypted. `revoke` holds key ids whose revoke hasn't gone through yet. */
export interface ServiceGrantsState {
  grants: StoredServiceGrant[];
  revoke: string[];
}

export interface SharedServicesDeps {
  load(): Promise<ServiceGrantsState>;
  save(state: ServiceGrantsState): Promise<void>;
  /** Mints keys named `name` (what Twenty shows as a record's creator). */
  mintKeys(name: string, level: ShareLevel): Promise<MemberKeys>;
  revokeKeys(ids: string[]): Promise<void>;
  /** Where the gateway reaches a service on this Mac, or null when it can't be served now. */
  upstreamFor(service: string): Promise<ServiceUpstream | null>;
  /** The instance's own keys for a service shared with them, or null when it has none here. */
  instanceKeys(service: string): Promise<InstanceKeys | null>;
  setOffer(circle: string, service: string, offer: ServiceOfferRecord): Promise<void>;
  deleteOffer(circle: string, service: string): Promise<void>;
  /** Hands the gateway what it serves. Does nothing while Circles aren't running. */
  push(sharing: ServiceSharing): Promise<void>;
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

/**
 * Where the gateway reaches a service on this Mac: only the local Twenty's MCP endpoint for now.
 * `twentyUrl` is Twenty's address on this machine, without a path.
 */
export function localServiceUpstream(service: string, twentyUrl: string | null): ServiceUpstream | null {
  if (service !== LOCAL_TWENTY_SERVICE || twentyUrl === null) return null;
  return { mcpUrl: `${twentyUrl}/mcp` };
}

const sameGrant = (grant: StoredServiceGrant, circle: string, service: string, identity?: string): boolean =>
  grant.circle === circle && grant.service === service && (identity === undefined || grant.identity === identity);

const isInstance = (grant: StoredServiceGrant): grant is InstanceGrant => grant.credential === 'instance';

/** The member keys a grant holds; none for a grant that uses the instance's own keys. */
const keyIds = (grant: StoredServiceGrant): string[] =>
  isInstance(grant) ? [] : grant.write ? [grant.read.id, grant.write.id] : [grant.read.id];

/** A grant lowered to `read`; a member-key grant drops its write key. */
function lowered(grant: StoredServiceGrant): StoredServiceGrant {
  if (isInstance(grant)) return { ...grant, level: 'read' };
  const { write: _write, ...rest } = grant;
  return { ...rest, level: 'read' };
}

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

export function createSharedServices(deps: SharedServicesDeps) {
  const serial = createSerialQueue();

  const push = async (state: ServiceGrantsState) => deps.push(await sharingFor(state.grants, deps));

  /**
   * Marks `ids` for revoking, in the same save that takes their grants away, so a gateway push
   * that fails afterwards can't lose them.
   */
  function queueRevoke(state: ServiceGrantsState, ids: string[]): void {
    if (ids.length > 0) state.revoke = [...new Set([...state.revoke, ...ids])];
  }

  /** Revokes `ids` in Twenty once the gateway refuses them; any that fail stay in `state.revoke` for the next sync. */
  async function revokeOrKeep(state: ServiceGrantsState, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      await deps.revokeKeys(ids);
      state.revoke = state.revoke.filter((id) => !ids.includes(id));
      await deps.save(state);
    } catch (error) {
      deps.log('shared service revoke deferred', { keys: ids.length, reason: (error as { reason?: string }).reason ?? 'unknown' });
    }
  }

  /** Drops the grants `drop` picks: the gateway refuses them before their keys are revoked. */
  async function dropGrants(state: ServiceGrantsState, drop: (grant: StoredServiceGrant) => boolean): Promise<number> {
    const dropped = state.grants.filter(drop);
    if (dropped.length === 0) return 0;
    state.grants = state.grants.filter((grant) => !drop(grant));
    queueRevoke(state, dropped.flatMap(keyIds));
    await deps.save(state);
    await push(state);
    await revokeOrKeep(state, dropped.flatMap(keyIds));
    return dropped.length;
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
        const credential = serviceCredential(service);
        if (credential === 'instance') requireInstanceKeys(await deps.instanceKeys(service), checked.levels);
        await deps.setOffer(circle, service, { ...checked, credential });
        if (checked.levels.includes('write')) return;
        const state = await deps.load();
        const narrowed = state.grants.filter((grant) => sameGrant(grant, circle, service) && grant.level === 'write');
        if (narrowed.length === 0) return;
        const writeIds = narrowed.flatMap((grant) => (!isInstance(grant) && grant.write ? [grant.write.id] : []));
        state.grants = state.grants.map((grant) => (narrowed.includes(grant) ? lowered(grant) : grant));
        queueRevoke(state, writeIds);
        await deps.save(state);
        await push(state);
        await revokeOrKeep(state, writeIds);
        deps.log('shared service narrowed', { service, circle: circle.slice(0, 8), grants: narrowed.length });
      }),

    /** Stop offering a service in a Circle and take every member's access to it away. */
    withdraw: (circle: string, service: string): Promise<void> =>
      serial(async () => {
        await deps.deleteOffer(circle, service);
        const dropped = await dropGrants(await deps.load(), (grant) => sameGrant(grant, circle, service));
        deps.log('shared service withdrawn', { service, circle: circle.slice(0, 8), grants: dropped });
      }),

    /**
     * Give a member access at `level`. A member who had access at the other level gets new keys,
     * and the old ones are revoked; at the same level nothing changes.
     */
    grant: (input: GrantInput): Promise<void> =>
      serial(async () => {
        const state = await deps.load();
        const existing = state.grants.find((grant) => sameGrant(grant, input.circle, input.service, input.identity));
        const credential = serviceCredential(input.service);
        const sameKind = existing !== undefined && (existing.credential ?? 'member') === credential;
        if (sameKind && existing.level === input.level) return;
        if (sameKind && existing.level === 'write' && input.level === 'read') {
          const writeId = !isInstance(existing) ? existing.write?.id : undefined;
          state.grants = state.grants.map((grant) => (grant === existing ? lowered(grant) : grant));
          queueRevoke(state, writeId ? [writeId] : []);
          await deps.save(state);
          await push(state);
          await revokeOrKeep(state, writeId ? [writeId] : []);
          return;
        }
        const at = { circle: input.circle, service: input.service, identity: input.identity, level: input.level };
        let grant: StoredServiceGrant;
        if (credential === 'instance') {
          requireInstanceKeys(await deps.instanceKeys(input.service), input.level === 'write' ? ['read', 'write'] : ['read']);
          grant = { ...at, credential };
        } else {
          grant = { ...at, ...(await deps.mintKeys(memberKeyName(input.memberName, input.circleName), input.level)) };
        }
        state.grants = [...state.grants.filter((other) => other !== existing), grant];
        if (existing) queueRevoke(state, keyIds(existing));
        try {
          await deps.save(state);
        } catch (error) {
          // Keys that can't be kept would be live in Twenty with no way to find them again.
          await deps.revokeKeys(keyIds(grant)).catch((): void => undefined);
          throw error;
        }
        await push(state);
        if (existing) await revokeOrKeep(state, keyIds(existing));
        deps.log('shared service granted', { service: input.service, circle: input.circle.slice(0, 8), level: input.level, credential });
      }),

    /** Take one member's access away. */
    revoke: (circle: string, service: string, identity: string): Promise<void> =>
      serial(async () => {
        const dropped = await dropGrants(await deps.load(), (grant) => sameGrant(grant, circle, service, identity));
        deps.log('shared service revoked', { service, circle: circle.slice(0, 8), grants: dropped });
      }),

    /** The levels each member holds, without keys, for the provider's panel. */
    levels: (circle: string, service: string): Promise<Array<{ identity: string; level: ShareLevel }>> =>
      serial(async () =>
        (await deps.load()).grants
          .filter((grant) => sameGrant(grant, circle, service))
          .map((grant) => ({ identity: grant.identity, level: grant.level }))
      ),

    /**
     * Drop grants for people no longer in the grant's Circle and for Circles this user has left,
     * hand the gateway what it serves, then revoke the dropped grants' keys with any revokes that
     * failed before (ADR 0048 §9). Run whenever Circles start and whenever a Circle's members
     * change. A gateway that has just started holds no grants, so with none and nothing dropped
     * there is nothing to send.
     */
    sync: (membership?: CircleMembership): Promise<void> =>
      serial(async () => {
        const state = await deps.load();
        const gone = (grant: StoredServiceGrant): boolean => {
          if (!membership) return false;
          if (!(grant.circle in membership)) return true;
          const members = membership[grant.circle];
          return members !== null && !members.includes(grant.identity);
        };
        const dropped = state.grants.filter(gone);
        const retried = state.revoke.length;
        if (dropped.length > 0) {
          state.grants = state.grants.filter((grant) => !gone(grant));
          queueRevoke(state, dropped.flatMap(keyIds));
          await deps.save(state);
          deps.log('shared service members removed', {
            grants: dropped.length,
            circles: new Set(dropped.map((grant) => grant.circle)).size,
          });
        }
        if (state.grants.length > 0 || dropped.length > 0) await push(state);
        const ids = state.revoke;
        if (ids.length === 0) return;
        try {
          await deps.revokeKeys(ids);
          state.revoke = [];
          await deps.save(state);
          if (retried > 0) deps.log('shared service revoke retried', { keys: retried });
        } catch (error) {
          deps.log('shared service revoke still deferred', { keys: ids.length, reason: (error as { reason?: string }).reason ?? 'unknown' });
        }
      }),
  };
}
