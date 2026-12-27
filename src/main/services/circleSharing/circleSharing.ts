/**
 * Boundary's side of Circles: the host functions Circles calls, and what it shares (which model,
 * the instances of any add-on whose manifest has a `share` block, the coding-folder rules and the
 * host bridge's guard). Circles reads these through its configuration point.
 *
 * Twenty keeps the path it had before ADR 0076: its own key runner (crmKeys.ts), which also reads
 * trees before v0.3.21, owner sign-ins kept by workspace slug, and its hosted workspaces' own keys.
 * Every other add-on is read from its `share` block: one with `share.listen` (Actual) is served
 * through listeners (listenerSharing.ts), one with `share.memberKeys` (Vikunja) gets keys per
 * member through the manifest's commands (memberKeys.ts), with an owner sign-in kept by service id
 * for an instance on another server.
 */
import os from 'node:os';
import { app } from 'electron';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { CodingGrantRefuseReason } from '../../../shared/types/codingFolders';
import { handle, handleResult, sendEvent } from '../../host/ipc';
import { getDebugLogPath, persistDebugLog } from '../../host/log';
import { stopUtilityProcess } from '../../host/processes';
import { encryptToBase64, isOsEncryptionAvailable, tryDecryptFromBase64 } from '../../host/storage';
import { broadcast, pickSavePath, showWindowNotification } from '../../host/windows';
import { runExclusive } from '../addons/addonLock';
import {
  connectEndpointInstance,
  disconnectInstance,
  listAddonInstances,
  readInstanceSecret,
  setInstanceTrust,
  SHARE_WRITE_BIND,
  shareForwardRules,
  shareHandsOut,
  type AddonInstance,
  type StackScripts,
} from '../addons/addonInstances';
import {
  checkOwnerLogin,
  createMemberKey,
  CrmKeyError,
  keyJsonLinesAvailable,
  ownerLoginTransport,
  revokeMemberKey,
  type KeyTarget,
} from '../addons/crmKeys';
import { ambiguousWorkspaceText } from '../addons/twentyWorkspaceIdentity';
import { endpointUsable, readShareableAddons, type ShareableAddon } from '../addons/addonShare';
import { catalogEntryOf } from '../addons/addonCatalog';
import * as addonKeys from '../addons/memberKeys';
import { getAssistantStackAccess } from '../assistant/stackAccess';
import {
  handoutUrl,
  LOCAL_TWENTY_SERVICE,
  parseServiceForward,
  serviceIdOf,
  serviceKindOf,
  twentyServiceId,
  twentySlugOf,
  type OwnerSignIn,
  type ShareLevel,
} from '@boundary/circles/shared';
import { resolveAssistantStackHome } from '../assistant/assistantPaths';
import { folderFacts, refuseCodingGrantReason } from '../assistant/coding/codingGrantRules';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { configureCircles, sharedServiceGrants, type CirclesSharing, type MemberKeys, type ServiceRegistry, type ServiceUpstream } from '@boundary/circles/main';
import { checkAgentRequest, readLimitedBody } from '../hostBridge/requestGuard';
import { getSlotLlmConnection } from '../onboarding/OpenAiOnboardingStore';
import { reloadHermesForAddons } from '../assistant/stackRecreate';
import { getStackEndpoints, getStackFiles } from '../stackHost/activeStack';
import { hasStackCapability, requireStackCapability } from '../stackHost/capabilities';
import { isRemoteStackLocation } from '../stackHost/stackHostLocation';
import { getActualService } from '../addons/actualRuntime';
import { readActualFlags } from '../addons/actualAddon';
import { createListenerSharing, type ListenerSharing } from './listenerSharing';
import { onInstanceAccessChanged } from '../addons/accessChanges';
import { hostedOwnerLogins } from './hostedOwnerLogins';
import { instanceUpstream } from './instanceUpstream';
import { errorName } from '../../../shared/utils/errorText';
import { hostNoun } from '../../../shared/hostRunLabel';

const THIS_HOST = hostNoun(process.platform === 'darwin');

export { instanceUpstream } from './instanceUpstream';

/** The stack's scripts, or null while no stack folder resolves. */
async function stackScripts(): Promise<StackScripts | null> {
  if (!tryResolveAssistantRoot().root) return null;
  const access = getAssistantStackAccess();
  return { runScript: (script, args, options) => access.runScript(script, args, options), env: await access.scriptEnv([]) };
}

