/**
 * What add-on pages show of shared services (ADR 0048 §6, §8; ADR 0072; ADR 0076): the Circles
 * this user shares each instance of a shareable add-on with and each member's access, and the
 * instances others share with them. Each page picks its own add-on's rows by the service id's
 * kind. Built from the Circles' `services` records, the provider's grants and the used-services list; never
 * carries a key or a token.
 */
import { localDay } from '../shared/utils';
import {
  LOCAL_TWENTY_SERVICE,
  parseServiceKeys,
  parseServiceKeysAck,
  parseServiceKeysWithdrawn,
  parseServiceOffer,
  serviceCredential,
  SERVICE_KEYS_ACK_TOPIC,
  SERVICE_KEYS_TOPIC,
  SERVICE_KEYS_WITHDRAWN_TOPIC,
  SERVICES_APP,
  serviceKindOf,
  shortKey,
  usedToday,
  type OfferedService,
  type ServiceOfferRecord,
  type ServiceOwnerLoginInput,
  type ServiceShareInput,
  type SharedServicesView,
  type ShareLevel,
  type SharingCircle,
  type CircleProviderSettings,
  type CirclesResult,
} from '../shared';
import { setAwayBlocker } from './awayMode';
import {
  getCircleRecords,
  circleByKey,
  getCirclesState,
  getSharedServices,
  onCircleLeaving,
  onCircleRecord,
  onCircleRemoved,
  onCircleSignal,
  onCirclesReady,
  onCirclesSnapshot,
  presentCircleKeys,
  retrySharedServices,
  sendCircleSignal,
  setProviderSettings,
  unwrapCirclesResult,
} from './circlesService';
import { getServedServiceUsage } from './circlesStore';
import { errorName } from './errorKind';
import type { CircleRecordEntry } from './networkMessages';
import type { RegisteredInstance, UsedServiceCheck } from './usedServices';
import { getUsedServices } from './usedServicesRuntime';
import { circlesHost, circlesSharing, type ShareableService } from './circlesHost';
import { THIS_HOST } from './thisHost';

const LOCAL_ONLY: ShareableService[] = [{ service: LOCAL_TWENTY_SERVICE, name: 'Twenty' }];

/** What this Mac can share now; this Mac's Twenty when the rest can't be read. */
const shareable = (): Promise<ShareableService[]> => circlesSharing().services.shareable().catch(() => LOCAL_ONLY);

/** The agent entry a used instance of `service` registers as, from its add-on's manifest; left out for Twenty (`crm-<slug>`). */
function entryOf(names: Record<string, string>, service: string, slug: string | null): string | undefined {
  const kind = serviceKindOf(service)?.kind;
  if (!kind || kind === 'twenty' || slug === null) return undefined;
  return names[kind]?.replaceAll('{slug}', slug);
}

async function offersIn(circle: string): Promise<CircleRecordEntry[]> {
  const { records } = await unwrapCirclesResult(getCircleRecords(circle, SERVICES_APP));
  return records.filter((record) => record.scope === 'member' && record.identity && parseServiceOffer(record.value));
}

/** `servicesView()` for the `circles:services` handler: a failure is logged by its error name, then thrown on. */
export async function readServicesView(): Promise<SharedServicesView> {
  try {
    return await servicesView();
  } catch (error) {
    circlesHost().persistDebugLog('circles', 'services view failed', { error: errorName(error) });
    throw error;
  }
}

