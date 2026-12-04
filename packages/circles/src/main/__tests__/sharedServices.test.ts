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
  type ServiceGrantsState,
  type SharedServicesDeps,
} from '../sharedServices';

const CIRCLE = 'c'.repeat(64);
const SERVICE = 'twenty.main';
const SAM = 's'.repeat(64);
const TESS = 't'.repeat(64);
const UPSTREAM = { mcpUrl: 'http://127.0.0.1:3000/mcp' };
const HOSTED = 'twenty.acme';
const HOSTED_UPSTREAM = { mcpUrl: 'https://crm.example.com/mcp' };
const WORKSPACE_KEYS: InstanceKeys = { read: 'workspace-ro', write: 'workspace-rw' };

const OFFER: ServiceOfferRecord = { kind: 'twenty', name: 'Book club CRM', levels: ['read', 'write'], available: true, away: false };

function setup(overrides: Partial<SharedServicesDeps> = {}, initial: ServiceGrantsState = { grants: [], revoke: [] }) {
  let state: ServiceGrantsState = structuredClone(initial);
  let minted = 0;
  const pushed: ServiceSharing[] = [];
  const revoked: string[][] = [];
  const offers: Array<[string, string, ServiceOfferRecord | null]> = [];
  const log = vi.fn();
  const mintKeys = vi.fn(async (_name: string, level: ShareLevel): Promise<MemberKeys> => {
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
    mintKeys,
    revokeKeys: async (ids) => void revoked.push(ids),
    upstreamFor: async (service) => (service === SERVICE ? UPSTREAM : service === HOSTED ? HOSTED_UPSTREAM : null),
    instanceKeys: async (service) => (service === HOSTED ? WORKSPACE_KEYS : null),
    setOffer: async (circle, service, offer) => void offers.push([circle, service, offer]),
    deleteOffer: async (circle, service) => void offers.push([circle, service, null]),
    push: async (sharing) => void pushed.push(sharing),
    log,
    ...overrides,
  };
  return { services: createSharedServices(deps), state: () => state, pushed, revoked, offers, mintKeys, log };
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

    expect(t.mintKeys).toHaveBeenCalledWith('Sam · Book club', 'read');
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
      revokeKeys: async (ids) => void order.push(`revoke:${ids.join(',')}`),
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
      revokeKeys: async (ids) => {
        if (fail) throw Object.assign(new Error('Twenty isn’t answering.'), { reason: 'down' });
        revoked.push(ids);
      },
    });
    await t.services.grant(grant({ level: 'write' }));
    await t.services.revoke(CIRCLE, SERVICE, SAM);

    expect(t.state()).toEqual({ grants: [], revoke: ['key-1', 'key-2'] });
    expect(t.log).toHaveBeenCalledWith('shared service revoke deferred', { keys: 2, reason: 'down' });

    await t.services.sync();
    expect(t.state().revoke).toEqual(['key-1', 'key-2']);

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
    expect(await t.services.levels(CIRCLE, SERVICE)).toEqual([{ identity: SAM, level: 'write' }]);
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
      revokeKeys: async (ids) => void order.push(`revoke:${ids.join(',')}`),
    });
    await t.services.grant(grant());
    await t.services.grant(grant({ identity: TESS, memberName: 'Tess', level: 'write' }));
    order.length = 0;

    await t.services.sync({ [CIRCLE]: [SAM] });

    expect(order).toEqual(['push:1', 'revoke:key-2,key-3']);
    expect(t.state()).toEqual({ grants: [expect.objectContaining({ identity: SAM })], revoke: [] });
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

  it('keeps a revoke for a removed member that fails, and retries it with the next sync', async () => {
    let fail = true;
    const revoked: string[][] = [];
    const t = setup({
      revokeKeys: async (ids) => {
        if (fail) throw Object.assign(new Error('Twenty isn’t answering.'), { reason: 'down' });
        revoked.push(ids);
      },
    });
    await t.services.grant(grant({ level: 'write' }));
    await t.services.sync({ [CIRCLE]: [] });
    expect(t.state()).toEqual({ grants: [], revoke: ['key-1', 'key-2'] });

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
    expect(t.state()).toEqual({ grants: [], revoke: ['key-1', 'key-2'] });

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
    expect(t.state().revoke).toEqual(['key-1']);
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
    expect(t.state()).toEqual({ grants: [], revoke: [] });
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
    expect(t.state()).toEqual({ grants: [], revoke: [] });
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
    } as ServiceGrantsState;
    const t = setup({}, saved);

    await t.services.sync();
    expect(t.pushed.at(-1)!.grants).toEqual([{ circle: CIRCLE, service: SERVICE, identity: SAM, read: 'old-rt', write: 'old-wt' }]);
    expect(t.revoked).toEqual([['older']]);

    await t.services.grant(grant({ level: 'read' }));
    expect(t.mintKeys).not.toHaveBeenCalled();
    expect(t.revoked.at(-1)).toEqual(['old-w']);
  });
});
