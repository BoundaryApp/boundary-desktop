/**
 * Services this user uses from their Circles (ADR 0048 §5–6): **Use in my agent** for one offer.
 * Each used service gets a loopback listener on a port kept across launches, with a random token
 * per level, and an instance the stack registers by endpoint (`addon.sh connect --endpoint`,
 * CR 0044 R3), so Hermes calls the listener through `host.docker.internal`. The tokens are kept
 * encrypted and are worthless off this Mac: the listener only forwards to the provider's gateway,
 * which holds this member's real keys.
 *
 * Both tokens are always registered; the stack keeps the write one only for `write` access, so an
 * access change registers again with `replace`. The registration is untrusted unless the provider
 * is marked **Trusted** (ADR 0048 §7, CR 0044 R4): the agent asks before each call that isn't
 * annotated read-only.
 *
 * **Works while I'm offline** (ADR 0072 §7): a provider may hand this user the keys minted for
 * them in a hosted workspace. They are kept encrypted, and a used service with them registers at
 * the workspace's own URL with those keys and closes its listener, so it works while the
 * provider's Mac is off. When the provider withdraws them, or Twenty refuses them at launch, it
 * registers at its listener again.
 */
import { randomBytes } from 'node:crypto';
import { serviceKindOf, type ServiceForward, type ServiceKeysAck, type ServiceKeysPayload, type ShareLevel } from '../shared';
import type { KeyCheck } from './serviceKeyCheck';
import { createSerialQueue, slugify } from '../shared/utils';
import type { ServiceListener } from './serviceListener';
import { errorName } from './errorKind';

/** One used service as kept on this Mac. */
export interface UsedService {
  /** The Circle's key. */
  circle: string;
  /** The provider's identity. */
  provider: string;
  /** The offer's key in the provider's `services` record. */
  service: string;
  /** The stack registers it under its add-on's entry name, such as `crm-<slug>` or `budget-<slug>`. */
  slug: string;
  port: number;
  tokens: Record<ShareLevel, string>;
  /** The access the member chose. Entries from builds before the stack registered them have none. */
  access?: ShareLevel;
  /** Registered at the workspace's own URL with handed-out keys, with no listener (ADR 0072 §7). */
  direct?: boolean;
  /** The offer's forward rules when the member started using it; Twenty's rules when absent. */
  forward?: ServiceForward;
}

/** Keys a provider handed this user for one service they offer (ADR 0072 §7), kept encrypted. */
export interface HandedOutKeys extends ServiceKeysPayload {
  circle: string;
  provider: string;
}

export type ServiceTrust = 'trusted' | 'untrusted';

/** One instance the stack has, as far as this needs it. */
export interface RegisteredInstance {
  slug: string;
  /** Registered by endpoint; false for a workspace an earlier build wrote into the store. */
  endpoint: boolean;
  /** The stored access, or empty. */
  access: string;
  trust: ServiceTrust;
}

/** The stack's instances of one add-on, which used services of that add-on register as. */
export interface ServiceRegistry {
  /** Every instance, endpoint or not, so a new slug avoids all of them. */
  list(): Promise<RegisteredInstance[]>;
  /** Registers `slug` at `endpoint`; `replace` replaces an instance with that slug. Reloads Hermes. */
  register(
    slug: string,
    endpoint: string,
    values: { access: ShareLevel; trust: ServiceTrust; ro: string; rw?: string },
    replace: boolean
  ): Promise<void>;
  /** Removes `slug` and its keys, and reloads Hermes. A missing slug counts as removed. */
  unregister(slug: string): Promise<void>;
  /** Sets `slug`'s trust. Doesn't reload Hermes. */
  setTrust(slug: string, trust: ServiceTrust): Promise<void>;
  /** Reloads Hermes after `setTrust`. */
  reload(): Promise<void>;
}