export async function servicesView(): Promise<SharedServicesView> {
  const state = getCirclesState();
  if (state.status !== 'running') return { sharing: [], offered: [] };
  const me = state.snapshot.identity;
  const used = await getUsedServices().list();
  const served = getServedServiceUsage();
  const today = localDay(new Date());
  const services = await shareable();
  const entryNames = used.some((entry) => serviceKindOf(entry.service)?.kind !== 'twenty')
    ? await circlesSharing().services.entryNames().catch((): Record<string, string> => ({}))
    : {};
  const sharing: SharingCircle[] = [];
  const offered: OfferedService[] = [];

  for (const circle of state.snapshot.circles) {
    const others = circle.members.filter((member) => !member.isMe);
    let records: CircleRecordEntry[] = [];
    try {
      records = await offersIn(circle.key);
    } catch (error) {
      circlesHost().persistDebugLog('circles', 'services records unread', { circle: shortKey(circle.key), error: errorName(error) });
    }
    const mine = records.filter((record) => record.identity === me && serviceKindOf(record.key) !== null);
    // A workspace still offered after it was disconnected stays listed, so it can be stopped.
    const ids = new Set([...services.map((s) => s.service), ...mine.map((record) => record.key)]);
    for (const service of ids) {
      const record = mine.find((candidate) => candidate.key === service);
      const offer = record ? parseServiceOffer(record.value) : null;
      const levels = offer ? await getSharedServices().levels(circle.key, service) : [];
      const ownerSignIn = service === LOCAL_TWENTY_SERVICE ? null : circlesSharing().services.ownerSignIn(service);
      const credential = serviceCredential(service, (id) => circlesSharing().services.mintsMemberKeys(id));
      const handsOut = services.find((s) => s.service === service)?.handout === true;
      sharing.push({
        service,
        credential,
        ownerSignIn,
        handout: handsOut && credential === 'member' && ownerSignIn === 'saved',
        circle: circle.key,
        circleName: circle.name,
        offer: offer ? { levels: offer.levels, away: offer.away, available: offer.available } : null,
        members: others.map((member) => {
          const grant = levels.find((candidate) => candidate.identity === member.identity);
          return {
            identity: member.identity,
            name: member.name,
            level: grant?.level ?? null,
            callsToday: usedToday(served, member.identity, today).requests,
            offline: grant?.offline === true,
          };
        }),
      });
    }

    for (const record of records) {
      if (record.identity === me) continue;
      const theirs = parseServiceOffer(record.value)!;
      const provider = circle.members.find((member) => member.identity === record.identity);
      if (!provider) continue;
      const use = used.find((entry) => entry.circle === circle.key && entry.provider === provider.identity && entry.service === record.key);
      const entry = entryOf(entryNames, record.key, use?.slug ?? null);
      offered.push({
        circle: circle.key,
        circleName: circle.name,
        provider: provider.identity,
        providerName: provider.name,
        online: provider.online,
        service: record.key,
        name: theirs.name,
        levels: theirs.levels,
        credential: theirs.credential ?? 'member',
        available: theirs.available,
        slug: use?.slug ?? null,
        ...(entry ? { entry } : {}),
        ...(use && serviceKindOf(record.key)?.kind !== 'twenty' ? { access: use.access ?? 'read' } : {}),
        direct: use?.direct === true,
        trusted: state.providers[provider.identity]?.trusted === true,
      });
    }
  }

  // A used service whose Circle is gone stays listed until the stack unregisters it (ADR 0048 §9).
  const present = presentCircleKeys();
  for (const entry of used) {
    if (present.has(entry.circle)) continue;
    const kind = serviceKindOf(entry.service)?.kind ?? 'twenty';
    const name = kind === 'twenty' ? 'Twenty' : (circlesSharing().services.addonName(kind) ?? kind);
    const named = entryOf(entryNames, entry.service, entry.slug);
    offered.push({
      circle: entry.circle,
      circleName: '',
      provider: entry.provider,
      providerName: '',
      online: false,
      service: entry.service,
      name,
      levels: [],
      credential: 'member',
      available: false,
      slug: entry.slug,
      ...(named ? { entry: named } : {}),
      direct: entry.direct,
      trusted: state.providers[entry.provider]?.trusted === true,
      gone: true,
    });
  }
  return { sharing, offered };
}

/** Circles the user is out of that the snapshot still lists; their offers no longer count. */
const goneCircles = new Set<string>();

/** Counts away checks, so one that a later check overtook changes nothing. */
let awayChecks = 0;

/** Keeps the Mac awake while any of this user's service offers asks for it (ADR 0048 §8). */
async function syncServiceAway(): Promise<void> {
  const check = ++awayChecks;
  const state = getCirclesState();
  if (state.status !== 'running') return setAwayBlocker(false, 'services');
  const me = state.snapshot.identity;
  // Listed before anything is awaited: a snapshot that arrives meanwhile clears `goneCircles`.
  const circles = state.snapshot.circles.filter((circle) => !goneCircles.has(circle.key));
  let away = false;
  for (const circle of circles) {
    const records = await offersIn(circle.key).catch((): CircleRecordEntry[] => []);
    away ||= records.some((record) => {
      const offer = record.identity === me ? parseServiceOffer(record.value) : null;
      return Boolean(offer?.away && offer.available);
    });
  }
  if (check !== awayChecks) return;
  // Circles can stop during the reads, which lets the Mac sleep.
  setAwayBlocker(away && getCirclesState().status === 'running', 'services');
}

