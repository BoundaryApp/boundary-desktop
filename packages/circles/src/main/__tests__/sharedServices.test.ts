import { describe, expect, it, vi } from 'vitest';
import type { ServiceOfferRecord, ShareLevel } from '../../shared/serviceOffers';
import type { ServiceSharing } from '../networkMessages';
import {
  createSharedServices,
  memberKeyName,
  type GrantInput,
  type InstanceKeys,
  type MemberKeyGrant,
  type MemberKeys,
  type QueuedRevoke,
  type SharedServicesDeps,
  type StoredServiceGrantsState,
} from '../sharedServices';

const CIRCLE = 'c'.repeat(64);
const SERVICE = 'twenty.main';
const SAM = 's'.repeat(64);
const TESS = 't'.repeat(64);
const UPSTREAM = { mcpUrl: 'http://127.0.0.1:3000/mcp' };
const HOSTED = 'twenty.acme';
const HOSTED_UPSTREAM = { mcpUrl: 'https://crm.example.com/mcp' };
const WORKSPACE_KEYS: InstanceKeys = { read: 'workspace-ro', write: 'workspace-rw' };

/** Queued revokes of `ids` in `service`. */
const queued = (ids: string[], service = SERVICE): QueuedRevoke[] => ids.map((id) => ({ service, id }));

const OFFER: ServiceOfferRecord = { kind: 'twenty', name: 'Book club CRM', levels: ['read', 'write'], available: true, away: false };

function setup(overrides: Partial<SharedServicesDeps> = {}, initial: StoredServiceGrantsState = { grants: [], revoke: [] }) {
  let state: StoredServiceGrantsState = structuredClone(initial);
  let minted = 0;
  const pushed: ServiceSharing[] = [];
  const revoked: string[][] = [];
  const revokedIn: string[] = [];
  const offers: Array<[string, string, ServiceOfferRecord | null]> = [];
  const log = vi.fn();
  const mintKeys = vi.fn(async (_service: string, _name: string, level: ShareLevel): Promise<MemberKeys> => {
    const key = () => {
      const id = `key-${++minted}`;
      return { id, token: `token-${id}` };
    };
    const read = key();
    return level === 'write' ? { read, write: key() } : { read };
  });
  const deps: SharedServicesDeps = {
    load: async () => structuredClone(state),
    save: async (next) => {
      state = structuredClone(next);
    },
    mintsMemberKeys: () => false,
    mintKeys,
    revokeKeys: async (service, ids) => {
      revoked.push(ids);
      revokedIn.push(service);
    },
    upstreamFor: async (service) => (service === SERVICE ? UPSTREAM : service === HOSTED ? HOSTED_UPSTREAM : null),
    instanceKeys: async (service) => (service === HOSTED ? WORKSPACE_KEYS : null),
    setOffer: async (circle, service, offer) => void offers.push([circle, service, offer]),
    deleteOffer: async (circle, service) => void offers.push([circle, service, null]),
    push: async (sharing) => void pushed.push(sharing),
    log,
    ...overrides,
  };
  return { services: createSharedServices(deps), state: () => state, pushed, revoked, revokedIn, offers, mintKeys, log };
}

const grant = (overrides: Partial<GrantInput> = {}): GrantInput => ({
  circle: CIRCLE,
  service: SERVICE,
  identity: SAM,
  memberName: 'Sam',
  circleName: 'Book club',
  level: 'read',
  ...overrides,
});

describe('memberKeyName', () => {
  it('names the member and Circle', () => {
    expect(memberKeyName('  Sam  Lee ', 'Book club')).toBe('Sam Lee · Book club');
    expect(memberKeyName('', '')).toBe('Member · Circle');
    expect(memberKeyName('x'.repeat(200), 'Book club')).toHaveLength(100);
  });
});

