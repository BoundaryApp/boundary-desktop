import { beforeEach, describe, expect, it, vi } from 'vitest';
import { localDay } from '../../shared/utils';

const state = vi.hoisted(() => ({
  circles: { status: 'running', snapshot: { identity: 'ada', circles: [] as unknown[] } } as Record<string, unknown>,
  records: new Map<string, unknown[] | Error>(),
  levels: new Map<string, Array<{ identity: string; level: 'read' | 'write'; offline?: boolean }>>(),
  shareable: vi.fn(),
  ownerSignIn: vi.fn(),
  setOwnerLogin: vi.fn(),
  offer: vi.fn(),
  grant: vi.fn(),
  withdraw: vi.fn(),
  adoptMemberKeys: vi.fn(),
  retry: vi.fn(),
  broadcast: vi.fn(),
  used: [] as unknown[] | Error,
  served: undefined as unknown,
  log: vi.fn(),
  use: vi.fn(),
  entryNames: vi.fn(),
  /** Circles' event handlers by hook name; an event reaches the handlers added since the test began. */
  handlers: new Map<string, Array<(event: unknown) => void>>(),
}));
const hook = vi.hoisted(() => (name: string) => (handler: (event: never) => void) => {
  state.handlers.set(name, [...(state.handlers.get(name) ?? []), handler as (event: unknown) => void]);
  return (): void => undefined;
});

vi.mock('../circlesService', () => ({
  getCirclesState: () => state.circles,
  circleByKey: (key: string) => (state.circles as { snapshot: { circles: { key: string }[] } }).snapshot.circles.find((circle) => circle.key === key),
  getCircleRecords: vi.fn(async (circle: string) => {
    const records = state.records.get(circle) ?? [];
    if (records instanceof Error) throw records;
    return { success: true, records };
  }),
  unwrapCirclesResult: async (result: Promise<unknown>) => result,
  getSharedServices: () => ({
    levels: async (circle: string, service: string) => state.levels.get(`${circle}/${service}`) ?? [],
    offer: state.offer,
    grant: state.grant,
    withdraw: state.withdraw,
    handOut: async (): Promise<void> => undefined,
    adoptMemberKeys: state.adoptMemberKeys,
  }),
  retrySharedServices: state.retry,
  presentCircleKeys: () => new Set((state.circles as { snapshot: { circles: { key: string }[] } }).snapshot.circles.map((circle) => circle.key)),
  onCircleRecord: (_app: string, handler: () => void) => hook('record')(handler),
  onCircleSignal: vi.fn(),
  onCirclesReady: hook('ready'),
  onCirclesSnapshot: hook('snapshot'),
  onCircleLeaving: hook('leaving'),
  onCircleRemoved: hook('removed'),
}));
vi.mock('../circlesStore', () => ({ getServedServiceUsage: () => state.served }));
vi.mock('../usedServicesRuntime', () => ({
  getUsedServices: () => ({
    list: async () => {
      if (state.used instanceof Error) throw state.used;
      return state.used;
    },
    use: state.use,
  }),
}));
vi.mock('../awayMode', () => ({ setAwayBlocker: vi.fn() }));
vi.mock('../circlesHost', () => ({
  circlesHost: () => ({ persistDebugLog: state.log, broadcast: state.broadcast }),
  circlesSharing: () => ({
    services: {
      shareable: state.shareable,
      ownerSignIn: state.ownerSignIn,
      // Boundary's rule (circleSharing.ts): Twenty here or with a kept sign-in; always for an
      // add-on whose catalog entry has owner fields (Todo lists), never for one without (Actual).
      mintsMemberKeys: (service: string) => {
        const kind = service.split('.')[0];
        if (kind !== 'twenty') return kind === 'vikunja';
        const signIn = state.ownerSignIn(service);
        return service === 'twenty.main' || signIn === 'saved' || signIn === 'refused';
      },
      setOwnerLogin: state.setOwnerLogin,
      entryNames: state.entryNames,
      addonName: (kind: string) => ({ twenty: 'Twenty', actual: 'Actual', vikunja: 'Todo lists' })[kind] ?? null,
      ownerField: (kind: string) => ({ twenty: 'email', vikunja: 'username' })[kind] ?? null,
    },
    requireHostCallbacks: (): void => undefined,
  }),
}));