export interface UsedServicesDeps {
  load(): Promise<UsedService[]>;
  save(list: UsedService[]): Promise<void>;
  /** Add-on `kind`'s instances; null while no stack folder resolves. */
  registry(kind: string): ServiceRegistry | null;
  /**
   * The add-ons whose endpoint instances used services may own, for the orphan sweep at launch.
   * Twenty alone when left out; add-ons this Mac uses services of are always swept.
   */
  kinds?(): Promise<string[]>;
  /** Whether this user marked the provider **Trusted**. */
  trusted(provider: string): boolean;
  /** Starts a listener for `entry` on `port` (0 for any free one). */
  listen(entry: UsedService, port: number): Promise<ServiceListener>;
  /** Runs `work` under the add-on lock, so it can't overlap other workspace changes. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** Keys providers handed this user. */
  loadHandouts(): Promise<HandedOutKeys[]>;
  saveHandouts(list: HandedOutKeys[]): Promise<void>;
  /** Whether the workspace at `url` takes `token`. */
  checkKey(url: string, token: string): Promise<KeyCheck>;
  /**
   * Sends an MCP `initialize` for `entry` through the provider's gateway at `level`, the way its
   * listener forwards a call. Resolves the HTTP status; rejects when the provider can't be reached
   * or `signal` aborts.
   */
  probe(entry: UsedService, level: ShareLevel, signal: AbortSignal): Promise<number>;
  /** Metadata only. */
  log(message: string, data?: Record<string, unknown>): void;
  token?(): string;
}

export interface UseInput {
  circle: string;
  provider: string;
  service: string;
  /** For the slug. */
  providerName: string;
  circleName: string;
  access: ShareLevel;
  /** The offer's forward rules, which the listener follows. */
  forward?: ServiceForward;
}

/** What a connection check on a used service found, without any key. */
export interface UsedServiceCheck {
  /** Through this Mac's listener and the provider's gateway, or straight to the workspace. */
  route: 'listener' | 'direct';
  outcome: 'ok' | 'refused' | 'offline' | 'unreachable';
  /** The gateway's HTTP status on the listener route; null otherwise. */
  status: number | null;
}

/**
 * Gateway statuses that refuse the call: 401 and 403 (not a member, no grant, read-only) and 503
 * (not shared now, stopped sharing, or the service isn't running).
 */
const GATEWAY_REFUSALS = new Set([401, 403, 503]);

/** How long a connection check waits for an answer, as long as a handed-out key's check. */
const CHECK_TIMEOUT_MS = 20_000;

const SLUG_BASE_MAX = 26;

/** The endpoint the stack registers for a listener on this Mac's loopback. */
export const listenerUrl = (port: number): string => `http://host.docker.internal:${port}`;

/**
 * A slug from the provider's and Circle's names, unique on this Mac (ADR 0048 §5): letters,
 * digits and `-`, starting with a letter, at most 31 characters, as the stack requires.
 */
