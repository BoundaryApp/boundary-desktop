import { describe, expect, it, vi } from 'vitest';
import type { ShareLevel } from '../../shared';
import type { KeyCheck } from '../serviceKeyCheck';
import {
  createUsedServices,
  sharedWorkspaceSlug,
  type HandedOutKeys,
  type RegisteredInstance,
  type ServiceRegistry,
  type ServiceTrust,
  type UsedService,
} from '../usedServices';

interface Registered {
  endpoint: string | null;
  access: string;
  trust: ServiceTrust;
  /** What the stack keeps: `rw` only for write access. */
  keys: { ro?: string; rw?: string };
}

/** A stand-in for the stack's Twenty instances that behaves as `addon_store.apply_endpoint_instance` does. */
function harness(
  options: {
    busy?: number[];
    saved?: UsedService[];
    instances?: Record<string, Registered>;
    trusted?: string[];
    exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
    handouts?: HandedOutKeys[];
    /** What Twenty says of each key token; `ok` when left out. */
    checks?: Record<string, KeyCheck>;
    /** What the provider's gateway answers a connection check; rejects when it is an Error. */
    probe?: number | Error | 'stall';
    /** Null while no stack folder resolves. */
    noRegistry?: boolean;
    /** Instances of add-ons other than Twenty, each behind its own registry. */
    other?: Record<string, Record<string, Registered>>;
  } = {}
) {
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  const probe = vi.fn(async (_entry: UsedService, _level: ShareLevel, signal: AbortSignal): Promise<number> => {
    if (options.probe === 'stall') {
      return new Promise<number>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
    if (options.probe instanceof Error) throw options.probe;
    return options.probe ?? 200;
  });
  let saved: UsedService[] = options.saved ?? [];
  let handouts: HandedOutKeys[] = options.handouts ?? [];
  const checks: Record<string, KeyCheck> = { ...options.checks };
  const checkKey = vi.fn(async (_url: string, token: string): Promise<KeyCheck> => checks[token] ?? 'ok');
  const instances: Record<string, Registered> = { ...options.instances };
  const busy = new Set(options.busy ?? []);
  const trusted = new Set(options.trusted ?? []);
  let nextPort = 41000;
  const open = new Map<number, { close: ReturnType<typeof vi.fn> }>();
  let tokens = 0;
  const reloads = { count: 0 };

  const makeRegistry = (instances: Record<string, Registered>) => ({
    list: vi.fn(async (): Promise<RegisteredInstance[]> =>
      Object.entries(instances).map(([slug, i]) => ({ slug, endpoint: i.endpoint !== null, access: i.access, trust: i.trust }))
    ),
    register: vi.fn<ServiceRegistry['register']>(async (slug, endpoint, values, replace) => {
      if (slug in instances && !replace) throw new Error('exists');
      instances[slug] = {
        endpoint,
        access: values.access,
        trust: values.trust,
        keys: { ro: values.ro, ...(values.access === 'write' ? { rw: values.rw } : {}) },
      };
      reloads.count++;
    }),
    unregister: vi.fn<ServiceRegistry['unregister']>(async (slug) => {
      delete instances[slug];
      reloads.count++;
    }),
    setTrust: vi.fn<ServiceRegistry['setTrust']>(async (slug, trust) => {
      instances[slug] = { ...instances[slug]!, trust };
    }),
    reload: vi.fn(async () => {
      reloads.count++;
    }),
  }) satisfies ServiceRegistry;
  const registry = makeRegistry(instances);
  const others = Object.fromEntries(Object.entries(options.other ?? {}).map(([kind, held]) => [kind, makeRegistry(held)]));

  const listen = vi.fn(async (_entry: UsedService, port: number) => {
    if (port !== 0 && busy.has(port)) throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
    const bound = port || nextPort++;
    const listener = { port: bound, close: vi.fn(async () => void open.delete(bound)) };
    open.set(bound, listener);
    return listener;
  });

  const used = createUsedServices({
    load: async () => saved.map((entry) => ({ ...entry })),
    save: async (list) => {
      saved = list;
    },
    registry: (kind) => (options.noRegistry ? null : (others[kind] ?? registry)),
    kinds: async () => ['twenty', ...Object.keys(others)],
    trusted: (provider) => trusted.has(provider),
    listen,
    exclusive: options.exclusive ?? ((work) => work()),
    loadHandouts: async () => handouts.map((handout) => ({ ...handout })),
    saveHandouts: async (list) => {
      handouts = list;
    },
    checkKey,
    probe,
    log: (message, data) => void logs.push([message, data]),
    token: () => `token-${++tokens}`,
  });
  return { used, logs, probe, registry, others, instances, open, listen, reloads, trusted, checks, checkKey, saved: () => saved, handouts: () => handouts };
}

const input = {
  circle: 'c'.repeat(64),
  provider: 'p'.repeat(64),
  service: 'twenty.main',
  providerName: 'Ada Lovelace',
  circleName: 'Family',
  access: 'read' as const,
};

describe('sharedWorkspaceSlug', () => {
  it('joins the provider’s and Circle’s names', async () => {
    expect(await sharedWorkspaceSlug('Ada Lovelace', 'The Family!', () => true)).toBe('ada-lovelace-the-family');
  });

  it('starts with a letter, drops accents and stays short enough for the stack', async () => {
    expect(await sharedWorkspaceSlug('9 Élan', 'x'.repeat(40), () => true)).toMatch(/^s-9-elan-x+$/);
    expect((await sharedWorkspaceSlug('Ada', 'x'.repeat(40), () => true)).length).toBeLessThanOrEqual(26);
    expect(await sharedWorkspaceSlug('😀', '', () => true)).toBe('shared');
    expect(await sharedWorkspaceSlug('Crème Brûlée', 'Ñandú', () => true)).toBe('creme-brulee-nandu');
    expect(await sharedWorkspaceSlug('ﬁnance', '--Ärger--', () => true)).toBe('finance-arger');
  });

  it('adds a number when the name is taken', async () => {
    expect(await sharedWorkspaceSlug('Ada', 'Family', (slug) => slug !== 'ada-family')).toBe('ada-family-2');
    expect(await sharedWorkspaceSlug('Ada', 'Family', async (slug) => slug !== 'ada-family')).toBe('ada-family-2');
  });
});

describe('createUsedServices', () => {
  it('opens a listener and registers it by endpoint with both tokens, untrusted', async () => {
    const h = harness();
    expect(await h.used.use(input)).toEqual({ slug: 'ada-lovelace-family' });
    expect(h.registry.register).toHaveBeenCalledWith(
      'ada-lovelace-family',
      'http://host.docker.internal:41000',
      { access: 'read', trust: 'untrusted', ro: 'token-1', rw: 'token-2' },
      false
    );
    expect(h.instances['ada-lovelace-family']).toEqual({
      endpoint: 'http://host.docker.internal:41000',
      access: 'read',
      trust: 'untrusted',
      keys: { ro: 'token-1' },
    });
    expect(h.saved()).toEqual([
      {
        circle: input.circle,
        provider: input.provider,
        service: input.service,
        slug: 'ada-lovelace-family',
        port: 41000,
        tokens: { read: 'token-1', write: 'token-2' },
        access: 'read',
      },
    ]);
    expect(h.open.has(41000)).toBe(true);
  });

  it('keeps the offer’s forward rules on the entry and starts its listener with them', async () => {
    const h = harness();
    const forward = {
      methods: ['POST', 'GET', 'DELETE'] as Array<'POST' | 'GET' | 'DELETE'>,
      path: '',
      query: [] as string[],
      headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] },
    };
    await h.used.use({ ...input, service: 'actual.budget', forward });
    expect(h.saved()[0]!.forward).toEqual(forward);
    expect(h.listen.mock.calls[0]![0].forward).toEqual(forward);
  });

  it('keeps no rules for an offer without them', async () => {
    const h = harness();
    await h.used.use(input);
    expect(h.saved()[0]).not.toHaveProperty('forward');
  });

  it('registers trusted when the provider is marked Trusted', async () => {
    const h = harness({ trusted: [input.provider] });
    await h.used.use({ ...input, access: 'write' });
    expect(h.instances['ada-lovelace-family']).toMatchObject({ trust: 'trusted', access: 'write', keys: { ro: 'token-1', rw: 'token-2' } });
  });

  it('picks a slug no instance in the stack has, endpoint or not', async () => {
    const other: Registered = { endpoint: null, access: 'read', trust: 'trusted', keys: {} };
    const h = harness({ instances: { 'ada-lovelace-family': other } });
    expect(await h.used.use(input)).toEqual({ slug: 'ada-lovelace-family-2' });
  });

  it('does nothing more for a service already in use', async () => {
    const h = harness();
    await h.used.use(input);
    expect(await h.used.use({ ...input, access: 'write' })).toEqual({ slug: 'ada-lovelace-family' });
    expect(h.listen).toHaveBeenCalledTimes(1);
    expect(h.registry.register).toHaveBeenCalledTimes(1);
  });

  it('closes the listener and keeps nothing when the stack refuses the registration', async () => {
    const h = harness();
    h.registry.register.mockRejectedValueOnce(new Error('addon.sh connect twenty --instance ada-lovelace-family: bad_input'));
    await expect(h.used.use(input)).rejects.toThrow('bad_input');
    expect(h.open.size).toBe(0);
    expect(h.saved()).toEqual([]);
  });

  it('unregisters what it registered and closes the listener when saving fails', async () => {
    const h = harness();
    const failing = createUsedServices({
      load: async () => [],
      save: async () => {
        throw new Error('The keychain isn’t available.');
      },
      registry: () => h.registry,
      trusted: () => false,
      listen: h.listen,
      exclusive: (work) => work(),
      loadHandouts: async () => [],
      saveHandouts: async () => undefined,
      checkKey: async () => 'ok',
      probe: async (): Promise<number> => 200,
      log: () => undefined,
    });
    await expect(failing.use(input)).rejects.toThrow('keychain');
    expect(h.instances).toEqual({});
    expect(h.open.size).toBe(0);
  });

  it('stops using: unregisters, drops the entry and closes the listener', async () => {
    const h = harness();
    await h.used.use(input);
    await h.used.stopUsing(input.circle, input.provider, input.service);
    expect(h.registry.unregister).toHaveBeenCalledWith('ada-lovelace-family');
    expect(h.saved()).toEqual([]);
    expect(h.instances).toEqual({});
    expect(h.open.size).toBe(0);
  });

  it('keeps the entry and its listener when the stack can’t unregister it', async () => {
    const h = harness();
    await h.used.use(input);
    h.registry.unregister.mockRejectedValueOnce(new Error('busy'));
    await expect(h.used.stopUsing(input.circle, input.provider, input.service)).rejects.toThrow('busy');
    expect(h.saved()).toHaveLength(1);
    expect(h.open.size).toBe(1);
  });

  it('changes access by registering again with replace, so the write token is kept only for write', async () => {
    const h = harness();
    await h.used.use(input);
    await h.used.setAccess(input.circle, input.provider, input.service, 'write');
    expect(h.registry.register).toHaveBeenLastCalledWith(
      'ada-lovelace-family',
      'http://host.docker.internal:41000',
      { access: 'write', trust: 'untrusted', ro: 'token-1', rw: 'token-2' },
      true
    );
    expect(h.instances['ada-lovelace-family']!.keys).toEqual({ ro: 'token-1', rw: 'token-2' });
    expect(h.saved()[0]!.access).toBe('write');
    await h.used.setAccess(input.circle, input.provider, input.service, 'read');
    expect(h.instances['ada-lovelace-family']!.keys).toEqual({ ro: 'token-1' });
    await expect(h.used.setAccess(input.circle, input.provider, 'twenty.other', 'read')).rejects.toThrow('isn’t using');
  });

  it('applies a provider’s Trusted change to each service used from them, then reloads once', async () => {
    const h = harness();
    await h.used.use(input);
    await h.used.use({ ...input, circle: 'd'.repeat(64), circleName: 'Work' });
    const reloads = h.reloads.count;
    h.trusted.add(input.provider);
    await h.used.applyProviderTrust(input.provider);
    expect(h.registry.setTrust.mock.calls).toEqual([
      ['ada-lovelace-family', 'trusted'],
      ['ada-lovelace-work', 'trusted'],
    ]);
    expect(h.reloads.count).toBe(reloads + 1);
    h.trusted.delete(input.provider);
    await h.used.applyProviderTrust(input.provider);
    expect(h.instances['ada-lovelace-family']!.trust).toBe('untrusted');
    await h.used.applyProviderTrust('q'.repeat(64));
    expect(h.registry.reload).toHaveBeenCalledTimes(2);
  });

  const entry: UsedService = {
    circle: input.circle,
    provider: input.provider,
    service: input.service,
    slug: 'ada-family',
    port: 41500,
    tokens: { read: 'r', write: 'w' },
    access: 'read',
  };
  const registered: Registered = { endpoint: 'http://host.docker.internal:41500', access: 'read', trust: 'untrusted', keys: { ro: 'r' } };

  it('reopens each listener on its kept port at launch and changes nothing in the stack', async () => {
    const h = harness({ saved: [entry], instances: { 'ada-family': registered } });
    await h.used.startAll();
    expect(h.open.has(41500)).toBe(true);
    expect(h.registry.register).not.toHaveBeenCalled();
    expect(h.registry.setTrust).not.toHaveBeenCalled();
    expect(h.reloads.count).toBe(0);
    expect(h.saved()).toEqual([entry]);
  });

  it('moves a listener whose kept port is taken and registers the new port with replace', async () => {
    const h = harness({ busy: [41500], saved: [entry], instances: { 'ada-family': registered } });
    await h.used.startAll();
    expect(h.saved()[0]!.port).toBe(41000);
    expect(h.registry.register).toHaveBeenCalledWith(
      'ada-family',
      'http://host.docker.internal:41000',
      { access: 'read', trust: 'untrusted', ro: 'r', rw: 'w' },
      true
    );
    expect(h.instances['ada-family']!.endpoint).toBe('http://host.docker.internal:41000');
  });

  it('keeps the old port when the moved listener can’t be registered, so the next launch tries again', async () => {
    const h = harness({ busy: [41500], saved: [entry], instances: { 'ada-family': registered } });
    h.registry.register.mockRejectedValueOnce(new Error('busy'));
    await h.used.startAll();
    expect(h.saved()[0]!.port).toBe(41500);
    expect(h.open.has(41000)).toBe(true);
  });

  it('opens the listeners but leaves the stack alone when other add-on work holds the lock', async () => {
    const h = harness({
      busy: [41500],
      saved: [entry],
      instances: { 'ada-family': registered },
      exclusive: async () => {
        throw new Error('An add-on install is already running.');
      },
    });
    await h.used.startAll();
    expect(h.open.has(41000)).toBe(true);
    expect(h.registry.register).not.toHaveBeenCalled();
    expect(h.saved()[0]!.port).toBe(41500);
  });

  it('registers an entry an earlier build wrote into the store by endpoint, once, with its stored access', async () => {
    const { access: _dropped, ...older } = entry;
    const written: Registered = { endpoint: null, access: 'write', trust: 'trusted', keys: { ro: 'r', rw: 'w' } };
    const h = harness({ saved: [older], instances: { 'ada-family': written } });
    await h.used.startAll();
    expect(h.registry.register).toHaveBeenCalledWith(
      'ada-family',
      'http://host.docker.internal:41500',
      { access: 'write', trust: 'untrusted', ro: 'r', rw: 'w' },
      true
    );
    expect(h.instances['ada-family']).toMatchObject({ endpoint: 'http://host.docker.internal:41500', trust: 'untrusted' });
    expect(h.saved()).toEqual([{ ...older, access: 'write' }]);

    await h.used.closeAll();
    await h.used.startAll();
    expect(h.registry.register).toHaveBeenCalledTimes(1);
  });

  it('sets the trust of an entry whose stored trust no longer matches the provider’s setting, then reloads', async () => {
    const h = harness({ saved: [entry], instances: { 'ada-family': registered }, trusted: [input.provider] });
    await h.used.startAll();
    expect(h.registry.setTrust).toHaveBeenCalledWith('ada-family', 'trusted');
    expect(h.registry.reload).toHaveBeenCalledTimes(1);
  });

  it('drops a used service whose instance was removed from the stack', async () => {
    const h = harness({ saved: [entry] });
    await h.used.startAll();
    expect(h.saved()).toEqual([]);
    expect(h.listen).not.toHaveBeenCalled();
  });

  it('keeps every entry and opens its listener when the stack’s instances can’t be read', async () => {
    const h = harness({ saved: [entry] });
    h.registry.list.mockRejectedValueOnce(new Error('addon.sh instances twenty exited with code 1'));
    await h.used.startAll();
    expect(h.saved()).toEqual([entry]);
    expect(h.open.has(41500)).toBe(true);
  });

  it('lists what is used without tokens, and closes every listener at quit', async () => {
    const h = harness();
    await h.used.use(input);
    expect(await h.used.list()).toEqual([
      { circle: input.circle, provider: input.provider, service: input.service, slug: 'ada-lovelace-family', direct: false },
    ]);
    await h.used.closeAll();
    expect(h.open.size).toBe(0);
  });
});