/**
 * Actual's budgets, served through its listeners. A listener add-on needs a way to tell whether it
 * is on and to turn its listeners on; Actual is the only one with a runtime here, so another
 * add-on with `share.listen` isn't offered until it gets one.
 */
const actualListeners = createListenerSharing({
  addon: 'actual',
  setting: catalogEntryOf('actual')?.share?.listenersSetting ?? 'host_ports',
  title: 'Actual',
  noun: catalogEntryOf('actual')?.share?.noun ?? 'budget',
  stack: stackScripts,
  portUrl: (port) => getStackEndpoints().portUrl(port),
  addonOn: async () => (await readActualFlags(getStackFiles())).enabled,
  listenersOn: async () => (await readActualFlags(getStackFiles())).hostPorts,
  setListeners: (on) => getActualService().setHostPorts(on),
  exclusive: runExclusive,
  log: (message, data) => persistDebugLog('circles', message, data),
});

/** Boundary's listener runtimes by add-on id (ADR 0076): only Actual has one until CR 0053. */
const LISTENER_RUNTIMES: ReadonlyArray<readonly [string, ListenerSharing]> = [['actual', actualListeners]];

const listenerSharingOf = (addon: ShareableAddon): ListenerSharing | null =>
  addon.listens && addon.id === 'actual' ? actualListeners : null;

/** The add-ons this stack can share; none when the stack can't say. */
async function shareableAddons(stack: StackScripts): Promise<ShareableAddon[]> {
  try {
    return await readShareableAddons(stack, getStackFiles());
  } catch (error) {
    persistDebugLog('circles', 'shareable add-ons unreadable', { error: errorName(error) });
    return [];
  }
}

/** A service of an add-on other than Twenty, with the stack and the add-on's `share` block; null when it can't be shared. */
async function otherAddonService(service: string): Promise<{ stack: StackScripts; addon: ShareableAddon; slug: string } | null> {
  const named = serviceKindOf(service);
  if (!named || named.kind === 'twenty') return null;
  const stack = await stackScripts();
  if (!stack) return null;
  const addon = (await shareableAddons(stack)).find((candidate) => candidate.id === named.kind);
  return addon ? { stack, addon, slug: named.slug } : null;
}

/**
 * After the provider changes an instance's own access: an add-on served through listeners may
 * have stopped serving it read-write, so a write grant on it gets it readied again. Failures are
 * logged; the next grant change or sync readies it again.
 */
export async function addonAccessChanged(addon: string, slug: string): Promise<void> {
  try {
    const found = await otherAddonService(serviceIdOf(addon, slug));
    const listeners = found ? listenerSharingOf(found.addon) : null;
    if (!listeners) return;
    await listeners.accessChanged(slug, await sharedServiceGrants());
  } catch (error) {
    persistDebugLog('circles', 'readying after access change failed', { addon, slug, error: errorName(error) });
  }
}

/** The instance of `addon` a member-keys service names: one this Mac connected, with a URL. */
async function ownInstance(stack: StackScripts, addon: string, slug: string): Promise<AddonInstance | null> {
  try {
    const instance = (await listAddonInstances(stack, addon)).find((candidate) => candidate.slug === slug);
    return instance && !instance.endpoint && instance.url ? instance : null;
  } catch (error) {
    persistDebugLog('circles', 'add-on instances unreadable', { addon, error: errorName(error) });
    return null;
  }
}

/**
 * The catalog's owner sign-in fields for an add-on with member keys other than Twenty, or null for
 * one without (Actual). Read without the stack, so `ownerSignIn` and `mintsMemberKeys` stay
 * synchronous.
 */
function ownerFieldsOf(kind: string): readonly ['email' | 'username', 'password'] | null {
  return kind === 'twenty' ? null : (catalogEntryOf(kind)?.share?.ownerFields ?? null);
}

/**
 * Where a member-keys add-on's instance stands on member keys: null for the stack's own server
 * (`main`). One on another server is `required` until its owner's sign-in is kept: such an
 * add-on has no keys of its own to share with instead.
 */
function addonOwnerSignIn(service: string): OwnerSignIn {
  const named = serviceKindOf(service);
  if (!named || !ownerFieldsOf(named.kind) || named.slug === 'main') return null;
  const logins = hostedOwnerLogins();
  if (logins.has(service)) return logins.refused(service) ? 'refused' : 'saved';
  return 'required';
}

