/**
 * What Twenty's page shows of shared services (ADR 0048 §6, §8; ADR 0072): the Circles this user
 * shares each of their Twenty workspaces with and each member's access, and the workspaces others
 * share with them. Built
 * from the Circles' `services` records, the provider's grants and the used-services list; never
 * carries a key or a token.
 */
import { localDay } from '../shared/utils';
import {
  LOCAL_TWENTY_SERVICE,
  parseServiceOffer,
  serviceCredential,
  SERVICES_APP,
  twentySlugOf,
  usedToday,
  type OfferedService,
  type ServiceOfferRecord,
  type ServiceShareInput,
  type SharedServicesView,
  type ShareLevel,
  type SharingCircle,
} from '../shared';
import { setAwayBlocker } from './awayMode';
import {
  getCircleRecords,
  getCirclesState,
  getSharedServices,
  onCircleRecord,
  onCirclesReady,
  unwrapCirclesResult,
} from './circlesService';
import { getServedServiceUsage } from './circlesStore';
import { errorName } from './gatewayCommon';
import type { CircleRecordEntry } from './networkMessages';
import { getUsedServices } from './usedServicesRuntime';
import { circlesHost, circlesSharing, type ShareableService } from './circlesHost';

const LOCAL_ONLY: ShareableService[] = [{ service: LOCAL_TWENTY_SERVICE, name: 'Twenty' }];

/** The workspaces this Mac can share now; this Mac's Twenty when the rest can't be read. */
const shareable = (): Promise<ShareableService[]> => circlesSharing().services.shareable().catch(() => LOCAL_ONLY);

async function offersIn(circle: string): Promise<CircleRecordEntry[]> {
  const { records } = await unwrapCirclesResult(getCircleRecords(circle, SERVICES_APP));
  return records.filter((record) => record.scope === 'member' && record.identity && parseServiceOffer(record.value));
}

export async function servicesView(): Promise<SharedServicesView> {
  const state = getCirclesState();
  if (state.status !== 'running') return { sharing: [], offered: [] };
  const me = state.snapshot.identity;
  const used = await getUsedServices().list();
  const served = getServedServiceUsage();
  const today = localDay(new Date());
  const services = await shareable();
  const sharing: SharingCircle[] = [];
  const offered: OfferedService[] = [];

  for (const circle of state.snapshot.circles) {
    const others = circle.members.filter((member) => !member.isMe);
    let records: CircleRecordEntry[] = [];
    try {
      records = await offersIn(circle.key);
    } catch (error) {
      circlesHost().persistDebugLog('circles', 'services records unread', { circle: circle.key.slice(0, 8), error: errorName(error) });
    }
    const mine = records.filter((record) => record.identity === me && twentySlugOf(record.key) !== null);
    // A workspace still offered after it was disconnected stays listed, so it can be stopped.
    const ids = new Set([...services.map((s) => s.service), ...mine.map((record) => record.key)]);
    for (const service of ids) {
      const record = mine.find((candidate) => candidate.key === service);
      const offer = record ? parseServiceOffer(record.value) : null;
      const levels = offer ? await getSharedServices().levels(circle.key, service) : [];
      sharing.push({
        service,
        credential: serviceCredential(service),
        circle: circle.key,
        circleName: circle.name,
        offer: offer ? { levels: offer.levels, away: offer.away, available: offer.available } : null,
        members: others.map((member) => ({
          identity: member.identity,
          name: member.name,
          level: levels.find((grant) => grant.identity === member.identity)?.level ?? null,
          callsToday: usedToday(served, member.identity, today).requests,
        })),
      });
    }

    for (const record of records) {
      if (record.identity === me) continue;
      const theirs = parseServiceOffer(record.value)!;
      const provider = circle.members.find((member) => member.identity === record.identity);
      if (!provider) continue;
      const use = used.find((entry) => entry.circle === circle.key && entry.provider === provider.identity && entry.service === record.key);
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
      });
    }
  }
  return { sharing, offered };
}