export async function sharedWorkspaceSlug(
  providerName: string,
  circleName: string,
  free: (slug: string) => boolean | Promise<boolean>
): Promise<string> {
  let base =
    [providerName, circleName]
      .map((name) => slugify(name, { stripDiacritics: true }))
      .filter(Boolean)
      .join('-') || 'shared';
  if (!/^[a-z]/.test(base)) base = `s-${base}`;
  base = base.slice(0, SLUG_BASE_MAX).replace(/-+$/, '');
  if (await free(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const slug = `${base}-${n}`;
    if (await free(slug)) return slug;
  }
  throw new Error('No free workspace name is left for this service.');
}

type ServiceAt = Pick<UsedService, 'circle' | 'provider' | 'service'>;

const same = (entry: ServiceAt, circle: string, provider: string, service: string): boolean =>
  entry.circle === circle && entry.provider === provider && entry.service === service;

const isAddressInUse = (error: unknown): boolean => (error as { code?: unknown })?.code === 'EADDRINUSE';

const shareLevel = (value: string | undefined): ShareLevel | null => (value === 'read' || value === 'write' ? value : null);

/** The add-on a service id names; Twenty for an id from before ADR 0072, which named none. */
const kindOf = (service: string): string => serviceKindOf(service)?.kind ?? 'twenty';

export function createUsedServices(deps: UsedServicesDeps) {
  const serial = createSerialQueue();
  const listeners = new Map<string, ServiceListener>();
  const token = deps.token ?? (() => randomBytes(32).toString('base64url'));

  const requireRegistry = (service: string): ServiceRegistry => {
    const registry = deps.registry(kindOf(service));
    if (!registry) throw new Error('The agent stack folder could not be found.');
    return registry;
  };

  /** Runs `change` on the saved list and the entry for that service (or none), in turn and under the add-on lock. */
  const withEntry = <T>(
    circle: string,
    provider: string,
    service: string,
    change: (list: UsedService[], entry: UsedService | undefined) => Promise<T>
  ): Promise<T> =>
    serial(() =>
      deps.exclusive(async () => {
        const list = await deps.load();
        return change(list, list.find((candidate) => same(candidate, circle, provider, service)));
      })
    );

  const trustOf = (provider: string): ServiceTrust => (deps.trusted(provider) ? 'trusted' : 'untrusted');

  /** Registers `entry` at its listener's port with both tokens. */
  const register = (registry: ServiceRegistry, entry: UsedService, access: ShareLevel, replace: boolean): Promise<void> =>
    registry.register(
      entry.slug,
      listenerUrl(entry.port),
      { access, trust: trustOf(entry.provider), ro: entry.tokens.read, rw: entry.tokens.write },
      replace
    );

  /** Starts `entry`'s listener on its kept port, or on a new one when that is taken. */
  async function open(entry: UsedService): Promise<{ entry: UsedService; moved: boolean }> {
    try {
      listeners.set(entry.slug, await deps.listen(entry, entry.port));
      return { entry, moved: false };
    } catch (error) {
      if (!isAddressInUse(error)) throw error;
    }
    const listener = await deps.listen(entry, 0);
    listeners.set(entry.slug, listener);
    deps.log('shared service port moved', { slug: entry.slug, from: entry.port, to: listener.port });
    return { entry: { ...entry, port: listener.port }, moved: true };
  }

  async function close(slug: string): Promise<void> {
    const listener = listeners.get(slug);
    listeners.delete(slug);
    await listener?.close();
  }

  const handoutFor = (handouts: HandedOutKeys[], entry: ServiceAt): HandedOutKeys | undefined =>
    handouts.find((handout) => same(handout, entry.circle, entry.provider, entry.service));

  /** The access a direct registration gets: the member's choice, within what the keys allow. */
  const directAccess = (access: ShareLevel | undefined, handout: HandedOutKeys): ShareLevel =>
    access === 'write' && handout.level === 'write' && handout.write ? 'write' : 'read';

  /** Registers `entry` at the workspace's own URL with the handed-out keys. */
  const registerDirect = (registry: ServiceRegistry, entry: UsedService, handout: HandedOutKeys, access: ShareLevel, replace: boolean) =>
    registry.register(
      entry.slug,
      handout.url,
      {
        access: directAccess(access, handout),
        trust: trustOf(entry.provider),
        ro: handout.read.token,
        ...(handout.write ? { rw: handout.write.token } : {}),
      },
      replace
    );

  /** Registers `entry` directly and closes its listener; its port is kept for coming back. */
  async function goDirect(registry: ServiceRegistry, entry: UsedService, handout: HandedOutKeys): Promise<UsedService> {
    await registerDirect(registry, entry, handout, entry.access ?? 'read', true);
    await close(entry.slug);
    deps.log('shared service registered directly', { slug: entry.slug });
    return { ...entry, direct: true };
  }

  /** Opens `entry`'s listener and registers it there again, leaving the handed-out keys. */
  async function goListener(registry: ServiceRegistry, entry: UsedService, why: string): Promise<UsedService> {
    const { direct: _direct, ...rest } = entry;
    const { entry: opened } = await open(rest);
    try {
      await register(registry, opened, opened.access ?? 'read', true);
    } catch (error) {
      await close(opened.slug);
      throw error;
    }
    deps.log('shared service registered at its listener', { slug: entry.slug, why });
    return opened;
  }

  /** Saves `next` in place of the entry for the same service. */
  const replaceEntry = (list: UsedService[], next: UsedService): Promise<void> =>
    deps.save(list.map((entry) => (entry.slug === next.slug ? next : entry)));

  /**
   * Stops using each service from a Circle not in `present`, under the add-on lock. One the stack
   * can't unregister stays, with its listener, for the next pass or **Stop using**. Throws when
   * the lock is held, so the caller can try again.
   */
  const forgetGone = (present: ReadonlySet<string>): Promise<void> =>
    deps.exclusive(async () => {
      const list = await deps.load();
      const gone = list.filter((entry) => !present.has(entry.circle));
      if (gone.length === 0) return;
      const dropped: UsedService[] = [];
      for (const entry of gone) {
        const at = { slug: entry.slug, circle: entry.circle.slice(0, 8) };
        const registry = deps.registry(kindOf(entry.service));
        try {
          if (!registry) throw new Error('The agent stack folder could not be found.');
          await registry.unregister(entry.slug);
        } catch (error) {
          deps.log('shared service not unregistered', { ...at, why: 'circle gone', error: errorName(error) });
          continue;
        }
        dropped.push(entry);
        await close(entry.slug);
        deps.log('shared service circle gone', at);
      }
      if (dropped.length === 0) return;
      await deps.save(list.filter((entry) => !dropped.includes(entry)));
      try {
        const handouts = await deps.loadHandouts();
        const kept = handouts.filter((handout) => !dropped.some((entry) => same(handout, entry.circle, entry.provider, entry.service)));
        if (kept.length !== handouts.length) await deps.saveHandouts(kept);
      } catch (error) {
        // Keys for a service nobody uses are never read again; the next pass drops them.
        deps.log('shared service keys not dropped', { error: errorName(error) });
      }
    });

  /**
   * Removes endpoint instances with no used service (ADR 0048 §9). Only used services register
   * endpoint instances, so one with no entry is one this Mac lost track of: the store was reset,
   * or a crash came between registering and saving.
   */
  async function sweepOrphans(registry: ServiceRegistry, list: UsedService[], instances: Iterable<RegisteredInstance>): Promise<void> {
    const known = new Set(list.map((entry) => entry.slug));
    const orphans = [...instances].filter((instance) => instance.endpoint && !known.has(instance.slug));
    if (orphans.length === 0) return;
    try {
      await deps.exclusive(async () => {
        for (const { slug } of orphans) {
          try {
            await registry.unregister(slug);
            deps.log('shared service orphan removed', { slug });
          } catch (error) {
            deps.log('shared service orphan not removed', { slug, error: errorName(error) });
          }
        }
      });
    } catch (error) {
      deps.log('shared service orphan sweep deferred', { error: errorName(error) });
    }
  }

  return {
    /** **Use in my agent**: registers the offer with the stack, which reloads Hermes. */
    use: (input: UseInput): Promise<{ slug: string }> =>
      serial(() =>
        deps.exclusive(async () => {
          const started = Date.now();
          const list = await deps.load();
          const existing = list.find((entry) => same(entry, input.circle, input.provider, input.service));
          if (existing) return { slug: existing.slug };
          const registry = requireRegistry(input.service);
          // Free in the add-on's own instances, and among every used service, whose listeners go by slug.
          const taken = new Set([...list.map((entry) => entry.slug), ...(await registry.list()).map((i) => i.slug)]);
          const slug = await sharedWorkspaceSlug(input.providerName, input.circleName, (s) => !taken.has(s));
          const draft: UsedService = {
            circle: input.circle,
            provider: input.provider,
            service: input.service,
            slug,
            port: 0,
            tokens: { read: token(), write: token() },
            access: input.access,
            ...(input.forward ? { forward: input.forward } : {}),
          };
          const listener = await deps.listen(draft, 0);
          let entry: UsedService = { ...draft, port: listener.port };
          listeners.set(slug, listener);
          const handout = handoutFor(await deps.loadHandouts(), entry);
          const direct = handout ? (await deps.checkKey(handout.url, handout.read.token)) !== 'refused' : false;
          try {
            if (handout && direct) {
              await registerDirect(registry, entry, handout, input.access, false);
              entry = { ...entry, direct: true };
            } else {
              await register(registry, entry, input.access, false);
            }
          } catch (error) {
            await close(slug);
            throw error;
          }
          // Its port stays kept, for when the provider takes the keys back.
          if (entry.direct) await close(slug);
          try {
            await deps.save([...list, entry]);
          } catch (error) {
            await registry.unregister(slug).catch((): void => undefined);
            await close(slug);
            throw error;
          }
          deps.log('shared service used', {
            slug,
            service: input.service,
            circle: input.circle.slice(0, 8),
            trust: trustOf(input.provider),
            direct: entry.direct === true,
            ms: Date.now() - started,
          });
          return { slug };
        })
      ),

    /** Turns **Use in my agent** off: the stack removes the instance and reloads Hermes. */
    stopUsing: (circle: string, provider: string, service: string): Promise<void> =>
      withEntry(circle, provider, service, async (list, entry) => {
        if (!entry) return;
        const started = Date.now();
        await requireRegistry(entry.service).unregister(entry.slug);
        await deps.save(list.filter((candidate) => candidate !== entry));
        await close(entry.slug);
        deps.log('shared service no longer used', { slug: entry.slug, service, ms: Date.now() - started });
      }),

    /**
     * Changes the access a used service registers with. The stack keeps the write token only for
     * `write`, so this registers again with `replace`.
     */
    setAccess: (circle: string, provider: string, service: string, access: ShareLevel): Promise<void> =>
      withEntry(circle, provider, service, async (list, entry) => {
        if (!entry) throw new Error('Your agent isn’t using that workspace.');
        const started = Date.now();
        const registry = requireRegistry(entry.service);
        const handout = entry.direct ? handoutFor(await deps.loadHandouts(), entry) : undefined;
        let next: UsedService = { ...entry, access };
        if (handout) await registerDirect(registry, entry, handout, access, true);
        else if (entry.direct) next = await goListener(registry, next, 'keys missing');
        else await register(registry, entry, access, true);
        await replaceEntry(list, next);
        deps.log('shared service access changed', { slug: entry.slug, access, ms: Date.now() - started });
      }),

    /**
     * After this user marks a provider **Trusted** or takes it off: sets the trust of each service
     * used from that provider, then reloads Hermes once.
     */
    applyProviderTrust: (provider: string): Promise<void> =>
      serial(() =>
        deps.exclusive(async () => {
          const entries = (await deps.load()).filter((entry) => entry.provider === provider);
          if (entries.length === 0) return;
          const trust = trustOf(provider);
          for (const entry of entries) await requireRegistry(entry.service).setTrust(entry.slug, trust);
          // One Hermes reload takes every add-on's change.
          await requireRegistry(entries[0]!.service).reload();
          deps.log('shared service trust changed', { provider: provider.slice(0, 8), trust, services: entries.length });
        })
      ),

    /**
     * A provider handed this user their keys on `service-keys` (ADR 0072 §7). They are kept, and a
     * service in use registers at the workspace's own URL with them and closes its listener.
     * Returns the answer for the provider: also for keys Twenty refuses, which are dropped, so
     * the provider stops sending them. Throws when they can't be kept, so the provider sends again.
     */
    receiveKeys: (circle: string, provider: string, payload: ServiceKeysPayload): Promise<ServiceKeysAck> =>
      serial(() =>
        deps.exclusive(async () => {
          const handout: HandedOutKeys = { ...payload, circle, provider };
          const ack: ServiceKeysAck = { service: payload.service, read: payload.read.id };
          const at = { service: payload.service, circle: circle.slice(0, 8) };
          if ((await deps.checkKey(handout.url, handout.read.token)) === 'refused') {
            deps.log('shared service keys refused', at);
            return ack;
          }
          const handouts = await deps.loadHandouts();
          await deps.saveHandouts([...handouts.filter((other) => !same(other, circle, provider, payload.service)), handout]);
          const list = await deps.load();
          const entry = list.find((candidate) => same(candidate, circle, provider, payload.service));
          const registry = deps.registry(kindOf(payload.service));
          deps.log('shared service keys received', { ...at, used: entry !== undefined });
          if (!entry || !registry) return ack;
          try {
            await replaceEntry(list, await goDirect(registry, entry, handout));
          } catch (error) {
            // Kept, so the next launch tries again.
            deps.log('shared service not registered directly', { slug: entry.slug, error: errorName(error) });
          }
          return ack;
        })
      ),

    /**
     * The provider took the keys back on `service-keys-withdrawn`: they are forgotten, and a
     * service registered with them goes through its listener again. Throws when the stack can't
     * register the listener, so the provider sends the withdrawal again.
     */
    receiveWithdrawn: (circle: string, provider: string, service: string): Promise<ServiceKeysAck> =>
      serial(() =>
        deps.exclusive(async () => {
          const list = await deps.load();
          const entry = list.find((candidate) => same(candidate, circle, provider, service));
          if (entry?.direct) await replaceEntry(list, await goListener(requireRegistry(service), entry, 'withdrawn'));
          const handouts = await deps.loadHandouts();
          const kept = handouts.filter((other) => !same(other, circle, provider, service));
          if (kept.length !== handouts.length) await deps.saveHandouts(kept);
          deps.log('shared service keys withdrawn', { service, circle: circle.slice(0, 8), used: entry !== undefined });
          return { service, withdrawn: true };
        })
      ),

    /**
     * Stops using each service from a Circle that is gone: this user left or deleted it, or was
     * removed (ADR 0048 §9). `present` is every Circle this Mac keeps; call it only while Circles
     * run, since an empty set would drop everything.
     */
    forgetCircles: (present: ReadonlySet<string>): Promise<void> => serial(() => forgetGone(present)),

    /**
     * Opens every used service's listener, at launch. With `present`, the Circles this Mac keeps
     * while Circles run, it first stops using services from Circles that are gone; one it couldn't
     * unregister stays without a listener. Endpoint instances with no used service are removed
     * when both the stack's list and the store were read. A used service whose instance someone
     * removed from the stack is dropped. One that moved to a free port and one an earlier build
     * wrote into the store are registered again; one whose trust no longer matches the provider's
     * setting gets it set. Those stack changes run under the add-on lock; when other add-on work
     * holds it, they wait for the next launch and the listeners still open.
     *
     * A service registered with handed-out keys opens no listener while Twenty takes them. When
     * Twenty refuses them, or they are gone, it goes back to its listener; one with keys that
     * didn't get registered with them is registered directly now.
     */
    startAll: (present?: ReadonlySet<string>): Promise<void> =>
      serial(async () => {
        if (!deps.registry('twenty')) return;
        const registryOf = (entry: UsedService): ServiceRegistry => requireRegistry(entry.service);
        if (present) {
          try {
            await forgetGone(present);
          } catch (error) {
            deps.log('shared service circle check deferred', { error: errorName(error) });
          }
        }
        const list = await deps.load();
        const kinds = new Set(list.map((entry) => kindOf(entry.service)));
        try {
          for (const kind of (await deps.kinds?.()) ?? ['twenty']) kinds.add(kind);
        } catch (error) {
          deps.log('shared service add-ons unread', { error: errorName(error) });
          kinds.add('twenty');
        }
        // Each add-on's instances, or null for one whose list couldn't be read.
        const lists = new Map<string, Map<string, RegisteredInstance> | null>();
        for (const kind of kinds) {
          const registry = deps.registry(kind);
          if (!registry) continue;
          try {
            const read = new Map((await registry.list()).map((instance) => [instance.slug, instance]));
            lists.set(kind, read);
            await sweepOrphans(registry, list.filter((entry) => kindOf(entry.service) === kind), read.values());
          } catch (error) {
            // Without the stack's list, keep every entry and open its listener as it was.
            lists.set(kind, null);
            deps.log('shared service instances unread', { kind, error: errorName(error) });
          }
        }
        let handouts: HandedOutKeys[] | null = null;
        try {
          handouts = await deps.loadHandouts();
        } catch (error) {
          // Without them, services registered directly stay as they are.
          deps.log('shared service keys unread', { error: errorName(error) });
        }
        const checks = new Map<string, KeyCheck>();
        await Promise.all(
          list.map(async (entry) => {
            const handout = handouts && !listeners.has(entry.slug) ? handoutFor(handouts, entry) : undefined;
            if (handout) checks.set(entry.slug, await deps.checkKey(handout.url, handout.read.token));
          })
        );
        const refused = (handouts ?? []).filter((handout) =>
          list.some((entry) => same(handout, entry.circle, entry.provider, entry.service) && checks.get(entry.slug) === 'refused')
        );
        if (handouts && refused.length > 0) {
          handouts = handouts.filter((handout) => !refused.includes(handout));
          await deps.saveHandouts(handouts);
        }
        const kept: UsedService[] = [];
        const reregister: Array<{ index: number; from: number; access: ShareLevel; migrate: boolean }> = [];
        const retrust: UsedService[] = [];
        const toListener: Array<{ index: number; why: string }> = [];
        const toDirect: number[] = [];
        for (const entry of list) {
          if (listeners.has(entry.slug) || (present && !present.has(entry.circle))) {
            // A service from a Circle that is gone gets no listener while it waits to be unregistered.
            kept.push(entry);
            continue;
          }
          const instances = lists.get(kindOf(entry.service)) ?? null;
          const instance = instances?.get(entry.slug);
          if (instances && !instance) {
            deps.log('shared service workspace gone', { slug: entry.slug });
            continue;
          }
          const access = entry.access ?? shareLevel(instance?.access) ?? 'read';
          const check = checks.get(entry.slug);
          if (entry.direct) {
            if (handouts && (check === undefined || check === 'refused')) {
              toListener.push({ index: kept.length, why: check === 'refused' ? 'refused' : 'keys missing' });
            } else if (instance && instance.trust !== trustOf(entry.provider)) {
              retrust.push(entry);
            }
            kept.push({ ...entry, access });
            continue;
          }
          if (check === 'ok') toDirect.push(kept.length);
          try {
            const { entry: opened, moved } = await open(entry);
            const migrate = instance?.endpoint === false;
            if (moved || migrate) reregister.push({ index: kept.length, from: entry.port, access, migrate });
            else if (instance && instance.trust !== trustOf(entry.provider)) retrust.push(opened);
            kept.push({ ...opened, access });
          } catch (error) {
            kept.push({ ...entry, access });
            deps.log('shared service listener not started', { slug: entry.slug, error: errorName(error) });
          }
        }
        if (reregister.length || retrust.length || toListener.length || toDirect.length) {
          try {
            await deps.exclusive(async () => {
              for (const { index, why } of toListener) {
                try {
                  kept[index] = await goListener(registryOf(kept[index]!), kept[index]!, why);
                } catch (error) {
                  // Still registered with the old keys, so the next launch tries again.
                  deps.log('shared service not registered', { slug: kept[index]!.slug, error: errorName(error) });
                }
              }
              for (const index of toDirect) {
                const entry = kept[index]!;
                try {
                  kept[index] = await goDirect(registryOf(entry), entry, handoutFor(handouts ?? [], entry)!);
                } catch (error) {
                  deps.log('shared service not registered directly', { slug: entry.slug, error: errorName(error) });
                }
              }
              for (const { index, from, access, migrate } of reregister) {
                const entry = kept[index]!;
                if (entry.direct) continue;
                try {
                  await register(registryOf(entry), entry, access, true);
                  if (migrate) deps.log('shared service registered by endpoint', { slug: entry.slug });
                } catch (error) {
                  // Kept at the old port, so the next launch tries again.
                  kept[index] = { ...entry, port: from };
                  deps.log('shared service not registered', { slug: entry.slug, error: errorName(error) });
                }
              }
              let reload: ServiceRegistry | null = null;
              for (const entry of retrust) {
                try {
                  await registryOf(entry).setTrust(entry.slug, trustOf(entry.provider));
                  reload = registryOf(entry);
                } catch (error) {
                  deps.log('shared service trust not set', { slug: entry.slug, error: errorName(error) });
                }
              }
              if (reload) await reload.reload();
            });
          } catch (error) {
            for (const { index, from } of reregister) kept[index] = { ...kept[index]!, port: from };
            deps.log('shared service registration deferred', { error: errorName(error) });
          }
        }
        const changed =
          kept.length !== list.length ||
          kept.some(
            (entry, i) =>
              entry.slug !== list[i]?.slug ||
              entry.port !== list[i]?.port ||
              entry.access !== list[i]?.access ||
              entry.direct !== list[i]?.direct
          );
        if (changed) await deps.save(kept);
      }),

    /** Closes every listener, at quit. */
    closeAll: (): Promise<void> =>
      serial(async (): Promise<void> => {
        await Promise.all([...listeners.keys()].map(close));
      }),

    /**
     * A connection check on a used service at `level`: an MCP `initialize` through the route its
     * agent uses. Null when this user doesn't use that service.
     */
    check: (circle: string, provider: string, service: string, level: ShareLevel): Promise<UsedServiceCheck | null> =>
      // Only the reads wait their turn; the check itself runs outside the queue, so a slow
      // provider holds up nothing else.
      serial(async () => {
        const entry = (await deps.load()).find((candidate) => same(candidate, circle, provider, service));
        const handout = entry?.direct ? handoutFor(await deps.loadHandouts(), entry) : undefined;
        return { entry, handout };
      }).then(async ({ entry, handout }): Promise<UsedServiceCheck | null> => {
        if (!entry) return null;
        if (entry.direct) {
          if (!handout) return { route: 'direct', outcome: 'unreachable', status: null };
          const key = level === 'write' ? handout.write : handout.read;
          if (!key) return { route: 'direct', outcome: 'refused', status: null };
          return { route: 'direct', outcome: await deps.checkKey(handout.url, key.token), status: null };
        }
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), CHECK_TIMEOUT_MS);
        let status: number;
        try {
          status = await deps.probe(entry, level, timeout.signal);
        } catch {
          return { route: 'listener', outcome: timeout.signal.aborted ? 'unreachable' : 'offline', status: null };
        } finally {
          clearTimeout(timer);
        }
        const outcome = status >= 200 && status < 300 ? 'ok' : GATEWAY_REFUSALS.has(status) ? 'refused' : 'unreachable';
        return { route: 'listener', outcome, status };
      }),

    /** Add-on `kind`'s instances as used services see them; none while no stack folder resolves. */
    instances: async (kind = 'twenty'): Promise<RegisteredInstance[]> => (await deps.registry(kind)?.list()) ?? [],

    /**
     * What this user uses, without tokens. An add-on other than Twenty also gives its access, for
     * its page's switch; Twenty's page reads it from its own workspaces.
     */
    list: (): Promise<Array<Pick<UsedService, 'circle' | 'provider' | 'service' | 'slug' | 'access'> & { direct: boolean }>> =>
      serial(async () =>
        (await deps.load()).map(({ circle, provider, service, slug, direct, access }) => ({
          circle,
          provider,
          service,
          slug,
          direct: direct === true,
          ...(kindOf(service) !== 'twenty' && access ? { access } : {}),
        }))
      ),
  };
}

export type UsedServices = ReturnType<typeof createUsedServices>;