/** `syncServiceAway` for callers that don't wait on it. */
const syncServiceAwayInBackground = (): void => void syncServiceAway().catch((): void => undefined);

/**
 * The network sends no record change when this device leaves, deletes or is removed from a
 * Circle, so away mode is checked then too.
 */
function listenForGoneCircles(): void {
  const gone = (key: string): void => {
    // Only a listed Circle is kept, or one rejoined later would stay left out.
    if (circleByKey(key)) goneCircles.add(key);
    syncServiceAwayInBackground();
  };
  onCircleLeaving(gone);
  onCircleRemoved(gone);
  onCirclesSnapshot((snapshot) => {
    for (const key of goneCircles) if (!snapshot.circles.some((circle) => circle.key === key)) goneCircles.delete(key);
  });
}

const changed = (): void => circlesHost().broadcast('circles:services-changed');

/**
 * Share one of this Mac's instances of a shareable add-on in one Circle, or change how: publishes the offer,
 * then gives each member the level asked for, or takes their access away. A level above what the
 * offer allows is lowered to it.
 */
export async function shareService(input: ServiceShareInput): Promise<void> {
  const shared = getSharedServices();
  const service = input.service ?? LOCAL_TWENTY_SERVICE;
  const kind = serviceKindOf(service)?.kind;
  if (!kind) throw new Error('That isn’t something this build shares.');
  const circle = circleByKey(input.circle);
  if (!circle) throw new Error(`That Circle isn’t on ${THIS_HOST}.`);
  const workspace = (await shareable()).find((candidate) => candidate.service === service);
  if (!workspace) throw new Error(`That isn’t connected on ${THIS_HOST} any more.`);
  const levels: ShareLevel[] = input.write ? ['read', 'write'] : ['read'];
  const offer: ServiceOfferRecord = { kind, name: workspace.name, levels, available: true, away: input.away };
  await shared.offer(circle.key, service, offer);
  for (const member of circle.members) {
    if (member.isMe || !(member.identity in input.members)) continue;
    // Each grant waits for the one before; someone removed meanwhile gets nothing.
    const still = circleByKey(circle.key);
    if (!still?.members.some((current) => current.identity === member.identity)) continue;
    const asked = input.members[member.identity];
    if (asked === null || asked === undefined) {
      await shared.revoke(circle.key, service, member.identity);
      continue;
    }
    const names = { circle: circle.key, service, identity: member.identity, memberName: member.name, circleName: circle.name };
    await shared.grant({ ...names, level: asked === 'write' && input.write ? 'write' : 'read' });
    const offline = input.offline?.[member.identity];
    if (offline !== undefined) await shared.setOffline({ ...names, offline });
  }
  await syncServiceAway();
  changed();
}

/**
 * Gives Boundary a hosted workspace owner's sign-in (ADR 0072 §3), or the owner's sign-in for
 * another member-keys add-on's instance on another server (ADR 0076; `email` holds a username
 * for an add-on whose catalog asks for one). The app checks it with Twenty
 * and keeps it; then each Circle's offer of the workspace says members use their own keys,
 * every member who had the workspace's own keys gets keys of their own, and revokes that waited
 * for a sign-in are tried again.
 */
