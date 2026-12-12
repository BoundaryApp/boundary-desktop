import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listAddonInstances, readInstanceSecret, setInstanceShare, sharedReadWrite, shareForwardRules, type AddonInstance } from '../../addons/addonInstances';
import { createListenerSharing, type ListenerSharingDeps } from '../listenerSharing';

vi.mock('../../addons/addonInstances', () => ({
  listAddonInstances: vi.fn(),
  readInstanceSecret: vi.fn(),
  setInstanceShare: vi.fn(),
  sharedReadWrite: vi.fn(async () => []),
  shareForwardRules: vi.fn(),
}));

// Actual's `share.forward` as stack v0.3.20's `addon.sh list --json` prints it.
const STACK_FORWARD = {
  methods: ['POST', 'GET', 'DELETE'],
  path: '',
  query: [] as string[],
  headers: { request: ['Mcp-Session-Id'], response: ['Mcp-Session-Id'] },
};
const FORWARD = { ...STACK_FORWARD, headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] } };

/** A budget as `addon.sh instances actual --json` reports it at v0.3.20 with host ports on. */
const budget = (overrides: Partial<AddonInstance> = {}): AddonInstance => ({
  slug: 'home',
  on: true,
  access: 'read',
  trust: 'trusted',
  url: 'http://127.0.0.1:5007/home/mcp',
  urls: { ro: 'http://127.0.0.1:5007/home/mcp', rw: null },
  levels: { ro: true, rw: false },
  endpoint: false,
  ...overrides,
});
const SERVED_RW = { urls: { ro: 'http://127.0.0.1:5007/home/mcp', rw: 'http://127.0.0.1:5008/home/mcp' }, levels: { ro: true, rw: true } };

const stack = { runScript: vi.fn(), env: {} };

function setup(overrides: Partial<ListenerSharingDeps> = {}) {
  let hostPorts = true;
  const order: string[] = [];
  const deps: ListenerSharingDeps = {
    addon: 'actual',
    setting: 'host_ports',
    title: 'Actual',
    noun: 'budget',
    stack: async () => stack,
    portUrl: (port) => `http://localhost:${port + 10000}`,
    addonOn: async () => true,
    listenersOn: async () => hostPorts,
    setListeners: vi.fn(async (on: boolean) => {
      order.push(`host ports ${on}`);
      hostPorts = on;
      return { ok: true as const, hostPorts: null };
    }),
    exclusive: vi.fn(<T>(work: () => Promise<T>): Promise<T> => {
      order.push('lock');
      return work();
    }) as ListenerSharingDeps['exclusive'],
    log: vi.fn(),
    ...overrides,
  };
  const setHostPortsOff = () => (hostPorts = false);
  return { actual: createListenerSharing(deps), deps, order, setHostPortsOff };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listAddonInstances).mockResolvedValue([budget()]);
  vi.mocked(shareForwardRules).mockResolvedValue(STACK_FORWARD);
  vi.mocked(sharedReadWrite).mockResolvedValue([]);
  vi.mocked(readInstanceSecret).mockImplementation(async (_stack, _sid, _slug, level) => `token-${level}`);
});

describe('which budgets can be shared', () => {
  it('is every budget this Mac connected, by its slug, and none a Circle shares with this user', async () => {
    vi.mocked(listAddonInstances).mockResolvedValue([budget(), budget({ slug: 'bo-family', endpoint: true }), budget({ slug: 'work', url: null, urls: { ro: null, rw: null } })]);
    await expect(setup().actual.shareable()).resolves.toEqual([
      { service: 'actual.home', name: 'Actual (home)' },
      { service: 'actual.work', name: 'Actual (work)' },
    ]);
    expect(listAddonInstances).toHaveBeenCalledWith(stack, 'actual');
  });

  it('is none when the stack can’t say', async () => {
    vi.mocked(listAddonInstances).mockRejectedValue(new Error('addon.sh instances actual exited with code 2'));
    await expect(setup().actual.shareable()).resolves.toEqual([]);
    await expect(setup({ stack: async () => null }).actual.shareable()).resolves.toEqual([]);
  });
});

describe('where the gateway reaches a budget', () => {
  it('is the read-only listener through the stack endpoints, with Actual’s forward rules and no write URL while it isn’t served read-write', async () => {
    await expect(setup().actual.upstream('home')).resolves.toEqual({
      mcpUrl: 'http://localhost:15007/home/mcp',
      writeMcpUrl: null,
      forward: FORWARD,
    });
  });

  it('sends writes to the read-write listener once the budget is served there', async () => {
    vi.mocked(listAddonInstances).mockResolvedValue([budget(SERVED_RW)]);
    await expect(setup().actual.upstream('home')).resolves.toMatchObject({ writeMcpUrl: 'http://localhost:15008/home/mcp' });
  });

  it('is null while the listeners are off, for an unknown or used budget, or when the rules don’t check out', async () => {
    vi.mocked(listAddonInstances).mockResolvedValue([budget({ url: null, urls: { ro: null, rw: null } }), budget({ slug: 'bo', endpoint: true })]);
    const { actual } = setup();
    await expect(actual.upstream('home')).resolves.toBeNull();
    await expect(actual.upstream('bo')).resolves.toBeNull();
    await expect(actual.upstream('gone')).resolves.toBeNull();
    vi.mocked(listAddonInstances).mockResolvedValue([budget()]);
    vi.mocked(shareForwardRules).mockResolvedValue({ methods: ['GET'] });
    await expect(actual.upstream('home')).resolves.toBeNull();
  });
});