describe('createSharedServices', () => {
  it('grants read access with keys named for the member and Circle, and hands the gateway the tokens', async () => {
    const t = setup();
    await t.services.grant(grant());

    expect(t.mintKeys).toHaveBeenCalledWith(SERVICE, 'Sam · Book club', 'read');
    expect(t.state().grants).toEqual([
      { circle: CIRCLE, service: SERVICE, identity: SAM, level: 'read', read: { id: 'key-1', token: 'token-key-1' } },
    ]);
    expect(t.pushed.at(-1)).toEqual({
      upstreams: { [SERVICE]: UPSTREAM },
      grants: [{ circle: CIRCLE, service: SERVICE, identity: SAM, read: 'token-key-1' }],
    });
  });

  it('does nothing when the member already has that level', async () => {
    const t = setup();
    await t.services.grant(grant());
    await t.services.grant(grant());
    expect(t.mintKeys).toHaveBeenCalledTimes(1);
  });

  it('raises read to write with new keys and revokes the old read key after the gateway has the new ones', async () => {
    const t = setup();
    await t.services.grant(grant());
    await t.services.grant(grant({ level: 'write' }));

    expect(t.state().grants).toEqual([
      expect.objectContaining({ level: 'write', read: { id: 'key-2', token: 'token-key-2' }, write: { id: 'key-3', token: 'token-key-3' } }),
    ]);
    expect(t.pushed.at(-1)!.grants[0]).toMatchObject({ read: 'token-key-2', write: 'token-key-3' });
    expect(t.revoked).toEqual([['key-1']]);
  });

  it('lowers write to read by revoking only the write key', async () => {
    const t = setup();
    await t.services.grant(grant({ level: 'write' }));
    await t.services.grant(grant({ level: 'read' }));

    expect(t.mintKeys).toHaveBeenCalledTimes(1);
    expect(t.state().grants).toEqual([expect.objectContaining({ level: 'read', read: { id: 'key-1', token: 'token-key-1' } })]);
    expect((t.state().grants[0] as MemberKeyGrant).write).toBeUndefined();
    expect(t.revoked).toEqual([['key-2']]);
  });

  it('runs grants one at a time, so two at once both keep their keys', async () => {
    const t = setup();
    await Promise.all([t.services.grant(grant()), t.services.grant(grant({ identity: TESS, memberName: 'Tess' }))]);
    expect(t.state().grants.map((g) => g.identity).sort()).toEqual([SAM, TESS].sort());
  });

  it('revokes one member and leaves the others, refusing them at the gateway before revoking', async () => {
    const order: string[] = [];
    const t = setup({
      push: async (sharing) => void order.push(`push:${sharing.grants.length}`),
      revokeKeys: async (_service, ids) => void order.push(`revoke:${ids.join(',')}`),
    });
    await t.services.grant(grant());
    await t.services.grant(grant({ identity: TESS, memberName: 'Tess', level: 'write' }));
    order.length = 0;

    await t.services.revoke(CIRCLE, SERVICE, TESS);
    expect(order).toEqual(['push:1', 'revoke:key-2,key-3']);
    expect(t.state().grants.map((g) => g.identity)).toEqual([SAM]);
  });

  it('keeps a revoke that fails and retries it on the next sync', async () => {
    let fail = true;
    const revoked: string[][] = [];
    const t = setup({
      revokeKeys: async (_service, ids) => {
        if (fail) throw Object.assign(new Error('Twenty isn’t answering.'), { reason: 'down' });
        revoked.push(ids);
      },
    });
    await t.services.grant(grant({ level: 'write' }));
    await t.services.revoke(CIRCLE, SERVICE, SAM);

    expect(t.state()).toEqual({ grants: [], revoke: queued(['key-1', 'key-2']), withdrawn: [] });
    expect(t.log).toHaveBeenCalledWith('shared service revoke deferred', { service: SERVICE, keys: 2, error: 'Error', reason: 'down' });

    await t.services.sync();
    expect(t.state().revoke).toEqual(queued(['key-1', 'key-2']));

    fail = false;
    await t.services.sync();
    expect(revoked).toEqual([['key-1', 'key-2']]);
    expect(t.state().revoke).toEqual([]);
  });

  it('revokes keys it minted but couldn’t keep', async () => {
    const t = setup({
      save: async () => {
        throw new Error('The keychain isn’t available.');
      },
    });
    await expect(t.services.grant(grant({ level: 'write' }))).rejects.toThrow('keychain');
    expect(t.revoked).toEqual([['key-1', 'key-2']]);
    expect(t.pushed).toHaveLength(0);
  });

  it('writes a checked offer, and narrowing it to read takes write keys away', async () => {
    const t = setup();
    await t.services.offer(CIRCLE, SERVICE, { ...OFFER, name: ' Book club CRM ' });
    expect(t.offers.at(-1)).toEqual([CIRCLE, SERVICE, { ...OFFER, credential: 'member' }]);
    await t.services.grant(grant({ level: 'write' }));
    await t.services.grant(grant({ identity: TESS, memberName: 'Tess' }));

    await t.services.offer(CIRCLE, SERVICE, { ...OFFER, levels: ['read'] });
    expect(t.state().grants.map((g) => [g.identity, g.level, Boolean((g as MemberKeyGrant).write)])).toEqual([
      [SAM, 'read', false],
      [TESS, 'read', false],
    ]);
    expect(t.revoked).toEqual([['key-2']]);
    expect(t.pushed.at(-1)!.grants.every((g) => !g.write)).toBe(true);
  });

  it('refuses an offer this build can’t share, before writing it', async () => {
    const t = setup();
    await expect(t.services.offer(CIRCLE, SERVICE, { ...OFFER, levels: [] })).rejects.toThrow();
    expect(t.offers).toHaveLength(0);
  });

  it('withdraws an offer and every grant for it, in that Circle only', async () => {
    const other = 'd'.repeat(64);
    const t = setup();
    await t.services.grant(grant());
    await t.services.grant(grant({ circle: other }));
    await t.services.withdraw(CIRCLE, SERVICE);

    expect(t.offers.at(-1)).toEqual([CIRCLE, SERVICE, null]);
    expect(t.state().grants.map((g) => g.circle)).toEqual([other]);
    expect(t.revoked).toEqual([['key-1']]);
  });

  it('leaves out an upstream it can’t reach but still sends the grants', async () => {
    const t = setup({ upstreamFor: async () => null });
    await t.services.grant(grant());
    expect(t.pushed.at(-1)).toMatchObject({ upstreams: {}, grants: [expect.objectContaining({ identity: SAM })] });
  });

  it('lists levels without keys', async () => {
    const t = setup();
    await t.services.grant(grant({ level: 'write' }));
    expect(await t.services.levels(CIRCLE, SERVICE)).toEqual([{ identity: SAM, level: 'write', offline: false }]);
  });

  it('lists every grant’s service and level, without keys or members', async () => {
    const t = setup();
    await t.services.grant(grant({ level: 'write' }));
    await t.services.grant(grant({ identity: TESS }));
    expect(await t.services.grants()).toEqual([
      { service: SERVICE, level: 'write' },
      { service: SERVICE, level: 'read' },
    ]);
  });

  it('never logs a token', async () => {
    const t = setup();
    await t.services.grant(grant({ level: 'write' }));
    await t.services.revoke(CIRCLE, SERVICE, SAM);
    expect(JSON.stringify(t.log.mock.calls)).not.toContain('token-');
  });
});