/** Keeps the Mac awake while any of this user's service offers asks for it (ADR 0048 §8). */
async function syncServiceAway(): Promise<void> {
  const state = getCirclesState();
  if (state.status !== 'running') return setAwayBlocker(false, 'services');
  const me = state.snapshot.identity;
  let away = false;
  for (const circle of state.snapshot.circles) {
    const records = await offersIn(circle.key).catch((): CircleRecordEntry[] => []);
    away ||= records.some((record) => {
      const offer = record.identity === me ? parseServiceOffer(record.value) : null;
      return Boolean(offer?.away && offer.available);
    });
  }
  setAwayBlocker(away, 'services');
}

const changed = (): void => circlesHost().broadcast('circles:services-changed');

/**
 * Share one of this Mac's Twenty workspaces in one Circle, or change how: publishes the offer,
 * then gives each member the level asked for, or takes their access away. A level above what the
 * offer allows is lowered to it.
 */
export async function shareService(input: ServiceShareInput): Promise<void> {
  const shared = getSharedServices();
  const state = getCirclesState();
  const service = input.service ?? LOCAL_TWENTY_SERVICE;
  const circle = state.snapshot.circles.find((candidate) => candidate.key === input.circle);
  if (!circle) throw new Error('That Circle isn’t on this Mac.');
  const workspace = (await shareable()).find((candidate) => candidate.service === service);
  if (!workspace) throw new Error('That workspace isn’t connected on this Mac any more.');
  const levels: ShareLevel[] = input.write ? ['read', 'write'] : ['read'];
  const offer: ServiceOfferRecord = { kind: 'twenty', name: workspace.name, levels, available: true, away: input.away };
  await shared.offer(circle.key, service, offer);
  for (const member of circle.members) {
    if (member.isMe || !(member.identity in input.members)) continue;
    // Each grant waits for the one before; someone removed meanwhile gets nothing.
    const still = getCirclesState().snapshot.circles.find((candidate) => candidate.key === circle.key);
    if (!still?.members.some((current) => current.identity === member.identity)) continue;
    const asked = input.members[member.identity];
    if (asked === null || asked === undefined) {
      await shared.revoke(circle.key, service, member.identity);
      continue;
    }
    await shared.grant({
      circle: circle.key,
      service,
      identity: member.identity,
      memberName: member.name,
      circleName: circle.name,
      level: asked === 'write' && input.write ? 'write' : 'read',
    });
  }
  await syncServiceAway();
  changed();
}

/** Stop sharing a workspace in a Circle; every member's access goes, and member keys are revoked. */
export async function stopSharingService(circle: string, service = LOCAL_TWENTY_SERVICE): Promise<void> {
  if (twentySlugOf(service) === null) throw new Error('That isn’t a workspace this build shares.');
  await getSharedServices().withdraw(circle, service);
  await syncServiceAway();
  changed();
}

/** **Use in my agent** on. */
export async function useService(input: { circle: string; provider: string; service: string; access: ShareLevel }): Promise<{ slug: string }> {
  // The workspace calls a listener on this machine, which the stack's containers must reach.
  circlesSharing().requireHostCallbacks();
  const circle = getCirclesState().snapshot.circles.find((candidate) => candidate.key === input.circle);
  const provider = circle?.members.find((member) => member.identity === input.provider);
  if (!circle || !provider) throw new Error('That person or Circle isn’t on this Mac any more.');
  const result = await getUsedServices().use({
    circle: circle.key,
    provider: provider.identity,
    service: input.service,
    providerName: provider.name,
    circleName: circle.name,
    access: input.access,
  });
  changed();
  return result;
}

/** **Use in my agent** off. */
export async function stopUsingService(input: { circle: string; provider: string; service: string }): Promise<void> {
  await getUsedServices().stopUsing(input.circle, input.provider, input.service);
  changed();
}

/** Tells the page when an offer appears, changes or goes, and keeps away mode in step. */
export function listenForServices(): void {
  onCircleRecord(SERVICES_APP, () => {
    changed();
    void syncServiceAway().catch((): void => undefined);
  });
  onCirclesReady(() => void syncServiceAway().catch((): void => undefined));
}