describe('Works while I’m offline (ADR 0072 §7)', () => {
  const hosted = { ...input, service: 'twenty.acme', access: 'write' as const };
  const URL = 'https://crm.example.com/mcp';
  const keys = {
    service: hosted.service,
    level: 'write' as const,
    url: URL,
    read: { id: 'k1', token: 'own-ro' },
    write: { id: 'k2', token: 'own-rw' },
  };
  const handout: HandedOutKeys = { ...keys, circle: hosted.circle, provider: hosted.provider };
  const SLUG = 'ada-lovelace-family';

  it('registers a used service at the workspace with the handed-out keys and closes its listener', async () => {
    const h = harness();
    await h.used.use(hosted);
    expect(await h.used.receiveKeys(hosted.circle, hosted.provider, keys)).toEqual({ service: hosted.service, read: 'k1' });

    expect(h.checkKey).toHaveBeenCalledWith(URL, 'own-ro');
    expect(h.registry.register).toHaveBeenLastCalledWith(SLUG, URL, { access: 'write', trust: 'untrusted', ro: 'own-ro', rw: 'own-rw' }, true);
    expect(h.instances[SLUG]).toMatchObject({ endpoint: URL, keys: { ro: 'own-ro', rw: 'own-rw' } });
    expect(h.open.size).toBe(0);
    expect(h.saved()[0]).toMatchObject({ port: 41000, direct: true });
    expect(h.handouts()).toEqual([handout]);
    expect(await h.used.list()).toEqual([expect.objectContaining({ slug: SLUG, direct: true })]);
  });

  it('registers read access with the read key alone when the keys allow only that', async () => {
    const h = harness();
    await h.used.use(hosted);
    const { write: _write, ...read } = keys;
    await h.used.receiveKeys(hosted.circle, hosted.provider, { ...read, level: 'read' });
    expect(h.registry.register).toHaveBeenLastCalledWith(SLUG, URL, { access: 'read', trust: 'untrusted', ro: 'own-ro' }, true);
    expect(h.saved()[0]).toMatchObject({ access: 'write', direct: true });
  });

  it('keeps keys for a service not in use, then registers directly when it is turned on', async () => {
    const h = harness();
    expect(await h.used.receiveKeys(hosted.circle, hosted.provider, keys)).toEqual({ service: hosted.service, read: 'k1' });
    expect(h.registry.register).not.toHaveBeenCalled();

    await h.used.use(hosted);
    expect(h.registry.register).toHaveBeenCalledWith(SLUG, URL, expect.objectContaining({ ro: 'own-ro' }), false);
    expect(h.open.size).toBe(0);
    expect(h.saved()[0]).toMatchObject({ port: 41000, direct: true });
  });

  it('answers keys Twenty refuses but keeps none and stays on the listener', async () => {
    const h = harness({ checks: { 'own-ro': 'refused' } });
    await h.used.use(hosted);
    expect(await h.used.receiveKeys(hosted.circle, hosted.provider, keys)).toEqual({ service: hosted.service, read: 'k1' });
    expect(h.handouts()).toEqual([]);
    expect(h.registry.register).toHaveBeenCalledTimes(1);
    expect(h.open.size).toBe(1);
  });

  it('goes back to its listener on the kept port when the keys are withdrawn, and forgets them', async () => {
    const h = harness();
    await h.used.use(hosted);
    await h.used.receiveKeys(hosted.circle, hosted.provider, keys);

    expect(await h.used.receiveWithdrawn(hosted.circle, hosted.provider, hosted.service)).toEqual({ service: hosted.service, withdrawn: true });
    expect(h.registry.register).toHaveBeenLastCalledWith(
      SLUG,
      'http://host.docker.internal:41000',
      { access: 'write', trust: 'untrusted', ro: 'token-1', rw: 'token-2' },
      true
    );
    expect(h.open.has(41000)).toBe(true);
    expect(h.saved()[0]!.direct).toBeUndefined();
    expect(h.handouts()).toEqual([]);
  });

  it('answers a withdrawal for a service it doesn’t use', async () => {
    const h = harness({ handouts: [handout] });
    expect(await h.used.receiveWithdrawn(hosted.circle, hosted.provider, hosted.service)).toEqual({ service: hosted.service, withdrawn: true });
    expect(h.handouts()).toEqual([]);
    expect(h.registry.register).not.toHaveBeenCalled();
  });

  it('doesn’t answer a withdrawal the stack can’t take, so the provider sends it again', async () => {
    const h = harness();
    await h.used.use(hosted);
    await h.used.receiveKeys(hosted.circle, hosted.provider, keys);
    h.registry.register.mockRejectedValueOnce(new Error('busy'));
    await expect(h.used.receiveWithdrawn(hosted.circle, hosted.provider, hosted.service)).rejects.toThrow('busy');
    expect(h.handouts()).toEqual([handout]);
    expect(h.saved()[0]).toMatchObject({ direct: true });
    expect(h.open.size).toBe(0);
  });

  it('opens no listener at launch while Twenty takes the keys, even with the provider’s Mac off', async () => {
    for (const check of ['ok', 'unreachable'] as const) {
      const direct: UsedService = { ...hosted, slug: SLUG, port: 41000, tokens: { read: 'token-1', write: 'token-2' }, direct: true };
      const h = harness({
        saved: [direct],
        handouts: [handout],
        checks: { 'own-ro': check },
        instances: { [SLUG]: { endpoint: URL, access: 'write', trust: 'untrusted', keys: {} } },
      });
      await h.used.startAll();
      expect(h.open.size).toBe(0);
      expect(h.registry.register).not.toHaveBeenCalled();
      expect(h.handouts()).toEqual([handout]);
    }
  });

  it('goes back to its listener at launch when Twenty refuses the keys, and drops them', async () => {
    const direct: UsedService = { ...hosted, slug: SLUG, port: 41000, tokens: { read: 'token-1', write: 'token-2' }, direct: true };
    const h = harness({
      saved: [direct],
      handouts: [handout],
      checks: { 'own-ro': 'refused' },
      instances: { [SLUG]: { endpoint: URL, access: 'write', trust: 'untrusted', keys: {} } },
    });
    await h.used.startAll();
    expect(h.registry.register).toHaveBeenCalledWith(SLUG, 'http://host.docker.internal:41000', expect.objectContaining({ ro: 'token-1' }), true);
    expect(h.open.has(41000)).toBe(true);
    expect(h.saved()[0]!.direct).toBeUndefined();
    expect(h.handouts()).toEqual([]);
  });

  it('registers directly at launch when it holds keys it couldn’t register with before', async () => {
    const listening: UsedService = { ...hosted, slug: SLUG, port: 41000, tokens: { read: 'token-1', write: 'token-2' } };
    const h = harness({
      saved: [listening],
      handouts: [handout],
      instances: { [SLUG]: { endpoint: 'http://host.docker.internal:41000', access: 'write', trust: 'untrusted', keys: {} } },
    });
    await h.used.startAll();
    expect(h.registry.register).toHaveBeenCalledWith(SLUG, URL, expect.objectContaining({ ro: 'own-ro' }), true);
    expect(h.open.size).toBe(0);
    expect(h.saved()[0]).toMatchObject({ direct: true });
  });

  it('changes access on a direct registration with the handed-out keys', async () => {
    const h = harness();
    await h.used.use(hosted);
    await h.used.receiveKeys(hosted.circle, hosted.provider, keys);
    await h.used.setAccess(hosted.circle, hosted.provider, hosted.service, 'read');
    expect(h.registry.register).toHaveBeenLastCalledWith(SLUG, URL, { access: 'read', trust: 'untrusted', ro: 'own-ro', rw: 'own-rw' }, true);
    expect(h.saved()[0]).toMatchObject({ access: 'read', direct: true });
  });
});