describe('revoking on removal (ADR 0048 §9)', () => {
  const OTHER = 'd'.repeat(64);

  it('drops grants for people no longer in the Circle, refusing them at the gateway before revoking', async () => {
    const order: string[] = [];
    const t = setup({
      push: async (sharing) => void order.push(`push:${sharing.grants.length}`),
      revokeKeys: async (_service, ids) => void order.push(`revoke:${ids.join(',')}`),
    });
    await t.services.grant(grant());
    await t.services.grant(grant({ identity: TESS, memberName: 'Tess', level: 'write' }));
    order.length = 0;

    await t.services.sync({ [CIRCLE]: [SAM] });

    expect(order).toEqual(['push:1', 'revoke:key-2,key-3']);
    expect(t.state()).toEqual({ grants: [expect.objectContaining({ identity: SAM })], revoke: [], withdrawn: [] });
    expect(t.log).toHaveBeenCalledWith('shared service members removed', { grants: 1, circles: 1 });
  });

  it('drops every grant in a Circle this user has left, and leaves other Circles alone', async () => {
    const t = setup();
    await t.services.grant(grant());
    await t.services.grant(grant({ circle: OTHER }));

    await t.services.sync({ [OTHER]: [SAM] });

    expect(t.state().grants.map((g) => g.circle)).toEqual([OTHER]);
    expect(t.revoked).toEqual([['key-1']]);
  });

  it('keeps grants in a Circle whose members it can’t trust yet', async () => {
    const t = setup();
    await t.services.grant(grant());
    await t.services.sync({ [CIRCLE]: null });
    expect(t.state().grants).toHaveLength(1);
    expect(t.revoked).toEqual([]);
  });

  it('logs the kind of a revoke failure that carries no reason, never its message', async () => {
    const t = setup({
      revokeKeys: async () => {
        throw Object.assign(new TypeError('fetch failed for token-key-1'), { cause: { code: 'ECONNREFUSED' } });
      },
    });
    await t.services.grant(grant());
    await t.services.revoke(CIRCLE, SERVICE, SAM);

    expect(t.log).toHaveBeenCalledWith('shared service revoke deferred', { service: SERVICE, keys: 1, error: 'TypeError:ECONNREFUSED' });
    expect(JSON.stringify(t.log.mock.calls)).not.toContain('token-key-1');
  });

  it('logs the kind of a failed save after a revoke', async () => {
    let failing = false;
    let saved: StoredServiceGrantsState = { grants: [], revoke: [] };
    const t = setup({
      load: async () => structuredClone(saved),
      revokeKeys: async () => {
        failing = true;
      },
      save: async (next) => {
        if (failing) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
        saved = structuredClone(next);
      },
    });
    await t.services.grant(grant());
    await t.services.grant(grant({ level: 'write' }));

    expect(t.log).toHaveBeenCalledWith('shared service revoke deferred', { keys: 1, error: 'Error:ENOSPC' });
  });

  it('keeps a revoke for a removed member that fails, and retries it with the next sync', async () => {
    let fail = true;
    const revoked: string[][] = [];
    const t = setup({
      revokeKeys: async (_service, ids) => {
        if (fail) throw Object.assign(new Error('Twenty isn’t answering.'), { reason: 'down' });
        revoked.push(ids);
      },
    });
    await t.services.grant(grant({ level: 'write' }));
    await t.services.sync({ [CIRCLE]: [] });
    expect(t.state()).toEqual({ grants: [], revoke: queued(['key-1', 'key-2']), withdrawn: [] });

    fail = false;
    await t.services.sync({ [CIRCLE]: [] });
    expect(revoked).toEqual([['key-1', 'key-2']]);
    expect(t.state().revoke).toEqual([]);
  });

  it('keeps a removed member’s keys for revoking when the gateway can’t be told', async () => {
    let pushFails = false;
    const t = setup({
      push: async () => {
        if (pushFails) throw new Error('Circles is busy.');
      },
    });
    await t.services.grant(grant({ level: 'write' }));
    pushFails = true;
    await expect(t.services.sync({ [CIRCLE]: [] })).rejects.toThrow('busy');
    expect(t.state()).toEqual({ grants: [], revoke: queued(['key-1', 'key-2']), withdrawn: [] });

    pushFails = false;
    await t.services.sync({ [CIRCLE]: [] });
    expect(t.revoked).toEqual([['key-1', 'key-2']]);
    expect(t.state().revoke).toEqual([]);
  });

  it('keeps a revoked member’s keys for revoking when the gateway can’t be told', async () => {
    let pushFails = false;
    const t = setup({
      push: async () => {
        if (pushFails) throw new Error('Circles is busy.');
      },
    });
    await t.services.grant(grant());
    pushFails = true;
    await expect(t.services.revoke(CIRCLE, SERVICE, SAM)).rejects.toThrow('busy');
    expect(t.state().revoke).toEqual(queued(['key-1']));
  });

  it('tells the gateway when the last grant goes', async () => {
    const t = setup();
    await t.services.grant(grant());
    await t.services.sync({ [CIRCLE]: [] });
    expect(t.pushed.at(-1)).toEqual({ upstreams: {}, grants: [] });
  });

  it('drops a removed member’s grant on the workspace’s own keys without revoking anything', async () => {
    const t = setup();
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.sync({ [CIRCLE]: [] });
    expect(t.state()).toEqual({ grants: [], revoke: [], withdrawn: [] });
    expect(t.revoked).toEqual([]);
    expect(t.pushed.at(-1)!.grants).toEqual([]);
  });
});