import { setAwayBlocker } from '../awayMode';
import { getCircleRecords } from '../circlesService';
import { listenForServices, readServicesView, servicesView, setServiceOwnerLogin, shareService, stopSharingService, useService } from '../servicesView';

const member = (identity: string, name: string, online = true, isMe = false) => ({ identity, name, role: 'member', isMe, online });
const family = { key: 'c1', name: 'Family', members: [member('ada', 'Ada', true, true), member('bo', 'Bo', false), member('cy', 'Cy')] };
const offer = (identity: string, key: string, value: Record<string, unknown> = {}) => ({
  app: 'services',
  scope: 'member',
  identity,
  key,
  value: { kind: 'twenty', name: 'Twenty', levels: ['read'], available: true, away: false, ...value },
  circleKey: 'c1',
  confirmed: true,
});

beforeEach(() => {
  state.circles = { status: 'running', snapshot: { identity: 'ada', circles: [family] }, providers: {} };
  state.records = new Map();
  state.levels = new Map();
  state.shareable.mockReset().mockResolvedValue([{ service: 'twenty.main', name: 'Twenty' }]);
  state.entryNames.mockReset().mockResolvedValue({ twenty: 'crm-{slug}', actual: 'budget-{slug}', vikunja: 'todos-{slug}' });
  state.ownerSignIn.mockReset().mockReturnValue('askable');
  state.setOwnerLogin.mockReset().mockResolvedValue(undefined);
  state.offer.mockReset().mockResolvedValue(undefined);
  state.grant.mockReset().mockResolvedValue(undefined);
  state.withdraw.mockReset().mockResolvedValue(undefined);
  state.adoptMemberKeys.mockReset().mockResolvedValue(0);
  state.retry.mockReset().mockResolvedValue(undefined);
  state.broadcast.mockReset();
  state.handlers = new Map();
  vi.mocked(setAwayBlocker).mockReset();
  state.used = [];
  state.served = undefined;
  state.log.mockReset();
  state.use.mockReset().mockResolvedValue({ slug: 'bo-family' });
});

describe('useService', () => {
  const forward = { methods: ['POST', 'GET', 'DELETE'], path: '', query: [] as string[], headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] } };

  it('passes the offer’s forward rules on, so the listener follows them', async () => {
    state.records.set('c1', [offer('bo', 'twenty.acme', { forward }), offer('cy', 'twenty.acme')]);
    await useService({ circle: 'c1', provider: 'bo', service: 'twenty.acme', access: 'read' });
    expect(state.use).toHaveBeenCalledWith(expect.objectContaining({ provider: 'bo', service: 'twenty.acme', forward }));
  });

  it('passes no rules for an offer without them', async () => {
    state.records.set('c1', [offer('bo', 'twenty.acme')]);
    await useService({ circle: 'c1', provider: 'bo', service: 'twenty.acme', access: 'read' });
    expect(state.use.mock.calls[0]![0]).not.toHaveProperty('forward');
  });
});