/**
 * Whether Boundary makes keys per member for a service: Twenty's rule (this Mac's Twenty, or a
 * kept owner sign-in), and always for another add-on with member keys, which shares no other way;
 * on another server its owner signs in first.
 */
function mintsMemberKeys(service: string): boolean {
  const named = serviceKindOf(service);
  if (!named) return false;
  if (named.kind === 'twenty') {
    const signIn = ownerSignIn(service);
    return service === LOCAL_TWENTY_SERVICE || signIn === 'saved' || signIn === 'refused';
  }
  return ownerFieldsOf(named.kind) !== null;
}

/** Where a member-keys add-on's command makes keys for a service; throws when a remote sign-in is missing. */
async function addonKeyTarget(service: string, kind: string, slug: string): Promise<addonKeys.MemberKeyTarget> {
  if (slug === 'main') return { slug };
  const noun = catalogEntryOf(kind)?.share?.noun ?? 'instance';
  if (!hostedOwnerLogins().has(service)) throw new Error(`Sign in to this ${noun} as its owner first.`);
  const owner = await hostedOwnerLogins().get(service);
  if (!owner) {
    hostedOwnerLogins().markRefused(service);
    throw new Error(`Sign in to this ${noun} as its owner again.`);
  }
  return { slug, owner, ownerField: ownerFieldsOf(kind)?.[0] ?? 'email' };
}

const isAddonLoginRefusal = (error: unknown): boolean =>
  error instanceof addonKeys.MemberKeyError && (error.reason === 'login_refused' || error.reason === 'no_access');

/** Runs `work` with a member-keys add-on's key target; a refused sign-in is marked so the row asks again. */
async function withAddonKeys<T>(
  service: string,
  work: (stack: StackScripts, addon: ShareableAddon, target: addonKeys.MemberKeyTarget) => Promise<T>
): Promise<T> {
  const named = serviceKindOf(service);
  if (!named || !ownerFieldsOf(named.kind)) throw new Error('That isn’t something this build shares with member keys.');
  const target = await addonKeyTarget(service, named.kind, named.slug);
  const stack = await stackScripts();
  if (!stack) throw new addonKeys.MemberKeyError('no_stack');
  const addon = (await shareableAddons(stack)).find((candidate) => candidate.id === named.kind && candidate.memberKeys);
  if (!addon) throw new Error('The agent stack no longer shares this add-on with member keys.');
  try {
    return await work(stack, addon, target);
  } catch (error) {
    if (target.owner && isAddonLoginRefusal(error)) hostedOwnerLogins().markRefused(service);
    throw error;
  }
}

async function requireStackScripts(): Promise<StackScripts> {
  const stack = await stackScripts();
  if (!stack) throw new CrmKeyError('no_stack');
  return stack;
}

/** Twenty's instances as the stack reports them; none when it can't say. */
async function twentyInstances(stack: StackScripts): Promise<AddonInstance[]> {
  try {
    return await listAddonInstances(stack, 'twenty');
  } catch (error) {
    persistDebugLog('circles', 'twenty instances unreadable', { error: errorName(error) });
    return [];
  }
}

/**
 * The instance a service id names, when it can be shared: this Mac's Twenty, or a workspace with
 * an MCP URL the stack reports. A workspace registered by endpoint is one a Circle shares with
 * this user and is never shared on.
 */
function shareableInstance(service: string, instances: AddonInstance[]): AddonInstance | null {
  const slug = twentySlugOf(service);
  const instance = slug === null ? undefined : instances.find((i) => i.slug === slug);
  if (!instance || instance.endpoint || !instance.url) return null;
  return instance;
}

async function serviceUpstream(service: string): Promise<ServiceUpstream | null> {
  if (serviceKindOf(service)?.kind !== 'twenty') {
    const found = await otherAddonService(service);
    if (!found) return null;
    const listeners = listenerSharingOf(found.addon);
    if (listeners) return listeners.upstream(found.slug);
    if (found.addon.listens) return null;
    const upstream = instanceUpstream(await ownInstance(found.stack, found.addon.id, found.slug), (port) => getStackEndpoints().portUrl(port));
    return upstream ? { ...upstream, forward: found.addon.forward } : null;
  }
  const stack = await stackScripts();
  if (!stack) return null;
  const instance = shareableInstance(service, await twentyInstances(stack));
  const upstream = instanceUpstream(instance, (port) => getStackEndpoints().portUrl(port));
  if (!upstream) return null;
  const forward = await twentyForward(stack);
  return forward ? { ...upstream, forward } : upstream;
}