describe('sharing a hosted workspace with its own keys (ADR 0072 §3–4)', () => {
  it('stores a grant with no keys and forwards with the workspace’s key for the level', async () => {
    const t = setup();
    await t.services.offer(CIRCLE, HOSTED, OFFER);
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.grant(grant({ service: HOSTED, identity: TESS, memberName: 'Tess', level: 'write' }));

    expect(t.offers.at(-1)).toEqual([CIRCLE, HOSTED, { ...OFFER, credential: 'instance' }]);
    expect(t.mintKeys).not.toHaveBeenCalled();
    expect(t.state().grants).toEqual([
      { circle: CIRCLE, service: HOSTED, identity: SAM, level: 'read', credential: 'instance' },
      { circle: CIRCLE, service: HOSTED, identity: TESS, level: 'write', credential: 'instance' },
    ]);
    expect(JSON.stringify(t.state())).not.toContain('workspace-');
    expect(t.pushed.at(-1)).toEqual({
      upstreams: { [HOSTED]: HOSTED_UPSTREAM },
      grants: [
        { circle: CIRCLE, service: HOSTED, identity: SAM, read: 'workspace-ro' },
        { circle: CIRCLE, service: HOSTED, identity: TESS, read: 'workspace-ro', write: 'workspace-rw' },
      ],
    });
  });

  it('revokes nothing in Twenty when a grant is lowered, revoked or withdrawn', async () => {
    const t = setup();
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));
    await t.services.grant(grant({ service: HOSTED, identity: TESS, memberName: 'Tess' }));
    await t.services.grant(grant({ service: HOSTED, level: 'read' }));
    expect(t.state().grants[0]).toEqual({ circle: CIRCLE, service: HOSTED, identity: SAM, level: 'read', credential: 'instance' });
    await t.services.offer(CIRCLE, HOSTED, { ...OFFER, levels: ['read'] });
    await t.services.revoke(CIRCLE, HOSTED, TESS);
    await t.services.withdraw(CIRCLE, HOSTED);

    expect(t.revoked).toEqual([]);
    expect(t.state()).toEqual({ grants: [], revoke: [], withdrawn: [] });
  });

  it('won’t offer or grant read without a read-only key, or write without a read-write key', async () => {
    let keys: InstanceKeys | null = { write: 'workspace-rw' };
    const t = setup({ instanceKeys: async () => keys });
    await expect(t.services.offer(CIRCLE, HOSTED, OFFER)).rejects.toThrow('read-only key');
    await expect(t.services.grant(grant({ service: HOSTED }))).rejects.toThrow('read-only key');

    keys = { read: 'workspace-ro' };
    await expect(t.services.offer(CIRCLE, HOSTED, OFFER)).rejects.toThrow('read-write key');
    await expect(t.services.grant(grant({ service: HOSTED, level: 'write' }))).rejects.toThrow('read-write key');
    await t.services.offer(CIRCLE, HOSTED, { ...OFFER, levels: ['read'] });
    await t.services.grant(grant({ service: HOSTED }));

    expect(t.offers).toEqual([[CIRCLE, HOSTED, { ...OFFER, levels: ['read'], credential: 'instance' }]]);
    expect(t.state().grants).toHaveLength(1);
  });

  it('leaves a grant out of the gateway once the workspace’s read-only key has gone', async () => {
    let keys: InstanceKeys | null = WORKSPACE_KEYS;
    const t = setup({ instanceKeys: async () => keys });
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));
    keys = { write: 'workspace-rw' };
    await t.services.sync();
    expect(t.pushed.at(-1)!.grants).toEqual([]);
  });

  it('never logs the workspace’s keys', async () => {
    const t = setup();
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));
    await t.services.sync({ [CIRCLE]: [] });
    expect(JSON.stringify(t.log.mock.calls)).not.toContain('workspace-');
  });
});