describe('servicesView', () => {
  it('lists a used service whose Circle is gone, so it can be stopped', async () => {
    state.used = [
      { circle: 'c1', provider: 'bo', service: 'twenty.main', slug: 'bo-family', direct: false },
      { circle: 'gone', provider: 'zed', service: 'twenty.main', slug: 'zed-test-r1', direct: false },
    ];
    const view = await servicesView();
    expect(view.offered).toEqual([
      expect.objectContaining({ circle: 'gone', provider: 'zed', service: 'twenty.main', slug: 'zed-test-r1', gone: true, online: false }),
    ]);
  });

  it('is empty until Circles is running', async () => {
    state.circles = { status: 'starting', snapshot: { identity: 'ada', circles: [family] }, providers: {} };
    await expect(servicesView()).resolves.toEqual({ sharing: [], offered: [] });
  });

  it('lists each shareable workspace per Circle, unshared, with every other member at no access', async () => {
    const view = await servicesView();
    expect(view.sharing).toEqual([
      {
        service: 'twenty.main',
        credential: 'member',
        ownerSignIn: null,
        handout: false,
        circle: 'c1',
        circleName: 'Family',
        offer: null,
        members: [
          { identity: 'bo', name: 'Bo', level: null, callsToday: 0, offline: false },
          { identity: 'cy', name: 'Cy', level: null, callsToday: 0, offline: false },
        ],
      },
    ]);
  });

  it('shows a shared workspace with its offer, each member’s grant and today’s calls', async () => {
    state.records.set('c1', [offer('ada', 'twenty.main', { levels: ['read', 'write'], away: true })]);
    state.levels.set('c1/twenty.main', [{ identity: 'bo', level: 'write' }]);
    state.served = { day: localDay(new Date()), counts: { bo: { requests: 4, tokens: 0 } } };

    const [sharing] = (await servicesView()).sharing;
    expect(sharing.offer).toEqual({ levels: ['read', 'write'], away: true, available: true });
    expect(sharing.members).toEqual([
      { identity: 'bo', name: 'Bo', level: 'write', callsToday: 4, offline: false },
      { identity: 'cy', name: 'Cy', level: null, callsToday: 0, offline: false },
    ]);
  });

  it('offers Works while I’m offline only on a hosted workspace with a kept sign-in that hands keys out, and shows who has it', async () => {
    state.shareable.mockResolvedValue([
      { service: 'twenty.main', name: 'Twenty' },
      { service: 'twenty.acme', name: 'Twenty (acme)', handout: true },
      { service: 'twenty.beta', name: 'Twenty (beta)', handout: true },
    ]);
    state.ownerSignIn.mockImplementation((service: string) => (service === 'twenty.acme' ? 'saved' : 'refused'));
    state.records.set('c1', [offer('ada', 'twenty.acme')]);
    state.levels.set('c1/twenty.acme', [{ identity: 'bo', level: 'read', offline: true }]);

    const rows = (await servicesView()).sharing;
    expect(rows.map((sharing) => [sharing.service, sharing.handout])).toEqual([
      ['twenty.main', false],
      ['twenty.acme', true],
      ['twenty.beta', false],
    ]);
    expect(rows[1]!.members.map((member) => [member.identity, member.offline])).toEqual([
      ['bo', true],
      ['cy', false],
    ]);
  });

  it('counts no calls from another day', async () => {
    state.records.set('c1', [offer('ada', 'twenty.main')]);
    state.served = { day: '2000-01-01', counts: { bo: { requests: 4, tokens: 0 } } };
    const [sharing] = (await servicesView()).sharing;
    expect(sharing.members[0].callsToday).toBe(0);
  });

  it('keeps a workspace that is still offered after it was disconnected, so it can be stopped', async () => {
    state.records.set('c1', [offer('ada', 'twenty.acme', { name: 'Twenty (acme)' })]);
    const services = (await servicesView()).sharing.map((sharing) => [sharing.service, sharing.credential, Boolean(sharing.offer)]);
    expect(services).toEqual([
      ['twenty.main', 'member', false],
      ['twenty.acme', 'instance', true],
    ]);
  });

  it('falls back to this Mac’s Twenty when the shareable workspaces can’t be read', async () => {
    state.shareable.mockRejectedValue(new Error('stack down'));
    expect((await servicesView()).sharing.map((sharing) => sharing.service)).toEqual(['twenty.main']);
  });

  it('lists what others offer, with presence, credential and whether this user uses it', async () => {
    state.circles = { ...state.circles, providers: { bo: { private: false, trusted: true } } };
    state.records.set('c1', [
      offer('bo', 'twenty.main', { levels: ['read', 'write'] }),
      offer('cy', 'twenty.acme', { name: 'Twenty (acme)', credential: 'instance', available: false }),
    ]);
    state.used = [{ circle: 'c1', provider: 'bo', service: 'twenty.main', slug: 'bo-family', direct: true }];

    const { offered } = await servicesView();
    expect(offered).toEqual([
      {
        circle: 'c1',
        circleName: 'Family',
        provider: 'bo',
        providerName: 'Bo',
        online: false,
        service: 'twenty.main',
        name: 'Twenty',
        levels: ['read', 'write'],
        credential: 'member',
        available: true,
        slug: 'bo-family',
        direct: true,
        trusted: true,
      },
      {
        circle: 'c1',
        circleName: 'Family',
        provider: 'cy',
        providerName: 'Cy',
        online: true,
        service: 'twenty.acme',
        name: 'Twenty (acme)',
        levels: ['read'],
        credential: 'instance',
        available: false,
        slug: null,
        direct: false,
        trusted: false,
      },
    ]);
  });

  it('leaves out offers from people no longer in the Circle and records that don’t parse', async () => {
    state.records.set('c1', [offer('dee', 'twenty.main'), { ...offer('bo', 'twenty.main'), value: { kind: 'twenty' } }]);
    expect((await servicesView()).offered).toEqual([]);
  });

  it('logs a Circle whose records can’t be read and goes on with the others', async () => {
    const studio = { key: 'c2', name: 'Studio', members: [member('ada', 'Ada', true, true), member('eve', 'Eve')] };
    state.circles = { status: 'running', snapshot: { identity: 'ada', circles: [family, studio] }, providers: {} };
    state.records.set('c1', Object.assign(new Error('busy'), { name: 'TimeoutError' }));
    state.records.set('c2', [offer('eve', 'twenty.main')]);

    const view = await servicesView();
    expect(state.log).toHaveBeenCalledWith('circles', 'services records unread', { circle: 'c1', error: 'TimeoutError' });
    expect(view.offered.map((item) => item.provider)).toEqual(['eve']);
    expect(view.sharing.map((item) => item.circle)).toEqual(['c1', 'c2']);
  });

  it('says where a hosted workspace stands on member keys, and uses them once a sign-in is kept', async () => {
    state.records.set('c1', [offer('ada', 'twenty.acme'), offer('ada', 'twenty.beta')]);
    state.ownerSignIn.mockImplementation((service: string) => (service === 'twenty.acme' ? 'refused' : 'askable'));
    const rows = (await servicesView()).sharing.map((sharing) => [sharing.service, sharing.credential, sharing.ownerSignIn]);
    expect(rows).toEqual([
      ['twenty.main', 'member', null],
      ['twenty.acme', 'member', 'refused'],
      ['twenty.beta', 'instance', 'askable'],
    ]);
    expect(state.ownerSignIn).not.toHaveBeenCalledWith('twenty.main');
  });
});