/**
 * Twenty's `share.forward` (stack v0.3.20), which the gateway follows. Null when the stack can't
 * say or the rules don't check out; the gateway then uses `TWENTY_FORWARD`, the same rules.
 */
async function twentyForward(stack: StackScripts): Promise<ServiceUpstream['forward'] | null> {
  try {
    const rules = await shareForwardRules(stack, 'twenty');
    if (rules === null) return null;
    const forward = parseServiceForward(rules);
    if (!forward) persistDebugLog('circles', 'twenty forward rules invalid', {});
    return forward;
  } catch (error) {
    persistDebugLog('circles', 'twenty listing unreadable', { error: errorName(error) });
    return null;
  }
}

/** A hosted workspace's own keys, for a grant that uses them (ADR 0072 §3). */
async function instanceKeys(service: string): Promise<{ read?: string; write?: string } | null> {
  if (serviceKindOf(service)?.kind !== 'twenty') {
    // Another add-on with member keys never uses its instance's own keys (ADR 0076).
    const found = await otherAddonService(service);
    const listeners = found ? listenerSharingOf(found.addon) : null;
    return listeners && found ? listeners.keys(found.slug) : null;
  }
  if (service === LOCAL_TWENTY_SERVICE) return null;
  const stack = await stackScripts();
  if (!stack) return null;
  const instance = shareableInstance(service, await twentyInstances(stack));
  if (!instance) return null;
  const read = instance.levels.ro ? await readInstanceSecret(stack, 'twenty', instance.slug, 'ro') : null;
  const write = instance.levels.rw ? await readInstanceSecret(stack, 'twenty', instance.slug, 'rw') : null;
  return { ...(read ? { read } : {}), ...(write ? { write } : {}) };
}

const SIGN_IN_AGAIN_TEXT = 'Sign in to this workspace as its owner again.';

/** A hosted workspace's slug, or null for this Mac's Twenty and anything that isn't a workspace. */
function hostedSlug(service: string): string | null {
  const slug = twentySlugOf(service);
  return slug === null || service === LOCAL_TWENTY_SERVICE ? null : slug;
}

/** The refusals that mean the kept sign-in no longer works, so the provider must sign in again. */
const isLoginRefusal = (error: unknown): boolean =>
  error instanceof CrmKeyError && (error.reason === 'login_refused' || error.reason === 'no_permission');

/**
 * Where `crm.sh key` mints for a service: this Mac's Twenty, or a hosted workspace signed in to
 * with the owner's kept sign-in. Throws when a hosted one can't be reached that way.
 */
async function keyTarget(service: string): Promise<KeyTarget> {
  const slug = hostedSlug(service);
  if (slug === null) return { jsonLines: await keyJsonLinesAvailable(getStackFiles()) };
  const transport = await ownerLoginTransport(getStackFiles(), isRemoteStackLocation());
  const owner = await hostedOwnerLogins().get(slug);
  if (!owner) {
    hostedOwnerLogins().markRefused(slug);
    throw new Error(SIGN_IN_AGAIN_TEXT);
  }
  return { slug, owner, ...transport };
}

/** Runs `work` on a service's key target; a refused sign-in is marked so the row asks for it again. */
async function withKeyTarget<T>(service: string, work: (stack: StackScripts, target: KeyTarget) => Promise<T>): Promise<T> {
  const target = await keyTarget(service);
  const stack = await requireStackScripts();
  try {
    return await work(stack, target);
  } catch (error) {
    if (target.slug && isLoginRefusal(error)) hostedOwnerLogins().markRefused(target.slug);
    throw error;
  }
}

/**
 * Mints the keys for one grant through `crm.sh key create` (CR 0025 R1, R3): on this Mac's
 * Twenty, or in a hosted workspace with its owner's kept sign-in. A `write` grant gets a read key
 * too, so unattended runs keep one (spec decision 3). If the write key fails, the read key is
 * revoked before the error is thrown.
 */