describe('connection check on a used service', () => {
  const hosted = { ...input, service: 'twenty.acme', access: 'write' as const };
  const URL = 'https://crm.example.com/mcp';
  const keys = {
    service: hosted.service,
    level: 'write' as const,
    url: URL,
    read: { id: 'k1', token: 'own-ro' },
    write: { id: 'k2', token: 'own-rw' },
  };
  const SECRETS = ['token-1', 'token-2', 'own-ro', 'own-rw'];
  const leaks = (h: ReturnType<typeof harness>, ...results: unknown[]): string[] => {
    const text = JSON.stringify([results, h.logs]);
    return SECRETS.filter((secret) => text.includes(secret));
  };

  it('is null for a service this Mac doesn’t use', async () => {
    const h = harness();
    expect(await h.used.check(input.circle, input.provider, input.service, 'read')).toBeNull();
    expect(h.probe).not.toHaveBeenCalled();
  });

  it('sends the check through the listener route at the level asked and reads the gateway’s answer', async () => {
    const h = harness({ probe: 200 });
    await h.used.use(input);
    const result = await h.used.check(input.circle, input.provider, input.service, 'write');
    expect(result).toEqual({ route: 'listener', outcome: 'ok', status: 200 });
    expect(h.probe).toHaveBeenCalledWith(expect.objectContaining({ slug: 'ada-lovelace-family' }), 'write', expect.any(AbortSignal));
    expect(leaks(h, result)).toEqual([]);
  });

  it.each([
    [401, 'refused'],
    [403, 'refused'],
    [503, 'refused'],
    [500, 'unreachable'],
  ] as const)('reads gateway status %i as %s', async (status, outcome) => {
    const h = harness({ probe: status });
    await h.used.use(input);
    expect(await h.used.check(input.circle, input.provider, input.service, 'read')).toEqual({ route: 'listener', outcome, status });
  });

  it('gives up on a check that gets no answer, without holding up the other used-service work', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ probe: 'stall' });
      await h.used.use(input);
      const pending = h.used.check(input.circle, input.provider, input.service, 'read');
      // The queue is free while the check waits.
      expect(await h.used.list()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pending).toEqual({ route: 'listener', outcome: 'unreachable', status: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the provider offline when the gateway can’t be reached', async () => {
    const h = harness({ probe: new Error('Circles aren’t running.') });
    await h.used.use(input);
    expect(await h.used.check(input.circle, input.provider, input.service, 'read')).toEqual({ route: 'listener', outcome: 'offline', status: null });
  });

  it('checks a direct registration against the workspace with the handed-out key for the level', async () => {
    const h = harness();
    await h.used.use(hosted);
    await h.used.receiveKeys(hosted.circle, hosted.provider, keys);
    h.checkKey.mockClear();
    const read = await h.used.check(hosted.circle, hosted.provider, hosted.service, 'read');
    expect(read).toEqual({ route: 'direct', outcome: 'ok', status: null });
    expect(h.checkKey).toHaveBeenLastCalledWith(URL, 'own-ro');
    const write = await h.used.check(hosted.circle, hosted.provider, hosted.service, 'write');
    expect(h.checkKey).toHaveBeenLastCalledWith(URL, 'own-rw');
    expect(h.probe).not.toHaveBeenCalled();
    h.checks['own-ro'] = 'refused';
    const refused = await h.used.check(hosted.circle, hosted.provider, hosted.service, 'read');
    expect(refused).toEqual({ route: 'direct', outcome: 'refused', status: null });
    expect(leaks(h, read, write, refused)).toEqual([]);
  });

  it('refuses a write check on a direct registration whose keys only read', async () => {
    const h = harness();
    await h.used.use(hosted);
    const { write: _write, ...readOnly } = keys;
    await h.used.receiveKeys(hosted.circle, hosted.provider, { ...readOnly, level: 'read' });
    expect(await h.used.check(hosted.circle, hosted.provider, hosted.service, 'write')).toEqual({ route: 'direct', outcome: 'refused', status: null });
  });

  it('is unreachable on a direct registration whose handed-out keys are gone', async () => {
    const h = harness({
      saved: [{ circle: hosted.circle, provider: hosted.provider, service: hosted.service, slug: 's', port: 41000, tokens: { read: 'a', write: 'b' }, access: 'read', direct: true }],
    });
    expect(await h.used.check(hosted.circle, hosted.provider, hosted.service, 'read')).toEqual({ route: 'direct', outcome: 'unreachable', status: null });
  });

  it('reads the stack’s instances, and none without a stack folder', async () => {
    const h = harness({ instances: { a: { endpoint: 'http://x', access: 'read', trust: 'untrusted', keys: {} } } });
    expect(await h.used.instances()).toEqual([{ slug: 'a', endpoint: true, access: 'read', trust: 'untrusted' }]);
    expect(await harness({ noRegistry: true }).used.instances()).toEqual([]);
  });
});