describe('readServicesView', () => {
  it('logs a failed read by its error name only, then fails', async () => {
    state.used = Object.assign(new Error('the used-services file at /secret/path is unreadable'), { name: 'SyntaxError' });
    await expect(readServicesView()).rejects.toThrow('unreadable');
    expect(state.log).toHaveBeenCalledWith('circles', 'services view failed', { error: 'SyntaxError' });
  });

  it('logs nothing when the read succeeds', async () => {
    await readServicesView();
    expect(state.log).not.toHaveBeenCalledWith('circles', 'services view failed', expect.anything());
  });
});

describe('setServiceOwnerLogin', () => {
  const studio = { key: 'c2', name: 'Studio', members: [member('ada', 'Ada', true, true), member('eve', 'Eve')] };

  it('keeps the sign-in, rewrites each offer that used the workspace’s keys, moves grants and retries revokes', async () => {
    state.circles = { status: 'running', snapshot: { identity: 'ada', circles: [family, studio] }, providers: {} };
    state.records.set('c1', [offer('ada', 'twenty.acme', { credential: 'instance', levels: ['read', 'write'] })]);
    state.records.set('c2', [offer('ada', 'twenty.acme', { credential: 'member' }), offer('eve', 'twenty.acme', { credential: 'instance' })]);
    const order: string[] = [];
    state.setOwnerLogin.mockImplementation(async () => void order.push('login'));
    state.offer.mockImplementation(async (circle: string) => void order.push(`offer:${circle}`));
    state.adoptMemberKeys.mockImplementation(async () => (order.push('adopt'), 1));
    state.retry.mockImplementation(async () => void order.push('retry'));

    await setServiceOwnerLogin({ service: 'twenty.acme', email: ' owner@example.com ', password: 'pw' });

    expect(state.setOwnerLogin).toHaveBeenCalledWith('twenty.acme', { email: 'owner@example.com', password: 'pw' });
    expect(order).toEqual(['login', 'offer:c1', 'adopt', 'retry']);
    expect(state.offer).toHaveBeenCalledWith('c1', 'twenty.acme', expect.objectContaining({ levels: ['read', 'write'], credential: 'instance' }));
    const names = state.adoptMemberKeys.mock.calls[0][1] as (circle: string, identity: string) => unknown;
    expect(names('c2', 'eve')).toEqual({ memberName: 'Eve', circleName: 'Studio' });
    expect(names('c2', 'zed')).toBeNull();
    expect(state.broadcast).toHaveBeenCalledWith('circles:services-changed');
  });

  it('stops at a refused sign-in and changes nothing', async () => {
    state.setOwnerLogin.mockRejectedValue(new Error('Twenty refused the owner’s sign-in.'));
    await expect(setServiceOwnerLogin({ service: 'twenty.acme', email: 'o@example.com', password: 'pw' })).rejects.toThrow('refused');
    expect(state.adoptMemberKeys).not.toHaveBeenCalled();
    expect(state.retry).not.toHaveBeenCalled();
  });

  it('refuses this Mac’s Twenty and an empty sign-in before asking the app', async () => {
    await expect(setServiceOwnerLogin({ service: 'twenty.main', email: 'o@example.com', password: 'pw' })).rejects.toThrow('hosted');
    await expect(setServiceOwnerLogin({ service: 'twenty.acme', email: ' ', password: 'pw' })).rejects.toThrow('email and password');
    await expect(setServiceOwnerLogin({ service: 'twenty.acme', email: 'o@example.com', password: '' })).rejects.toThrow('email and password');
    expect(state.setOwnerLogin).not.toHaveBeenCalled();
  });
});