describe('grants saved before ADR 0072', () => {
  it('load as member-key grants: served with their keys and revoked in Twenty', async () => {
    const saved = {
      grants: [{ circle: CIRCLE, service: SERVICE, identity: SAM, level: 'write', read: { id: 'old-r', token: 'old-rt' }, write: { id: 'old-w', token: 'old-wt' } }],
      revoke: ['older'],
    } as StoredServiceGrantsState;
    const t = setup({}, saved);

    await t.services.sync();
    expect(t.pushed.at(-1)!.grants).toEqual([{ circle: CIRCLE, service: SERVICE, identity: SAM, read: 'old-rt', write: 'old-wt' }]);
    expect(t.revoked).toEqual([['older']]);
    expect(t.revokedIn).toEqual([SERVICE]);

    await t.services.grant(grant({ level: 'read' }));
    expect(t.mintKeys).not.toHaveBeenCalled();
    expect(t.revoked.at(-1)).toEqual(['old-w']);
  });
});

describe('the revoke queue saved before member keys for hosted workspaces', () => {
  it('reads a bare key id as one minted in this Mac’s Twenty and saves it in the new shape', async () => {
    const revokedIn: Array<[string, string[]]> = [];
    const t = setup(
      {
        revokeKeys: async (service, ids) => {
          if (service === HOSTED) throw Object.assign(new Error('Twenty isn’t answering.'), { reason: 'unreachable' });
          revokedIn.push([service, ids]);
        },
      },
      { grants: [], revoke: ['older', { service: HOSTED, id: 'h1' }] }
    );
    await t.services.sync();
    expect(revokedIn).toEqual([[SERVICE, ['older']]]);
    expect(t.state().revoke).toEqual([{ service: HOSTED, id: 'h1' }]);
  });
});

describe('member keys for a hosted workspace (ADR 0072 §3)', () => {
  const withLogin = (overrides: Partial<SharedServicesDeps> = {}, initial?: StoredServiceGrantsState) =>
    setup({ mintsMemberKeys: (service) => service === HOSTED, ...overrides }, initial);

  it('offers member keys and mints and revokes each member’s keys in that workspace', async () => {
    const t = withLogin();
    await t.services.offer(CIRCLE, HOSTED, OFFER);
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));

    expect(t.offers.at(-1)).toEqual([CIRCLE, HOSTED, { ...OFFER, credential: 'member' }]);
    expect(t.mintKeys).toHaveBeenCalledWith(HOSTED, 'Sam · Book club', 'write');
    expect(t.pushed.at(-1)!.grants).toEqual([{ circle: CIRCLE, service: HOSTED, identity: SAM, read: 'token-key-1', write: 'token-key-2' }]);

    await t.services.revoke(CIRCLE, HOSTED, SAM);
    expect(t.revoked).toEqual([['key-1', 'key-2']]);
    expect(t.revokedIn).toEqual([HOSTED]);
  });

  it('retries revokes per service, so a workspace that refuses doesn’t hold up this Mac’s Twenty', async () => {
    const revokedIn: string[] = [];
    const t = withLogin({
      revokeKeys: async (service) => {
        if (service === HOSTED) throw Object.assign(new Error('Twenty refused the owner’s sign-in.'), { reason: 'login_refused' });
        revokedIn.push(service);
      },
    });
    await t.services.grant(grant());
    await t.services.grant(grant({ service: HOSTED, identity: TESS, memberName: 'Tess' }));
    await t.services.sync({ [CIRCLE]: [] });

    expect(revokedIn).toEqual([SERVICE]);
    expect(t.state().revoke).toEqual([{ service: HOSTED, id: 'key-2' }]);
    expect(t.log).toHaveBeenCalledWith('shared service revoke still deferred', { service: HOSTED, keys: 1, error: 'Error', reason: 'login_refused' });
  });

  it('fails a grant with the mint’s sentence and keeps nothing', async () => {
    const t = withLogin({
      mintKeys: async () => {
        throw new Error('Twenty refused the owner’s sign-in.');
      },
    });
    await expect(t.services.grant(grant({ service: HOSTED }))).rejects.toThrow('refused the owner’s sign-in');
    expect(t.state()).toEqual({ grants: [], revoke: [] });
  });

  it('moves every instance grant onto member keys, in every Circle, then serves them with those keys', async () => {
    const OTHER = 'd'.repeat(64);
    let login = false;
    const t = setup({ mintsMemberKeys: (service) => login && service === HOSTED });
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));
    await t.services.grant(grant({ service: HOSTED, circle: OTHER, identity: TESS, memberName: 'Tess' }));
    await t.services.grant(grant());

    expect(await t.services.adoptMemberKeys(HOSTED, () => null)).toBe(0);
    login = true;
    const names = vi.fn((circle: string, identity: string) =>
      identity === SAM ? { memberName: 'Sam', circleName: circle === CIRCLE ? 'Book club' : 'Other' } : { memberName: 'Tess', circleName: 'Other' }
    );
    expect(await t.services.adoptMemberKeys(HOSTED, names)).toBe(2);

    expect(t.mintKeys).toHaveBeenCalledWith(HOSTED, 'Sam · Book club', 'write');
    expect(t.mintKeys).toHaveBeenCalledWith(HOSTED, 'Tess · Other', 'read');
    expect(t.state().grants.filter((g) => g.service === HOSTED)).toEqual([
      { circle: CIRCLE, service: HOSTED, identity: SAM, level: 'write', credential: 'member', read: expect.any(Object), write: expect.any(Object) },
      { circle: OTHER, service: HOSTED, identity: TESS, level: 'read', credential: 'member', read: expect.any(Object) },
    ]);
    expect(t.state().revoke).toEqual([]);
    expect(t.revoked).toEqual([]);
    expect(t.pushed.at(-1)!.grants.filter((g) => g.service === HOSTED).every((g) => g.read.startsWith('token-'))).toBe(true);
    expect(await t.services.adoptMemberKeys(HOSTED, names)).toBe(0);
  });

  it('revokes the keys it minted and keeps the instance grants when one mint fails', async () => {
    let mints = 0;
    const saved: StoredServiceGrantsState = {
      grants: [
        { circle: CIRCLE, service: HOSTED, identity: SAM, level: 'read', credential: 'instance' },
        { circle: CIRCLE, service: HOSTED, identity: TESS, level: 'read', credential: 'instance' },
      ],
      revoke: [],
    };
    const u = setup(
      {
        mintsMemberKeys: () => true,
        mintKeys: async () => {
          if (++mints === 2) throw new Error('Twenty refused the request.');
          return { read: { id: 'm1', token: 'token-m1' } };
        },
      },
      saved
    );
    await expect(u.services.adoptMemberKeys(HOSTED, () => null)).rejects.toThrow('refused the request');
    expect(u.revoked).toEqual([['m1']]);
    expect(u.state()).toEqual(saved);
  });

  it('tells the app once a workspace holds no grants and no queued revokes', async () => {
    let fail = true;
    const released = vi.fn(async () => undefined);
    const t = withLogin({
      released,
      revokeKeys: async () => {
        if (fail) throw Object.assign(new Error('x'), { reason: 'login_refused' });
      },
    });
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.grant(grant({ service: HOSTED, identity: TESS, memberName: 'Tess' }));
    await t.services.revoke(CIRCLE, HOSTED, TESS);
    expect(released).not.toHaveBeenCalled();
    await t.services.withdraw(CIRCLE, HOSTED);
    expect(released).not.toHaveBeenCalled();

    fail = false;
    await t.services.sync();
    expect(released).toHaveBeenCalledWith(HOSTED);
  });

  it('logs the kind of a failed release, with its reason when it has one', async () => {
    const released = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(new TypeError('x'))
      .mockRejectedValueOnce(Object.assign(new Error('x'), { reason: 'login_refused' }));
    const t = withLogin({ released });
    await t.services.withdraw(CIRCLE, HOSTED);
    await t.services.withdraw(CIRCLE, HOSTED);
    expect(t.log).toHaveBeenCalledWith('shared service release failed', { service: HOSTED, error: 'TypeError' });
    expect(t.log).toHaveBeenCalledWith('shared service release failed', { service: HOSTED, error: 'Error', reason: 'login_refused' });
  });

  it('tells the app when a withdrawn workspace had no grants', async () => {
    const released = vi.fn(async () => undefined);
    const t = withLogin({ released });
    await t.services.withdraw(CIRCLE, HOSTED);
    expect(released).toHaveBeenCalledWith(HOSTED);
  });
});