describe('forgetCircles', () => {
  const other = { ...input, circle: 'd'.repeat(64), service: 'twenty.other', circleName: 'Work' };

  async function twoUsed(options: Parameters<typeof harness>[0] = {}) {
    const h = harness(options);
    const a = await h.used.use(input);
    const b = await h.used.use(other);
    h.logs.length = 0;
    return { ...h, a: a.slug, b: b.slug };
  }

  it('stops using a service from a Circle that is gone and keeps one from a Circle still here', async () => {
    const h = await twoUsed({
      // Keys Twenty refuses, so both use their listeners, but kept until the Circle goes.
      handouts: [input, other].map(
        (at) => ({ circle: at.circle, provider: at.provider, service: at.service, url: 'https://x', read: { id: 'r', token: 'refused' } }) as HandedOutKeys
      ),
      checks: { refused: 'refused' },
    });
    const listenersBefore = h.open.size;
    await h.used.forgetCircles(new Set([other.circle]));
    expect(h.saved().map((entry) => entry.slug)).toEqual([h.b]);
    expect(Object.keys(h.instances)).toEqual([h.b]);
    expect(h.open.size).toBe(listenersBefore - 1);
    expect(h.handouts().map((handout) => handout.service)).toEqual([other.service]);
    expect(h.logs).toContainEqual(['shared service circle gone', { slug: h.a, circle: input.circle.slice(0, 8) }]);
  });

  it('keeps an entry the stack couldn’t unregister, for the next pass', async () => {
    const h = await twoUsed();
    h.registry.unregister.mockRejectedValueOnce(new Error('stack down'));
    await h.used.forgetCircles(new Set([other.circle]));
    expect(h.saved().map((entry) => entry.slug)).toEqual([h.a, h.b]);
    expect(h.instances[h.a]).toBeDefined();
    expect(h.logs).toContainEqual([
      'shared service not unregistered',
      { slug: h.a, circle: input.circle.slice(0, 8), why: 'circle gone', error: 'Error' },
    ]);

    await h.used.forgetCircles(new Set([other.circle]));
    expect(h.saved().map((entry) => entry.slug)).toEqual([h.b]);
  });

  it('changes nothing while every Circle is present', async () => {
    const h = await twoUsed();
    await h.used.forgetCircles(new Set([input.circle, other.circle]));
    expect(h.registry.unregister).not.toHaveBeenCalled();
    expect(h.saved()).toHaveLength(2);
  });

  it('startAll without a set of Circles forgets nothing, and with one stops using the gone Circle’s services first', async () => {
    const h = await twoUsed();
    await h.used.closeAll();
    await h.used.startAll();
    expect(h.registry.unregister).not.toHaveBeenCalled();
    expect(h.saved()).toHaveLength(2);

    await h.used.closeAll();
    await h.used.startAll(new Set([other.circle]));
    expect(h.saved().map((entry) => entry.slug)).toEqual([h.b]);
    expect(h.logs.some(([message]) => message === 'shared service circle gone')).toBe(true);
  });

  it('startAll opens no listener for a gone Circle’s service it couldn’t unregister', async () => {
    const h = await twoUsed();
    await h.used.closeAll();
    h.listen.mockClear();
    h.registry.unregister.mockRejectedValue(new Error('stack down'));
    await h.used.startAll(new Set([other.circle]));
    expect(h.listen.mock.calls.map(([entry]) => entry.slug)).toEqual([h.b]);
    expect(h.saved().map((entry) => entry.slug)).toEqual([h.a, h.b]);
  });

  it('logs and leaves the list when the add-on lock is held at launch', async () => {
    let busy = false;
    const h = await twoUsed({
      exclusive: (work) => {
        if (busy) throw new Error('busy');
        return work();
      },
    });
    await h.used.closeAll();
    busy = true;
    await h.used.startAll(new Set([other.circle]));
    expect(h.registry.unregister).not.toHaveBeenCalled();
    expect(h.logs).toContainEqual(['shared service circle check deferred', { error: 'Error' }]);
  });
});