async function mintKeys(service: string, name: string, level: ShareLevel): Promise<MemberKeys> {
  if (serviceKindOf(service)?.kind !== 'twenty') {
    return withAddonKeys(service, async (stack, addon, target) => {
      const read = await addonKeys.createMemberKey(stack, addon, { ...target, name, access: 'read' });
      if (level === 'read') return { read };
      try {
        return { read, write: await addonKeys.createMemberKey(stack, addon, { ...target, name, access: 'write' }) };
      } catch (error) {
        await addonKeys.revokeMemberKey(stack, addon, { ...target, id: read.id }).catch((): void => undefined);
        throw error;
      }
    });
  }
  return withKeyTarget(service, async (stack, target) => {
    const read = await createMemberKey(stack, { ...target, name, access: 'read' });
    if (level === 'read') return { read };
    try {
      return { read, write: await createMemberKey(stack, { ...target, name, access: 'write' }) };
    } catch (error) {
      await revokeMemberKey(stack, { ...target, id: read.id }).catch((): void => undefined);
      throw error;
    }
  });
}

/** Revokes keys minted in a service by id. A key Twenty no longer has counts as revoked. */
async function revokeKeys(service: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  if (serviceKindOf(service)?.kind !== 'twenty') {
    await withAddonKeys(service, async (stack, addon, target) => {
      for (const id of ids) {
        try {
          await addonKeys.revokeMemberKey(stack, addon, { ...target, id });
        } catch (error) {
          if (!(error instanceof addonKeys.MemberKeyError && error.reason === 'not_found')) throw error;
        }
      }
    });
    return;
  }
  await withKeyTarget(service, async (stack, target) => {
    for (const id of ids) {
      try {
        await revokeMemberKey(stack, { ...target, id });
      } catch (error) {
        if (!(error instanceof CrmKeyError && error.reason === 'not_found')) throw error;
      }
    }
  });
}

/**
 * Where a hosted workspace stands on member keys, wherever the stack runs. A stack on another
 * computer that predates CR 0025 R4 refuses the sign-in when it is used, with
 * `REMOTE_OWNER_LOGIN_TEXT`, so the provider sees why.
 */
function ownerSignIn(service: string): OwnerSignIn {
  if (serviceKindOf(service)?.kind !== 'twenty') return addonOwnerSignIn(service);
  const slug = hostedSlug(service);
  if (slug === null) return null;
  const logins = hostedOwnerLogins();
  if (logins.has(slug)) return logins.refused(slug) ? 'refused' : 'saved';
  return 'askable';
}

/**
 * Checks a hosted workspace owner's sign-in with `crm.sh key list --slug` and keeps it. Throws
 * the check's sentence when Twenty refuses it; nothing is kept then.
 */
async function setOwnerLogin(service: string, login: { email: string; password: string }): Promise<void> {
  if (serviceKindOf(service)?.kind !== 'twenty') return setAddonOwnerLogin(service, login);
  const slug = hostedSlug(service);
  if (slug === null) throw new Error('That isn’t a hosted workspace.');
  const transport = await ownerLoginTransport(getStackFiles(), isRemoteStackLocation());
  const stack = await requireStackScripts();
  if (!shareableInstance(service, await twentyInstances(stack))) throw new Error(`That workspace isn’t connected on ${THIS_HOST} any more.`);
  try {
    await checkOwnerLogin(stack, { slug, owner: login, ...transport });
  } catch (error) {
    if (error instanceof CrmKeyError && error.reason === 'ambiguous_workspace') throw new Error(ambiguousWorkspaceText(slug), { cause: error });
    throw error;
  }
  await hostedOwnerLogins().save(slug, login);
  persistDebugLog('circles', 'hosted owner sign-in saved', { service });
}

/**
 * Checks the owner's sign-in for an instance of a member-keys add-on on another server by listing
 * keys there, and keeps it under the service id. Throws the check's sentence; nothing is kept then.
 */
async function setAddonOwnerLogin(service: string, login: { email: string; password: string }): Promise<void> {
  if (addonOwnerSignIn(service) === null) throw new Error('That isn’t on another server.');
  const named = serviceKindOf(service)!;
  const stack = await stackScripts();
  if (!stack) throw new addonKeys.MemberKeyError('no_stack');
  const addon = (await shareableAddons(stack)).find((candidate) => candidate.id === named.kind && candidate.memberKeys);
  if (!addon || !(await ownInstance(stack, named.kind, named.slug))) throw new Error(`That isn’t connected on ${THIS_HOST} any more.`);
  try {
    await addonKeys.checkMemberOwnerLogin(stack, addon, { slug: named.slug, owner: login, ownerField: ownerFieldsOf(named.kind)?.[0] ?? 'email' });
  } catch (error) {
    if (isAddonLoginRefusal(error)) hostedOwnerLogins().markRefused(service);
    throw error;
  }
  await hostedOwnerLogins().save(service, login);
  persistDebugLog('circles', 'hosted owner sign-in saved', { service });
}