describe('any shareable add-on (ADR 0076)', () => {
  const budget = { service: 'actual.home', name: 'Actual (home)' };

  it('lists each add-on’s instances to share and what others offer of them, next to Twenty’s', async () => {
    state.shareable.mockResolvedValue([{ service: 'twenty.main', name: 'Twenty' }, budget, { service: 'vikunja.main', name: 'Todo lists' }]);
    state.records.set('c1', [
      offer('ada', 'actual.home', { kind: 'actual', name: 'Actual (home)' }),
      offer('bo', 'actual.work', { kind: 'actual', name: 'Actual (work)', credential: 'instance' }),
      offer('cy', 'vikunja.main', { kind: 'vikunja', name: 'Todo lists' }),
    ]);
    const view = await servicesView();
    expect(view.sharing.map((row) => row.service)).toEqual(['twenty.main', 'actual.home', 'vikunja.main']);
    expect(view.sharing.find((row) => row.service === 'actual.home')?.offer).toEqual({ levels: ['read'], away: false, available: true });
    expect(view.offered.map((row) => [row.service, row.name, row.credential])).toEqual([
      ['actual.work', 'Actual (work)', 'instance'],
      ['vikunja.main', 'Todo lists', 'member'],
    ]);
  });

  it('names the agent entry of a used offer from its add-on’s manifest, and leaves it out for Twenty', async () => {
    state.records.set('c1', [
      offer('bo', 'actual.work', { kind: 'actual' }),
      offer('bo', 'twenty.main'),
    ]);
    state.used = [
      { circle: 'c1', provider: 'bo', service: 'actual.work', slug: 'bo-family', direct: false },
      { circle: 'c1', provider: 'bo', service: 'twenty.main', slug: 'bo-family', direct: false, access: 'write' },
    ];
    const view = await servicesView();
    expect(view.offered.find((row) => row.service === 'actual.work')).toMatchObject({ entry: 'budget-bo-family', access: 'read' });
    expect(view.offered.find((row) => row.service === 'twenty.main')).not.toHaveProperty('entry');
    // Twenty's access is read from its own workspaces on its page.
    expect(view.offered.find((row) => row.service === 'twenty.main')).not.toHaveProperty('access');
    expect(view.offered.find((row) => row.service === 'actual.work' && row.slug === null)).toBeUndefined();
  });

  it('keeps a used offer’s access when the agent entry names can’t be read', async () => {
    state.entryNames.mockRejectedValue(new Error('addon.sh list --json timed out'));
    state.records.set('c1', [offer('bo', 'vikunja.main', { kind: 'vikunja' })]);
    state.used = [{ circle: 'c1', provider: 'bo', service: 'vikunja.main', slug: 'bo-family', direct: false, access: 'write' }];
    const view = await servicesView();
    const row = view.offered.find((candidate) => candidate.service === 'vikunja.main');
    expect(row).toMatchObject({ access: 'write', slug: 'bo-family' });
    expect(row).not.toHaveProperty('entry');
  });

  it('names a used instance whose Circle is gone by its add-on, with its entry', async () => {
    state.used = [{ circle: 'gone', provider: 'zed', service: 'vikunja.main', slug: 'zed-test', direct: false }];
    const view = await servicesView();
    expect(view.offered).toEqual([expect.objectContaining({ service: 'vikunja.main', name: 'Todo lists', entry: 'todos-zed-test', gone: true })]);
  });

  it('passes an owner sign-in for another add-on’s instance on to the app', async () => {
    await setServiceOwnerLogin({ service: 'vikunja.work', email: ' owner ', password: 'pw' });
    expect(state.setOwnerLogin).toHaveBeenCalledWith('vikunja.work', { email: 'owner', password: 'pw' });
  });

  it('asks for the owner’s username when that add-on signs in with one', async () => {
    await expect(setServiceOwnerLogin({ service: 'vikunja.work', email: ' ', password: 'pw' })).rejects.toThrow('Enter the owner’s username and password.');
    await expect(setServiceOwnerLogin({ service: 'twenty.acme', email: ' ', password: 'pw' })).rejects.toThrow('Enter the owner’s email and password.');
    expect(state.setOwnerLogin).not.toHaveBeenCalled();
  });

  it('is shared with an offer of kind actual, named as the app named it', async () => {
    state.shareable.mockResolvedValue([budget]);
    await shareService({ circle: 'c1', service: 'actual.home', write: true, away: false, members: { cy: 'write' } });
    expect(state.offer).toHaveBeenCalledWith('c1', 'actual.home', {
      kind: 'actual',
      name: 'Actual (home)',
      levels: ['read', 'write'],
      available: true,
      away: false,
    });
    expect(state.grant).toHaveBeenCalledWith(expect.objectContaining({ service: 'actual.home', identity: 'cy', level: 'write' }));
  });

  it('can be stopped', async () => {
    await stopSharingService('c1', 'actual.home');
    expect(state.withdraw).toHaveBeenCalledWith('c1', 'actual.home');
  });

  it('is used from a Circle like any shared service, the app’s registry deciding whether this stack can (ADR 0076)', async () => {
    state.records.set('c1', [offer('bo', 'actual.home', { kind: 'actual' })]);
    await useService({ circle: 'c1', provider: 'bo', service: 'actual.home', access: 'read' });
    expect(state.use).toHaveBeenCalledWith(expect.objectContaining({ provider: 'bo', service: 'actual.home', access: 'read' }));
  });
});