describe('startAll orphan sweep', () => {
  const endpointAt = (port: number): Registered => ({
    endpoint: `http://host.docker.internal:${port}`,
    access: 'read',
    trust: 'untrusted',
    keys: { ro: 'k' },
  });

  it('removes an endpoint instance with no used service and keeps known and workspace instances', async () => {
    const h = harness({
      instances: {
        'ext-test-1': endpointAt(45000),
        main: { endpoint: null, access: 'write', trust: 'trusted', keys: {} },
      },
    });
    const { slug } = await h.used.use(input);
    await h.used.closeAll();
    await h.used.startAll();
    expect(Object.keys(h.instances).sort()).toEqual([slug, 'main'].sort());
    expect(h.logs).toContainEqual(['shared service orphan removed', { slug: 'ext-test-1' }]);
  });

  it('removes nothing when the stack’s list can’t be read', async () => {
    const h = harness({ instances: { 'ext-test-1': endpointAt(45000) } });
    h.registry.list.mockRejectedValueOnce(new Error('stack down'));
    await h.used.startAll();
    expect(h.registry.unregister).not.toHaveBeenCalled();
  });

  it('removes nothing when the store can’t be read', async () => {
    const h = harness({ instances: { 'ext-test-1': endpointAt(45000) } });
    const failing = createUsedServicesWithFailingLoad(h.registry);
    await expect(failing.startAll()).rejects.toThrow('store unread');
    expect(h.registry.unregister).not.toHaveBeenCalled();
  });
});