describe('a budget’s keys', () => {
  it('are each server’s token for the levels the stack says it has, from addon.sh secret', async () => {
    vi.mocked(listAddonInstances).mockResolvedValue([budget(SERVED_RW)]);
    await expect(setup().actual.keys('home')).resolves.toEqual({ read: 'token-ro', write: 'token-rw' });
    expect(readInstanceSecret).toHaveBeenCalledWith(stack, 'actual', 'home', 'ro');
    expect(readInstanceSecret).toHaveBeenCalledWith(stack, 'actual', 'home', 'rw');
  });

  it('have no write key while the budget isn’t served read-write', async () => {
    await expect(setup().actual.keys('home')).resolves.toEqual({ read: 'token-ro' });
    expect(readInstanceSecret).not.toHaveBeenCalledWith(stack, 'actual', 'home', 'rw');
  });

  it('are null for a budget that can’t be shared', async () => {
    await expect(setup().actual.keys('gone')).resolves.toBeNull();
  });
});

describe('readying a budget to be shared', () => {
  it('turns the listeners on for the first share (decision 2)', async () => {
    const t = setup();
    t.setHostPortsOff();
    await t.actual.prepare('home', ['read']);
    expect(t.deps.setListeners).toHaveBeenCalledWith(true);
    expect(setInstanceShare).not.toHaveBeenCalled();
  });

  it('leaves the listeners alone when they are on', async () => {
    const t = setup();
    await t.actual.prepare('home', ['read']);
    expect(t.deps.setListeners).not.toHaveBeenCalled();
  });

  it('fails with the stack’s message when the listeners can’t be turned on', async () => {
    const t = setup({ setListeners: vi.fn(async () => ({ ok: false as const, error: 'command_failed', message: 'addon.sh enable actual failed' })) });
    t.setHostPortsOff();
    await expect(t.actual.prepare('home', ['read'])).rejects.toThrow('addon.sh enable actual failed');
  });

  it('serves a budget the provider uses at read read-write before a write share, under the add-on lock (decision 3)', async () => {
    vi.mocked(listAddonInstances).mockResolvedValueOnce([budget()]).mockResolvedValueOnce([budget()]).mockResolvedValue([budget(SERVED_RW)]);
    const t = setup();
    vi.mocked(setInstanceShare).mockImplementation(async () => void t.order.push('share rw'));
    await t.actual.prepare('home', ['read', 'write']);
    expect(setInstanceShare).toHaveBeenCalledWith(stack, 'actual', 'home', 'rw');
    expect(t.order).toEqual(['lock', 'share rw']);
  });

  it('doesn’t touch a budget already served read-write', async () => {
    vi.mocked(listAddonInstances).mockResolvedValue([budget(SERVED_RW)]);
    await setup().actual.prepare('home', ['read', 'write']);
    expect(setInstanceShare).not.toHaveBeenCalled();
  });

  it('refuses write when the budget still isn’t served read-write afterwards', async () => {
    await expect(setup().actual.prepare('home', ['read', 'write'])).rejects.toThrow('changes');
  });

  it('refuses a budget no longer connected', async () => {
    await expect(setup().actual.prepare('gone', ['read'])).rejects.toThrow('isn’t connected');
  });
});

describe('after a change to the grants', () => {
  it('stops serving read-write a budget no write grant needs, leaving those that still have one', async () => {
    vi.mocked(sharedReadWrite).mockResolvedValue(['home', 'work']);
    const t = setup();
    await t.actual.afterChange([
      { service: 'actual.work', level: 'write' },
      { service: 'actual.home', level: 'read' },
    ]);
    expect(setInstanceShare).toHaveBeenCalledTimes(1);
    expect(setInstanceShare).toHaveBeenCalledWith(stack, 'actual', 'home', null);
    expect(t.deps.exclusive).toHaveBeenCalled();
    expect(t.deps.setListeners).not.toHaveBeenCalled();
  });

  it('turns the listeners off when the last Actual share ends, after clearing share (decision 2)', async () => {
    vi.mocked(sharedReadWrite).mockResolvedValue(['home']);
    const t = setup();
    vi.mocked(setInstanceShare).mockImplementation(async () => void t.order.push('share null'));
    await t.actual.afterChange([{ service: 'twenty.main', level: 'write' }]);
    expect(t.order).toEqual(['lock', 'share null', 'host ports false']);
  });

  it('does nothing, not even a listing, with no Actual grant and the listeners off', async () => {
    const t = setup();
    t.setHostPortsOff();
    await t.actual.afterChange([]);
    expect(t.deps.setListeners).not.toHaveBeenCalled();
    expect(sharedReadWrite).not.toHaveBeenCalled();
  });

  it('throws when the listeners can’t be turned off, so the change is logged', async () => {
    const t = setup({ setListeners: vi.fn(async () => ({ ok: false as const, error: 'busy', message: 'An add-on install is already running.' })) });
    await expect(t.actual.afterChange([])).rejects.toThrow('already running');
  });
});