/** Whether Twenty's manifest lets members hold their own keys; false when the stack can't say. */
async function twentyHandsOut(stack: StackScripts): Promise<boolean> {
  try {
    return await shareHandsOut(stack, 'twenty');
  } catch (error) {
    persistDebugLog('circles', 'twenty listing unreadable', { error: errorName(error) });
    return false;
  }
}

/**
 * Where members reach a hosted workspace with keys handed to them (ADR 0072 §7): its MCP URL,
 * when Twenty's manifest has `share.handout`, Boundary mints member keys there (a kept owner
 * sign-in), and the URL is a public `https` one a member's agent can reach. Null otherwise.
 */
async function handout(service: string): Promise<{ url: string } | null> {
  if (serviceKindOf(service)?.kind !== 'twenty') {
    if (!mintsMemberKeys(service) || addonOwnerSignIn(service) === 'refused') return null;
    const found = await otherAddonService(service);
    if (!found?.addon.handout || !found.addon.memberKeys) return null;
    const url = handoutUrl((await ownInstance(found.stack, found.addon.id, found.slug))?.url);
    return url ? { url } : null;
  }
  const slug = hostedSlug(service);
  if (slug === null || ownerSignIn(service) !== 'saved') return null;
  const stack = await stackScripts();
  if (!stack || !(await twentyHandsOut(stack))) return null;
  const url = handoutUrl(shareableInstance(service, await twentyInstances(stack))?.url);
  return url ? { url } : null;
}

/** Forgets a hosted workspace's kept sign-in once it is shared nowhere. */
async function unshared(service: string): Promise<void> {
  if (serviceKindOf(service)?.kind !== 'twenty') {
    if (!hostedOwnerLogins().has(service)) return;
    hostedOwnerLogins().remove(service);
    persistDebugLog('circles', 'hosted owner sign-in removed', { service, why: 'unshared' });
    return;
  }
  const slug = hostedSlug(service);
  if (slug === null || !hostedOwnerLogins().has(slug)) return;
  hostedOwnerLogins().remove(slug);
  persistDebugLog('circles', 'hosted owner sign-in removed', { service, why: 'unshared' });
}

/**
 * Forgets the kept sign-ins of workspaces the stack no longer has. Only on a list the stack
 * gave: a failed read forgets nothing.
 */
function forgetDisconnected(instances: AddonInstance[]): void {
  const logins = hostedOwnerLogins();
  for (const slug of logins.slugs()) {
    // Other add-ons' sign-ins are kept by service id, `<add-on>.<slug>`; a slug has no dot.
    if (slug.includes('.')) continue;
    if (instances.some((instance) => instance.slug === slug && !instance.endpoint)) continue;
    logins.remove(slug);
    persistDebugLog('circles', 'hosted owner sign-in removed', { service: twentyServiceId(slug), why: 'disconnected' });
  }
}

/**
 * What this Mac can share: its own Twenty, each hosted workspace the stack reports an MCP URL for
 * that isn't one a Circle shares with this user, then each other add-on's instances in the stack's
 * order.
 */
async function shareable(): Promise<Array<{ service: string; name: string; handout?: boolean }>> {
  const stack = await stackScripts();
  if (!stack) return [{ service: LOCAL_TWENTY_SERVICE, name: 'Twenty' }];
  const others: Array<{ service: string; name: string; handout?: boolean }> = [];
  for (const addon of await shareableAddons(stack)) {
    if (addon.id === 'twenty') continue;
    const listeners = listenerSharingOf(addon);
    if (listeners) others.push(...(await listeners.shareable()));
    else if (addon.memberKeys && ownerFieldsOf(addon.id)) others.push(...(await memberKeyInstances(stack, addon)));
  }
  return [...(await shareableWorkspaces(stack)), ...others];
}

/**
 * The instances of a member-keys add-on: the stack's own server, and each on another server, whose
 * owner signs in before it is shared. Members hold their own keys only once Boundary can make them.
 * Forgets kept sign-ins of instances the stack no longer has, on a list it gave.
 */