function createUsedServicesWithFailingLoad(registry: ServiceRegistry) {
  return createUsedServices({
    load: async () => {
      throw new Error('store unread');
    },
    save: async () => undefined,
    registry: () => registry,
    trusted: () => false,
    listen: async () => ({ port: 1, close: async () => undefined }),
    exclusive: (work) => work(),
    loadHandouts: async () => [],
    saveHandouts: async () => undefined,
    checkKey: async () => 'ok',
    probe: async () => 200,
    log: () => undefined,
  });
}

describe('services of any add-on (ADR 0076)', () => {
  const budget = { ...input, service: 'actual.home' };
  const endpointAt = (port: number): Registered => ({ endpoint: `http://host.docker.internal:${port}`, access: 'read', trust: 'untrusted', keys: { ro: 'r' } });

  it('registers through that add-on’s registry, with a slug free in that add-on', async () => {
    const h = harness({ instances: { 'ada-lovelace-family': endpointAt(40000) }, other: { actual: {}, vikunja: {} } });
    await expect(h.used.use(budget)).resolves.toEqual({ slug: 'ada-lovelace-family' });
    expect(h.others.actual!.register).toHaveBeenCalledWith('ada-lovelace-family', 'http://host.docker.internal:41000', expect.objectContaining({ access: 'read' }), false);
    expect(h.registry.register).not.toHaveBeenCalled();
    expect(h.others.vikunja!.register).not.toHaveBeenCalled();
  });

  it('lists a used instance’s access for an add-on other than Twenty, for its page’s switch', async () => {
    const h = harness({ other: { actual: {} } });
    await h.used.use({ ...budget, access: 'write' });
    expect(await h.used.list()).toEqual([expect.objectContaining({ service: 'actual.home', slug: 'ada-lovelace-family', access: 'write' })]);
  });

  it('sweeps each add-on’s orphans against its own used services only', async () => {
    const saved: UsedService = { circle: input.circle, provider: input.provider, service: 'actual.home', slug: 'ada-family', port: 41000, tokens: { read: 'r', write: 'w' }, access: 'read' };
    const h = harness({
      saved: [saved],
      instances: { 'ada-family': endpointAt(41000) },
      other: { actual: { 'ada-family': endpointAt(41000) }, vikunja: { 'bo-team': endpointAt(41001), mine: { ...endpointAt(1), endpoint: null } } },
    });
    await h.used.startAll();
    expect(h.registry.unregister).toHaveBeenCalledWith('ada-family');
    expect(h.others.actual!.unregister).not.toHaveBeenCalled();
    expect(h.others.vikunja!.unregister).toHaveBeenCalledWith('bo-team');
    expect(h.others.vikunja!.unregister).not.toHaveBeenCalledWith('mine');
  });

  it('leaves no listener and saves nothing when the add-on’s registry refuses', async () => {
    const h = harness({ other: { actual: {} } });
    h.others.actual!.register.mockRejectedValueOnce(new Error('Using a shared budget needs a newer agent stack.'));
    await expect(h.used.use(budget)).rejects.toThrow('newer agent stack');
    expect(h.open.size).toBe(0);
    expect(h.saved()).toEqual([]);
  });

  it('registers again with replace when the member raises a used budget to write', async () => {
    const h = harness({ other: { actual: {} } });
    const { slug } = await h.used.use(budget);
    await h.used.setAccess(budget.circle, budget.provider, budget.service, 'write');
    expect(h.others.actual!.register).toHaveBeenLastCalledWith(slug, expect.any(String), expect.objectContaining({ access: 'write', rw: expect.any(String) }), true);
    expect(h.registry.register).not.toHaveBeenCalled();
  });
});