describe('Works while I’m offline (ADR 0072 §7)', () => {
  const URL = 'https://crm.example.com/mcp';
  const names = { circle: CIRCLE, service: HOSTED, identity: SAM, memberName: 'Sam', circleName: 'Book club' };

  function offlineSetup(overrides: Partial<SharedServicesDeps> = {}) {
    const sent: Array<{ circle: string; identity: string; topic: string; payload: unknown }> = [];
    const t = setup({
      mintsMemberKeys: (service) => service === HOSTED,
      handout: async (service) => (service === HOSTED ? { url: URL } : null),
      send: (circle, identity, topic, payload) => {
        sent.push({ circle, identity, topic, payload: structuredClone(payload) });
        return true;
      },
      ...overrides,
    });
    return { ...t, sent };
  }

  it('hands the member their own keys and the workspace’s URL, and keeps serving them through the gateway', async () => {
    const t = offlineSetup();
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));
    await t.services.setOffline({ ...names, offline: true });

    expect(t.sent).toEqual([
      {
        circle: CIRCLE,
        identity: SAM,
        topic: 'service-keys',
        payload: {
          service: HOSTED,
          level: 'write',
          url: URL,
          read: { id: 'key-1', token: 'token-key-1' },
          write: { id: 'key-2', token: 'token-key-2' },
        },
      },
    ]);
    expect(await t.services.levels(CIRCLE, HOSTED)).toEqual([{ identity: SAM, level: 'write', offline: true }]);
    expect(t.pushed.at(-1)!.grants).toEqual([{ circle: CIRCLE, service: HOSTED, identity: SAM, read: 'token-key-1', write: 'token-key-2' }]);
    expect(JSON.stringify(t.log.mock.calls)).not.toContain('token-');
  });

  it('is offered only on a member-key grant of a workspace that hands keys out', async () => {
    const t = offlineSetup();
    await expect(t.services.setOffline({ ...names, offline: true })).rejects.toThrow('Give them access');
    await t.services.grant(grant());
    await expect(t.services.setOffline({ ...names, service: SERVICE, offline: true })).rejects.toThrow('can’t hand members');

    const instance = offlineSetup({ mintsMemberKeys: () => false });
    await instance.services.offer(CIRCLE, HOSTED, OFFER);
    await instance.services.grant(grant({ service: HOSTED }));
    await expect(instance.services.setOffline({ ...names, offline: true })).rejects.toThrow('their own key');
    expect(t.sent).toEqual([]);
  });

  it('sends the hand-out again to members who come online until they answer for the keys it holds now', async () => {
    const t = offlineSetup();
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.setOffline({ ...names, offline: true });
    t.sent.length = 0;

    expect(await t.services.handOut(() => false)).toBe(0);
    expect(await t.services.handOut((circle, identity) => circle === CIRCLE && identity === SAM)).toBe(1);
    expect(t.sent.map((s) => s.topic)).toEqual(['service-keys']);

    // An answer from someone else, or for other keys, changes nothing.
    await t.services.acknowledged(CIRCLE, TESS, { service: HOSTED, read: 'key-1' });
    await t.services.acknowledged(CIRCLE, SAM, { service: HOSTED, read: 'key-0' });
    expect(await t.services.handOut(() => true)).toBe(1);

    await t.services.acknowledged(CIRCLE, SAM, { service: HOSTED, read: 'key-1' });
    expect(await t.services.handOut(() => true)).toBe(0);
    expect(t.state().grants[0]).toMatchObject({ offline: { url: URL, acked: true } });
  });

  it('turned off, gives the gateway new keys first, then revokes the handed-out ones and withdraws them until answered', async () => {
    const t = offlineSetup();
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.setOffline({ ...names, offline: true });
    await t.services.acknowledged(CIRCLE, SAM, { service: HOSTED, read: 'key-1' });
    t.sent.length = 0;

    await t.services.setOffline({ ...names, offline: false });

    expect(t.state().grants).toEqual([
      { circle: CIRCLE, service: HOSTED, identity: SAM, level: 'read', read: { id: 'key-2', token: 'token-key-2' } },
    ]);
    expect(t.pushed.at(-1)!.grants).toEqual([{ circle: CIRCLE, service: HOSTED, identity: SAM, read: 'token-key-2' }]);
    expect(t.revoked).toEqual([['key-1']]);
    expect(t.revokedIn).toEqual([HOSTED]);
    expect(t.sent).toEqual([{ circle: CIRCLE, identity: SAM, topic: 'service-keys-withdrawn', payload: { service: HOSTED } }]);
    expect(await t.services.levels(CIRCLE, HOSTED)).toEqual([{ identity: SAM, level: 'read', offline: false }]);

    expect(await t.services.handOut(() => true)).toBe(1);
    await t.services.acknowledged(CIRCLE, SAM, { service: HOSTED, withdrawn: true });
    expect(await t.services.handOut(() => true)).toBe(0);
    expect(t.state().withdrawn).toEqual([]);
  });

  it('withdraws the keys when the member is removed, and stops for someone no longer in the Circle', async () => {
    const t = offlineSetup();
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.setOffline({ ...names, offline: true });
    t.sent.length = 0;

    await t.services.revoke(CIRCLE, HOSTED, SAM);
    expect(t.revoked).toEqual([['key-1']]);
    expect(t.sent).toEqual([{ circle: CIRCLE, identity: SAM, topic: 'service-keys-withdrawn', payload: { service: HOSTED } }]);
    expect(t.state().withdrawn).toEqual([{ circle: CIRCLE, service: HOSTED, identity: SAM }]);

    await t.services.sync({ [CIRCLE]: [TESS] });
    expect(t.state().withdrawn).toEqual([]);
    expect(await t.services.handOut(() => true)).toBe(0);
  });

  it('drops a removed member’s handed-out keys on sync without a signal they can’t receive', async () => {
    const t = offlineSetup();
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.setOffline({ ...names, offline: true });
    t.sent.length = 0;

    await t.services.sync({ [CIRCLE]: [] });
    expect(t.revoked).toEqual([['key-1']]);
    expect(t.state()).toMatchObject({ grants: [], withdrawn: [] });
    expect(t.sent).toEqual([]);
  });

  it('hands the keys out again at read when the level is lowered, and new keys when it is raised', async () => {
    const t = offlineSetup();
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));
    await t.services.setOffline({ ...names, offline: true });
    await t.services.acknowledged(CIRCLE, SAM, { service: HOSTED, read: 'key-1' });
    t.sent.length = 0;

    await t.services.grant(grant({ service: HOSTED, level: 'read' }));
    expect(t.revoked).toEqual([['key-2']]);
    expect(t.sent).toEqual([
      expect.objectContaining({ topic: 'service-keys', payload: { service: HOSTED, level: 'read', url: URL, read: { id: 'key-1', token: 'token-key-1' } } }),
    ]);

    t.sent.length = 0;
    await t.services.grant(grant({ service: HOSTED, level: 'write' }));
    expect(t.revoked.at(-1)).toEqual(['key-1']);
    expect(t.sent).toEqual([
      expect.objectContaining({ topic: 'service-keys', payload: expect.objectContaining({ level: 'write', read: { id: 'key-3', token: 'token-key-3' } }) }),
    ]);
  });

  it('turns on again without a withdrawal still pending', async () => {
    const t = offlineSetup();
    await t.services.grant(grant({ service: HOSTED }));
    await t.services.setOffline({ ...names, offline: true });
    await t.services.setOffline({ ...names, offline: false });
    await t.services.setOffline({ ...names, offline: true });
    expect(t.state().withdrawn).toEqual([]);
    expect(t.sent.at(-1)).toMatchObject({ topic: 'service-keys', payload: { read: { id: 'key-2' } } });
  });
});