async function memberKeyInstances(stack: StackScripts, addon: ShareableAddon): Promise<Array<{ service: string; name: string; handout: boolean }>> {
  let instances: AddonInstance[];
  try {
    instances = await listAddonInstances(stack, addon.id);
  } catch (error) {
    persistDebugLog('circles', 'add-on instances unreadable', { addon: addon.id, error: errorName(error) });
    return [];
  }
  const logins = hostedOwnerLogins();
  for (const key of logins.slugs()) {
    const named = serviceKindOf(key);
    if (named?.kind !== addon.id || instances.some((i) => i.slug === named.slug && !i.endpoint)) continue;
    logins.remove(key);
    persistDebugLog('circles', 'hosted owner sign-in removed', { service: key, why: 'disconnected' });
  }
  const title = catalogEntryOf(addon.id)?.name ?? addon.id;
  return instances
    .filter((instance) => !instance.endpoint && instance.url)
    .map((instance) => ({ instance, service: serviceIdOf(addon.id, instance.slug) }))
    .map(({ instance, service }) => {
      const signIn = addonOwnerSignIn(service);
      return {
        service,
        name: `${title} (${instance.slug})`,
        handout: addon.handout && (signIn === null || signIn === 'saved') && handoutUrl(instance.url) !== null,
      };
    });
}

/** This Mac's Twenty and its hosted workspaces; this Mac's Twenty alone when the stack can't say. */
async function shareableWorkspaces(stack: StackScripts): Promise<Array<{ service: string; name: string; handout?: boolean }>> {
  const local = { service: LOCAL_TWENTY_SERVICE, name: 'Twenty' };
  let instances: AddonInstance[];
  try {
    instances = await listAddonInstances(stack, 'twenty');
    forgetDisconnected(instances);
  } catch (error) {
    persistDebugLog('circles', 'twenty instances unreadable', { error: errorName(error) });
    return [local];
  }
  const hosted = instances
    .filter((instance) => instance.slug !== 'main')
    .map((instance) => twentyServiceId(instance.slug))
    .filter((service) => shareableInstance(service, instances));
  // Read only when some hosted workspace has member keys: it runs `addon.sh list`.
  const handsOut = hosted.some((service) => ownerSignIn(service) === 'saved') && (await twentyHandsOut(stack));
  return [
    local,
    ...hosted.map((service) => ({
      service,
      name: `Twenty (${twentySlugOf(service)})`,
      handout: handsOut && handoutUrl(shareableInstance(service, instances)?.url) !== null,
    })),
  ];
}

/**
 * The stack's instances of add-on `kind`, for services used from a Circle (CR 0044 R3, R4; ADR
 * 0076): each registers by endpoint with `addon.sh connect --endpoint`, which reloads Hermes, and
 * works while this Mac's own instance of the add-on is off. A write registration of any add-on
 * but Twenty binds the profiles an owner's instance gets at `rw`; Twenty registers as it did
 * before. An add-on the stack doesn't share, or can't register by endpoint, is refused before
 * anything changes; a failed add-on list rejects with its own error. Null while no stack folder
 * resolves.
 */
function usedServiceRegistry(kind = 'twenty'): ServiceRegistry | null {
  if (!tryResolveAssistantRoot().root) return null;
  const refuse = (): never => {
    throw new Error(`Using a shared ${catalogEntryOf(kind)?.share?.noun ?? 'service'} needs a newer agent stack.`);
  };
  return {
    list: async () => (await listAddonInstances(await requireStackScripts(), kind)).map(({ slug, endpoint, access, trust }) => ({ slug, endpoint, access, trust })),
    register: async (slug, endpoint, values, replace) => {
      const stack = await requireStackScripts();
      if (kind === 'twenty') return connectEndpointInstance(stack, kind, slug, endpoint, values, replace);
      const addon = (await readShareableAddons(stack, getStackFiles())).find((candidate) => candidate.id === kind);
      if (!addon || !(await endpointUsable(getStackFiles(), addon))) refuse();
      const credentials = values.access === 'write' ? { ...values, bind: SHARE_WRITE_BIND } : values;
      return connectEndpointInstance(stack, kind, slug, endpoint, credentials, replace);
    },
    unregister: async (slug) => disconnectInstance(await requireStackScripts(), kind, slug),
    setTrust: async (slug, trust) => setInstanceTrust(await requireStackScripts(), kind, slug, trust),
    reload: async () => {
      const result = await reloadHermesForAddons();
      if (!result.success) throw new Error(result.error ?? 'Hermes couldn’t be reloaded.');
    },
  };
}

/** The add-ons whose endpoint instances used services may own: Twenty, and each the stack shares. */
async function usedServiceKinds(): Promise<string[]> {
  const stack = await stackScripts();
  const ids = stack ? (await shareableAddons(stack)).map((addon) => addon.id) : [];
  return ['twenty', ...ids.filter((id) => id !== 'twenty')];
}

