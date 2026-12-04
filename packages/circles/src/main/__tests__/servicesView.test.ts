import { beforeEach, describe, expect, it, vi } from 'vitest';
import { localDay } from '../../shared/utils';

const state = vi.hoisted(() => ({
  circles: { status: 'running', snapshot: { identity: 'ada', circles: [] as unknown[] } } as Record<string, unknown>,
  records: new Map<string, unknown[] | Error>(),
  levels: new Map<string, Array<{ identity: string; level: 'read' | 'write' }>>(),
  shareable: vi.fn(),
  used: [] as unknown[],
  served: undefined as unknown,
  log: vi.fn(),
}));

vi.mock('../circlesService', () => ({
  getCirclesState: () => state.circles,
  getCircleRecords: vi.fn(async (circle: string) => {
    const records = state.records.get(circle) ?? [];
    if (records instanceof Error) throw records;
    return { success: true, records };
  }),
  unwrapCirclesResult: async (result: Promise<unknown>) => result,
  getSharedServices: () => ({ levels: async (circle: string, service: string) => state.levels.get(`${circle}/${service}`) ?? [] }),
  onCircleRecord: vi.fn(),
  onCirclesReady: vi.fn(),
}));
vi.mock('../circlesStore', () => ({ getServedServiceUsage: () => state.served }));
vi.mock('../usedServicesRuntime', () => ({ getUsedServices: () => ({ list: async () => state.used }) }));
vi.mock('../awayMode', () => ({ setAwayBlocker: vi.fn() }));
vi.mock('../circlesHost', () => ({
  circlesHost: () => ({ persistDebugLog: state.log, broadcast: vi.fn() }),
  circlesSharing: () => ({ services: { shareable: state.shareable } }),
}));

import { servicesView } from '../servicesView';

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
  state.circles = { status: 'running', snapshot: { identity: 'ada', circles: [family] } };
  state.records = new Map();
  state.levels = new Map();
  state.shareable.mockReset().mockResolvedValue([{ service: 'twenty.main', name: 'Twenty' }]);
  state.used = [];
  state.served = undefined;
  state.log.mockReset();
});

describe('servicesView', () => {
  it('is empty until Circles is running', async () => {
    state.circles = { status: 'starting', snapshot: { identity: 'ada', circles: [family] } };
    await expect(servicesView()).resolves.toEqual({ sharing: [], offered: [] });
  });

  it('lists each shareable workspace per Circle, unshared, with every other member at no access', async () => {
    const view = await servicesView();
    expect(view.sharing).toEqual([
      {
        service: 'twenty.main',
        credential: 'member',
        circle: 'c1',
        circleName: 'Family',
        offer: null,
        members: [
          { identity: 'bo', name: 'Bo', level: null, callsToday: 0 },
          { identity: 'cy', name: 'Cy', level: null, callsToday: 0 },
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
      { identity: 'bo', name: 'Bo', level: 'write', callsToday: 4 },
      { identity: 'cy', name: 'Cy', level: null, callsToday: 0 },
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
    state.records.set('c1', [
      offer('bo', 'twenty.main', { levels: ['read', 'write'] }),
      offer('cy', 'twenty.acme', { name: 'Twenty (acme)', credential: 'instance', available: false }),
    ]);
    state.used = [{ circle: 'c1', provider: 'bo', service: 'twenty.main', slug: 'bo-family' }];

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
      },
    ]);
  });

  it('leaves out offers from people no longer in the Circle and records that don’t parse', async () => {
    state.records.set('c1', [offer('dee', 'twenty.main'), { ...offer('bo', 'twenty.main'), value: { kind: 'twenty' } }]);
    expect((await servicesView()).offered).toEqual([]);
  });

  it('logs a Circle whose records can’t be read and goes on with the others', async () => {
    const studio = { key: 'c2', name: 'Studio', members: [member('ada', 'Ada', true, true), member('eve', 'Eve')] };
    state.circles = { status: 'running', snapshot: { identity: 'ada', circles: [family, studio] } };
    state.records.set('c1', Object.assign(new Error('busy'), { name: 'TimeoutError' }));
    state.records.set('c2', [offer('eve', 'twenty.main')]);

    const view = await servicesView();
    expect(state.log).toHaveBeenCalledWith('circles', 'services records unread', { circle: 'c1', error: 'TimeoutError' });
    expect(view.offered.map((item) => item.provider)).toEqual(['eve']);
    expect(view.sharing.map((item) => item.circle)).toEqual(['c1', 'c2']);
  });
});