export async function setServiceOwnerLogin(input: ServiceOwnerLoginInput): Promise<void> {
  // The app refuses an instance with no owner sign-in to keep, such as one on the stack's own server.
  if (serviceKindOf(input.service) === null || input.service === LOCAL_TWENTY_SERVICE) throw new Error('That isn’t a hosted workspace.');
  const email = input.email.trim();
  if (!email || !input.password) {
    const field = circlesSharing().services.ownerField(serviceKindOf(input.service)!.kind) ?? 'email';
    throw new Error(`Enter the owner’s ${field} and password.`);
  }
  await circlesSharing().services.setOwnerLogin(input.service, { email, password: input.password });
  const shared = getSharedServices();
  const state = getCirclesState();
  if (state.status === 'running') {
    for (const circle of state.snapshot.circles) {
      const records = await offersIn(circle.key).catch((): CircleRecordEntry[] => []);
      const record = records.find((candidate) => candidate.identity === state.snapshot.identity && candidate.key === input.service);
      const offer = record ? parseServiceOffer(record.value) : null;
      if (offer && offer.credential !== 'member') await shared.offer(circle.key, input.service, offer);
    }
    await shared.adoptMemberKeys(input.service, (circleKey, identity) => {
      const circle = circleByKey(circleKey);
      const member = circle?.members.find((candidate) => candidate.identity === identity);
      return circle && member ? { memberName: member.name, circleName: circle.name } : null;
    });
  }
  await retrySharedServices();
  changed();
}

/** Stop sharing a workspace in a Circle; every member's access goes, and member keys are revoked. */
export async function stopSharingService(circle: string, service = LOCAL_TWENTY_SERVICE): Promise<void> {
  if (serviceKindOf(service) === null) throw new Error('That isn’t something this build shares.');
  await getSharedServices().withdraw(circle, service);
  await syncServiceAway();
  changed();
}

/** **Use in my agent** on. */
export async function useService(input: { circle: string; provider: string; service: string; access: ShareLevel }): Promise<{ slug: string }> {
  // The workspace calls a listener on this machine, which the stack's containers must reach.
  circlesSharing().requireHostCallbacks();
  const circle = circleByKey(input.circle);
  const provider = circle?.members.find((member) => member.identity === input.provider);
  if (!circle || !provider) throw new Error(`That person or Circle isn’t on ${THIS_HOST} any more.`);
  // The listener follows the offer's forward rules, so a session-keeping service gets its methods
  // and headers. A read that fails throws rather than starting a listener with the wrong rules.
  const record = (await offersIn(circle.key)).find((entry) => entry.identity === provider.identity && entry.key === input.service);
  const forward = record ? parseServiceOffer(record.value)?.forward : undefined;
  const result = await getUsedServices().use({
    circle: circle.key,
    provider: provider.identity,
    service: input.service,
    providerName: provider.name,
    circleName: circle.name,
    access: input.access,
    ...(forward ? { forward } : {}),
  });
  changed();
  return result;
}

/** **Use in my agent** off. */
export async function stopUsingService(input: { circle: string; provider: string; service: string }): Promise<void> {
  await getUsedServices().stopUsing(input.circle, input.provider, input.service);
  changed();
}

/** The access a used service registers with: the stack registers it again with that access. */
export async function setUsedServiceAccess(input: { circle: string; provider: string; service: string; access: ShareLevel }): Promise<void> {
  await getUsedServices().setAccess(input.circle, input.provider, input.service, input.access === 'write' ? 'write' : 'read');
  changed();
}

/**
 * Sets what this user accepts from one provider. A change to **Trusted** also reaches each service
 * used from them (ADR 0048 §7): untrusted, the agent asks before each call that isn't annotated
 * read-only. When the stack can't take it now, the setting is still saved and Circles' next start
 * applies it.
 */
export async function setProviderSettingsForServices(identity: string, settings: CircleProviderSettings): Promise<CirclesResult> {
  const before = getCirclesState().providers[identity]?.trusted === true;
  const result = setProviderSettings(identity, settings);
  if (!result.success || before === (settings.trusted === true)) return result;
  try {
    await getUsedServices().applyProviderTrust(identity);
  } catch (error) {
    circlesHost().persistDebugLog('circles', 'provider trust not applied', { provider: shortKey(identity), error: errorName(error) });
    return {
      success: false,
      error: 'Saved, but your agent’s access to their workspaces changes only when Circles next start.',
      state: getCirclesState(),
    };
  }
  changed();
  return result;
}

/** The members online in each Circle now, as `<circle>:<identity>`. */
function onlineMembers(): Set<string> {
  const state = getCirclesState();
  const online = new Set<string>();
  if (state.status !== 'running') return online;
  for (const circle of state.snapshot.circles) {
    for (const member of circle.members) if (!member.isMe && member.online) online.add(`${circle.key}:${member.identity}`);
  }
  return online;
}

/** Who was online at the last snapshot, so a hand-out goes again only to those who came online. */
let wasOnline = new Set<string>();