/** Each shareable add-on's agent entry name, such as `budget-{slug}`; Twenty's when the stack can't say. */
async function entryNames(): Promise<Record<string, string>> {
  const stack = await stackScripts();
  const addons = stack ? await shareableAddons(stack) : [];
  return { twenty: 'crm-{slug}', ...Object.fromEntries(addons.map((addon) => [addon.id, addon.entryName])) };
}

/** Why a folder can't be shared with a Circle, worded for the person sharing it. */
function refuseMessage(reason: CodingGrantRefuseReason | null): string | null {
  switch (reason) {
    case null:
    case 'missing':
      return null;
    case 'not-absolute':
      return 'Choose a folder by its full path.';
    case 'unsupported-characters':
      return 'Folder paths with a colon or a line break can’t be shared. Rename the folder and try again.';
    case 'root':
      return 'The whole disk can’t be shared. Choose a folder.';
    case 'home':
      return 'Your home folder is too broad to share. Choose a folder inside it.';
    case 'home-ancestor':
      return 'That folder contains your home folder. Choose a folder inside it.';
    case 'system':
      return 'System and Library folders can’t be shared.';
    case 'boundary-data':
    case 'contains-boundary-data':
      return `That folder holds ${APP_NAME}’s own data, which stays on ${THIS_HOST}.`;
  }
}

export function boundaryCircleSharing(): CirclesSharing {
  return {
    localModel: () => getSlotLlmConnection('local'),
    services: {
      mintKeys,
      revokeKeys,
      upstreamFor: serviceUpstream,
      instanceKeys,
      prepare: async (service, levels) => {
        if (serviceKindOf(service)?.kind === 'twenty') return;
        const found = await otherAddonService(service);
        const listeners = found ? listenerSharingOf(found.addon) : null;
        if (listeners && found) await listeners.prepare(found.slug, levels);
      },
      afterChange: async (changed, grants) => {
        // An empty list is a sync's tidy-up, which also finishes a follow-up that failed before.
        const kinds = new Set(changed.map((service) => serviceKindOf(service)?.kind));
        if (changed.length > 0 && [...kinds].every((kind) => kind === 'twenty')) return;
        if (!(await stackScripts())) return;
        // Not read from the stack's add-on list, so a failed read never leaves listeners open. Each
        // runtime returns early while its add-on holds no grant and its listeners are off.
        for (const [id, listeners] of LISTENER_RUNTIMES) {
          if (changed.length === 0 || kinds.has(id)) await listeners.afterChange(grants);
        }
      },
      mintsMemberKeys,
      entryNames,
      addonName: (kind) => (kind === 'twenty' ? 'Twenty' : (catalogEntryOf(kind)?.name ?? null)),
      ownerField: (kind) => (kind === 'twenty' ? 'email' : (catalogEntryOf(kind)?.share?.ownerFields?.[0] ?? null)),
      shareable,
      handout,
      ownerSignIn,
      setOwnerLogin,
      unshared,
    },
    usedServiceRegistry,
    usedServiceKinds,
    exclusive: runExclusive,
    hasHostCallbacks: () => hasStackCapability('hostCallbacks'),
    requireHostCallbacks: () => requireStackCapability('hostCallbacks'),
    folders: {
      // The coding-folder rules (ADR 0028 §5), with the same home and Boundary data folders.
      refuseMessage: (hostPath) =>
        refuseMessage(
          refuseCodingGrantReason(hostPath, {
            home: os.homedir(),
            boundaryDataPaths: [app.getPath('userData'), resolveAssistantStackHome()],
          })
        ),
      facts: folderFacts,
    },
    agentGuard: { check: checkAgentRequest, readBody: readLimitedBody },
  };
}

let stopAccessChanges: (() => void) | null = null;

/** Gives Circles the app it runs in. Call before anything else in Circles runs. */
export function configureCircleSharing(): void {
  stopAccessChanges?.();
  stopAccessChanges = onInstanceAccessChanged(addonAccessChanged);
  configureCircles({
    appName: APP_NAME,
    handle,
    handleResult,
    sendEvent,
    broadcast,
    persistDebugLog,
    getDebugLogPath,
    showWindowNotification,
    pickSavePath,
    isOsEncryptionAvailable,
    encryptToBase64,
    tryDecryptFromBase64,
    stopUtilityProcess,
    sharing: boundaryCircleSharing(),
  });
}