describe('review fixes', () => {
  it('serves no budget, rather than throwing, when the stack can’t list budgets or rules', async () => {
    vi.mocked(listAddonInstances).mockRejectedValue(new Error('addon.sh instances actual exited with code 1'));
    const t = setup();
    await expect(t.actual.upstream('home')).resolves.toBeNull();
    await expect(t.actual.keys('home')).resolves.toBeNull();
    vi.mocked(listAddonInstances).mockResolvedValue([budget()]);
    vi.mocked(shareForwardRules).mockRejectedValue(new Error('addon.sh list exited with code 1'));
    await expect(t.actual.upstream('home')).resolves.toBeNull();
    vi.mocked(readInstanceSecret).mockRejectedValue(new Error('addon.sh secret actual exited with code 1'));
    await expect(t.actual.keys('home')).resolves.toBeNull();
  });

  it('refuses before turning anything on while Actual is off or the budget is gone', async () => {
    const off = setup({ addonOn: async () => false });
    off.setHostPortsOff();
    await expect(off.actual.prepare('home', ['read'])).rejects.toThrow('Turn Actual on');
    const gone = setup();
    gone.setHostPortsOff();
    await expect(gone.actual.prepare('gone', ['read'])).rejects.toThrow('isn’t connected');
    expect(off.deps.setListeners).not.toHaveBeenCalled();
    expect(gone.deps.setListeners).not.toHaveBeenCalled();
  });

  it('refuses when the gateway still can’t reach the budget once it is readied, so no offer goes out without its rules', async () => {
    vi.mocked(shareForwardRules).mockResolvedValue(null);
    await expect(setup().actual.prepare('home', ['read'])).rejects.toThrow('can’t be reached');
  });
});

describe('any add-on with share.listen (ADR 0076)', () => {
  it('lists, words and follows grants by its own add-on id', async () => {
    vi.mocked(listAddonInstances).mockResolvedValue([budget({ slug: 'shop' })]);
    vi.mocked(sharedReadWrite).mockResolvedValue(['shop']);
    const t = setup({ addon: 'ledger', title: 'Ledger', noun: 'book', addonOn: async () => false });
    await expect(t.actual.shareable()).resolves.toEqual([{ service: 'ledger.shop', name: 'Ledger (shop)' }]);
    expect(listAddonInstances).toHaveBeenCalledWith(stack, 'ledger');
    await expect(t.actual.prepare('shop', ['read'])).rejects.toThrow('Turn Ledger on before you share a book.');
    // An Actual write grant doesn't keep another add-on's instance served read-write.
    await t.actual.afterChange([{ service: 'actual.shop', level: 'write' }]);
    expect(setInstanceShare).toHaveBeenCalledWith(stack, 'ledger', 'shop', null);
    expect(t.deps.setListeners).toHaveBeenCalledWith(false);
  });
});

describe('after the provider changes their own access (review focus 5)', () => {
  it('serves a budget shared at write read-write again once its own access is lowered to read', async () => {
    // The access change cleared `share`: the budget is served read-only until readied again.
    vi.mocked(listAddonInstances).mockResolvedValueOnce([budget()]).mockResolvedValueOnce([budget()]).mockResolvedValue([budget(SERVED_RW)]);
    const t = setup();
    await t.actual.accessChanged('home', [
      { service: 'actual.home', level: 'write' },
      { service: 'actual.home', level: 'read' },
    ]);
    expect(setInstanceShare).toHaveBeenCalledWith(stack, 'actual', 'home', 'rw');
  });

  it('runs nothing without a write grant on that budget', async () => {
    const t = setup();
    await t.actual.accessChanged('home', [
      { service: 'actual.home', level: 'read' },
      { service: 'actual.work', level: 'write' },
      { service: 'ledger.home', level: 'write' },
    ]);
    expect(listAddonInstances).not.toHaveBeenCalled();
    expect(setInstanceShare).not.toHaveBeenCalled();
    expect(t.deps.setListeners).not.toHaveBeenCalled();
  });
});