describe('an instance that needs readying before it is shared (Actual)', () => {
  const BUDGET = 'actual.home';
  const RO = 'http://127.0.0.1:5007/home/mcp';
  const FORWARD = {
    methods: ['POST', 'GET', 'DELETE'] as Array<'POST' | 'GET' | 'DELETE'>,
    path: '',
    query: [] as string[],
    headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] },
  };
  const BUDGET_OFFER: ServiceOfferRecord = { kind: 'actual', name: 'Actual (home)', levels: ['read'], available: true, away: false };

  function actualSetup() {
    const order: string[] = [];
    const prepare = vi.fn(async (service: string, levels: ShareLevel[]) => void order.push(`prepare ${service} ${levels.join('+')}`));
    const afterChange = vi.fn(async () => void order.push('after'));
    const t = setup({
      prepare,
      afterChange,
      upstreamFor: async (service) => (service === BUDGET ? { mcpUrl: RO, forward: FORWARD } : null),
      instanceKeys: async (service) => {
        order.push('keys');
        return service === BUDGET ? WORKSPACE_KEYS : null;
      },
    });
    return { ...t, prepare, afterChange, order };
  }

  it('readies the instance for the offer’s levels before checking its keys, and writes the forward rules into the offer', async () => {
    const t = actualSetup();
    await t.services.offer(CIRCLE, BUDGET, { ...BUDGET_OFFER, levels: ['read', 'write'] });
    expect(t.order.slice(0, 2)).toEqual([`prepare ${BUDGET} read+write`, 'keys']);
    expect(t.offers.at(-1)).toEqual([CIRCLE, BUDGET, { ...BUDGET_OFFER, levels: ['read', 'write'], credential: 'instance', forward: FORWARD }]);
  });

  it('readies the instance for a grant’s level before checking its keys', async () => {
    const t = actualSetup();
    await t.services.grant(grant({ service: BUDGET, level: 'write' }));
    expect(t.order.slice(0, 2)).toEqual([`prepare ${BUDGET} read+write`, 'keys']);
  });

  it('fails a grant when readying fails, and keeps nothing', async () => {
    const t = actualSetup();
    t.prepare.mockRejectedValueOnce(new Error('An add-on install is already running.'));
    await expect(t.services.grant(grant({ service: BUDGET }))).rejects.toThrow('already running');
    expect(t.state().grants).toEqual([]);
  });

  it('tells the app every grant left after each change, with the services the change touched', async () => {
    const t = actualSetup();
    await t.services.grant(grant({ service: BUDGET, level: 'write' }));
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], [{ service: BUDGET, level: 'write' }]);
    await t.services.grant(grant({ service: BUDGET, level: 'read' }));
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], [{ service: BUDGET, level: 'read' }]);
    await t.services.offer(CIRCLE, BUDGET, BUDGET_OFFER);
    await t.services.revoke(CIRCLE, BUDGET, SAM);
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], []);
    await t.services.grant(grant({ service: BUDGET, identity: TESS }));
    await t.services.withdraw(CIRCLE, BUDGET);
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], []);
  });

  it('tells the app when an offer narrowed to read lowers write grants, and when sync drops one', async () => {
    const t = actualSetup();
    await t.services.grant(grant({ service: BUDGET, level: 'write' }));
    await t.services.offer(CIRCLE, BUDGET, BUDGET_OFFER);
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], [{ service: BUDGET, level: 'read' }]);
    await t.services.sync({ [CIRCLE]: [] });
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], []);
  });

  it('keeps a change when the app’s follow-up fails, and logs it', async () => {
    const t = actualSetup();
    t.afterChange.mockRejectedValueOnce(new Error('configure failed'));
    await t.services.grant(grant({ service: BUDGET }));
    expect(t.state().grants).toHaveLength(1);
    expect(t.log).toHaveBeenCalledWith('shared service follow-up failed', expect.objectContaining({ services: [BUDGET] }));
  });

  it('undoes the readying when a grant or offer fails after it', async () => {
    const t = actualSetup();
    const keys = vi.fn(async (): Promise<InstanceKeys | null> => ({ read: 'ro' }));
    const failing = setup({ prepare: t.prepare, afterChange: t.afterChange, instanceKeys: keys, upstreamFor: async () => null });
    await expect(failing.services.grant(grant({ service: BUDGET, level: 'write' }))).rejects.toThrow('read-write key');
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], []);
    t.afterChange.mockClear();
    await expect(failing.services.offer(CIRCLE, BUDGET, { ...BUDGET_OFFER, levels: ['read', 'write'] })).rejects.toThrow('read-write key');
    expect(t.afterChange).toHaveBeenLastCalledWith([BUDGET], []);
  });

  it('asks the app to tidy up on every sync, so a follow-up that failed is tried again', async () => {
    const t = actualSetup();
    await t.services.sync();
    expect(t.afterChange).toHaveBeenLastCalledWith([], []);
  });
});