/** Sends hand-outs and withdrawals members haven't answered to those in `to` (ADR 0072 §7). */
function handOutTo(to: Set<string>): void {
  if (to.size === 0) return;
  getSharedServices()
    .handOut((circle, identity) => to.has(`${circle}:${identity}`))
    .catch((error: unknown) => circlesHost().persistDebugLog('circles', 'shared service hand-out failed', { error: errorName(error) }));
}

/** Answers a provider on `service-keys-ack`; a failure leaves them to send again. */
function answer(circle: string, provider: string, work: () => Promise<unknown>, topic: string): void {
  work()
    .then((ack) => {
      sendCircleSignal(circle, SERVICE_KEYS_ACK_TOPIC, ack, provider);
      changed();
    })
    .catch((error: unknown) => circlesHost().persistDebugLog('circles', 'shared service keys not taken', { topic, error: errorName(error) }));
}

/**
 * **Works while I'm offline** (ADR 0072 §7): a member takes handed-out keys and withdrawals and
 * answers each; a provider notes the answers and sends what is unanswered when Circles start
 * and when a member comes online.
 */
function listenForHandouts(): void {
  onCircleSignal(SERVICE_KEYS_TOPIC, ({ circleKey, fromIdentity, payload }) => {
    const keys = parseServiceKeys(payload);
    if (!keys) return circlesHost().persistDebugLog('circles', 'shared service keys malformed', {});
    answer(circleKey, fromIdentity, () => getUsedServices().receiveKeys(circleKey, fromIdentity, keys), SERVICE_KEYS_TOPIC);
  });
  onCircleSignal(SERVICE_KEYS_WITHDRAWN_TOPIC, ({ circleKey, fromIdentity, payload }) => {
    const withdrawn = parseServiceKeysWithdrawn(payload);
    if (!withdrawn) return;
    answer(
      circleKey,
      fromIdentity,
      () => getUsedServices().receiveWithdrawn(circleKey, fromIdentity, withdrawn.service),
      SERVICE_KEYS_WITHDRAWN_TOPIC
    );
  });
  onCircleSignal(SERVICE_KEYS_ACK_TOPIC, ({ circleKey, fromIdentity, payload }) => {
    const ack = parseServiceKeysAck(payload);
    if (!ack) return;
    getSharedServices()
      .acknowledged(circleKey, fromIdentity, ack)
      .catch((error: unknown) => circlesHost().persistDebugLog('circles', 'shared service answer not kept', { error: errorName(error) }));
  });
  onCirclesReady(() => {
    wasOnline = onlineMembers();
    handOutTo(wasOnline);
  });
  onCirclesSnapshot(() => {
    const online = onlineMembers();
    handOutTo(new Set([...online].filter((member) => !wasOnline.has(member))));
    wasOnline = online;
  });
}

/** Tells the page when an offer appears, changes or goes, and keeps away mode in step. */
export function listenForServices(): void {
  onCircleRecord(SERVICES_APP, () => {
    changed();
    syncServiceAwayInBackground();
  });
  onCirclesReady(() => {
    // A new network process lists only the Circles this device still has.
    goneCircles.clear();
    syncServiceAwayInBackground();
  });
  listenForGoneCircles();
  listenForHandouts();
}

/** A connection check on a used service: whether a call through its route is taken. Never a key. */
export function checkUsedService(input: { circle: string; provider: string; service: string; level: ShareLevel }): Promise<UsedServiceCheck | null> {
  return getUsedServices().check(input.circle, input.provider, input.service, input.level);
}

/** The add-ons whose instances used services may register as. */
export function usedServiceKinds(): Promise<string[]> {
  return circlesSharing().usedServiceKinds();
}

/** Add-on `kind`'s instances as used services see them. */
export function usedServiceInstances(kind: string): Promise<RegisteredInstance[]> {
  return getUsedServices().instances(kind);
}

/**
 * Removes a stack instance by slug (`addon.sh disconnect`), for a registration no used service
 * owns any more. A slug the stack doesn't have counts as removed.
 */
export async function disconnectServiceInstance(kind: string, slug: string): Promise<void> {
  const registry = circlesSharing().usedServiceRegistry(kind);
  if (!registry) throw new Error('The agent stack folder could not be found.');
  await registry.unregister(slug);
}