describe('keeping the Mac awake for shared services (ADR 0048 §8)', () => {
  const studio = { key: 'c2', name: 'Studio', members: [member('ada', 'Ada', true, true), member('eve', 'Eve')] };
  const emit = (name: string, event?: unknown): void => state.handlers.get(name)?.forEach((handler) => handler(event));
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const awake = () => vi.mocked(setAwayBlocker).mock.lastCall;
  /** As the service does it: the handlers hear the snapshot before the state has it. */
  const snapshot = (...circles: unknown[]): void => {
    const next = { identity: 'ada', circles };
    emit('snapshot', next);
    state.circles = { ...state.circles, snapshot: next };
  };
  /** Makes the next records read wait for the returned function. */
  const holdNextRead = () => {
    let release!: () => void;
    vi.mocked(getCircleRecords).mockImplementationOnce(async (circle) => {
      const records = state.records.get(circle);
      await new Promise<void>((resolve) => (release = resolve));
      return { success: true, records } as Awaited<ReturnType<typeof getCircleRecords>>;
    });
    return () => release();
  };

  /** Offers a service with away mode on in each of `offered`, and starts listening. */
  async function start(...offered: string[]): Promise<void> {
    snapshot(family, studio);
    for (const circle of offered) state.records.set(circle, [offer('ada', 'twenty.main', { away: true })]);
    listenForServices();
    emit('ready');
    await flush();
    expect(awake()).toEqual([true, 'services']);
  }

  // Leaving and deleting a Circle both emit `leaving`.
  it.each(['leaving', 'removed'])('stops on %s for the only Circle with an away offer, whose records can still be read', async (event) => {
    await start('c1');
    emit(event, 'c1');
    await flush();
    expect(awake()).toEqual([false, 'services']);
  });

  it.each(['leaving', 'removed'])('goes on after %s while another Circle has an away offer', async (event) => {
    await start('c1', 'c2');
    emit(event, 'c1');
    await flush();
    expect(vi.mocked(setAwayBlocker).mock.calls).not.toContainEqual([false, 'services']);
    expect(awake()).toEqual([true, 'services']);
  });

  it('still leaves the Circle out when a record changes before the next snapshot', async () => {
    await start('c1');
    emit('leaving', 'c1');
    emit('record');
    await flush();
    expect(awake()).toEqual([false, 'services']);
  });

  it('isn’t started again by an earlier check that finishes last', async () => {
    await start('c1');
    const release = holdNextRead();
    emit('record');
    emit('leaving', 'c1');
    await flush();
    release();
    await flush();
    expect(awake()).toEqual([false, 'services']);
  });

  it('leaves the Circle out of a check that the snapshot without it arrives during', async () => {
    await start('c1');
    emit('leaving', 'c1');
    snapshot(studio);
    await flush();
    expect(awake()).toEqual([false, 'services']);
  });

  it('isn’t started again by a check that Circles stopping interrupts', async () => {
    await start('c1');
    const release = holdNextRead();
    emit('record');
    state.circles = { ...state.circles, status: 'stopped' };
    release();
    await flush();
    expect(awake()).toEqual([false, 'services']);
  });

  it.each([
    ['in the snapshot when the user left', true],
    ['already out of it', false],
  ])('counts the Circle again once the user rejoins and offers there, when it was %s', async (_when, listed) => {
    await start('c1');
    if (!listed) snapshot(studio);
    emit('leaving', 'c1');
    await flush();
    expect(awake()).toEqual([false, 'services']);
    if (listed) snapshot(studio);
    snapshot(family, studio);
    emit('record');
    await flush();
    expect(awake()).toEqual([true, 'services']);
  });
});
