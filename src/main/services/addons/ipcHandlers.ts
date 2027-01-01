import { registerStackTokenSources } from './stackTokenSourcesRuntime';
import { shell } from 'electron';
import type {
  AddonId,
  AddonListing,
  TwentyAccess,
  TwentyConnectInput,
} from '../../../shared/types/addons';
import { isUpdatableAddonId, type UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { handle, handleResult } from '../../ipc';
import { persistDebugLog } from '../../persistDebugLog';
import { broadcast } from '../windows';
import { getLocalStackPaths, reloadHermesForAddons } from '../assistant/AssistantStackService';
import { getStackEndpoints, getStackFiles, stackFilesAt } from '../stackHost/activeStack';
import type { StackFiles } from '../stackHost/types';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { isLocalAssistantStackMode } from '../assistant/localStackMode';
import { runningWork } from '../runningWork';
import type { AddonUpdateInput } from './addonUpdate';
import { ADDON_ENTRIES, availableAddons, TWENTY_ENTRY } from './addonCatalog';
import { installedAddonsAt } from './addonComposeState';
import { checkAddonFit } from './addonFitCheck';
import { installedAddonVersion, isNewerImage } from './addonImages';
import { currentOffer, type AddonOffer } from './addonOffers';
import { getAddonInstaller } from './addonRouter';
import { readAddonVersions } from './addonVersionStore';
import { installedStackVersion } from '../assistant/provisionSovereignStack';
import { runExclusive } from './addonLock';
import { applyPendingChanges, onPendingChanges, pendingChanges } from './pendingRestart';
import { copyOwnerPassword, twentyLoginLink } from './twentySignIn';
import { readAddonPort } from './addonPort';
import { electronSecretClipboard } from './secretClipboard';
import { copyLightragWebuiPassword } from './lightragSignIn';
import { getTwentyService } from './twentyService';
import { ADDON_SLUG } from '../../../shared/utils/slug';
import { actualConnectInput, actualServerInput } from './actualAddon';
import { probeActualSignIn } from './actualSignInMethod';
import { actualOpenTarget, copyActualServerPassword, getActualService } from './actualRuntime';
import { instanceAccessChanged } from './accessChanges';
import { bitwardenConnectInput } from './bitwardenAddon';
import { getBitwardenService, registerBitwardenStackHooks } from './bitwardenRuntime';
import { isEmailSlug } from '../../../shared/emailAccount';
import { emailAccountInput, emailSettingsInput } from './emailAddon';
import { getEmailService } from './emailRuntime';
import {
  copyVikunjaPassword,
  readVikunjaInstances,
  vikunjaAccount,
  vikunjaDataLeft,
  vikunjaInstancesSupported,
  vikunjaRemoteOnly,
} from './vikunjaAddon';
import { getVikunjaInstanceDeps, getVikunjaService, registerVikunjaStackHooks } from './vikunjaRuntime';
import { connectVikunjaInstance, disconnectVikunjaInstance, vikunjaConnectInput, vikunjaOpenTarget } from './vikunjaInstances';
import { vikunjaStoreView } from '../../../shared/vikunjaStores';
import { readAliasAccounts } from './emailAliasAddon';
import { aliasConnectInput, changeAlias, connectAliasAccount, disconnectAliasAccount, listAliases } from './emailAliases';
import { getAliasDeps } from './emailAliasRuntime';
import { readAddonEntryName } from './addonShare';
import { n8nDataLeft } from './n8nData';
import { runPlainOnStack } from './stackScripts';
import type { IpcResult } from '../../../shared/ipc/result';
import { errorText } from '../../../shared/utils/errorText';
import { getAddonRuns } from './addonRuns';
import { registerRunHost } from '../runs/runHosts';
import { THIS_HOST } from '../../thisHost';
import { recordOf } from '../../../shared/utils/isRecord';

/**
 * Logs each listing with metadata only (root, mode, ids, timing), so a missing Add-ons section
 * can be traced to an unresolved root, an empty catalog, a failure, or no call at all.
 */
async function listAddons(): Promise<AddonListing[]> {
  const startedAt = Date.now();
  const { root, error: rootError } = tryResolveAssistantRoot();
  const localStack = isLocalAssistantStackMode();
  const log = (message: string, data: Record<string, unknown>) =>
    persistDebugLog('addons', message, { root, localStack, ms: Date.now() - startedAt, ...data });
  if (!root) {
    log('list: no stack root', { error: rootError ?? null });
    return [];
  }
  try {
    const listings = await readListings(root, localStack);
    log('list', {
      ids: listings.map((l) => l.entry.id),
      installed: listings.filter((l) => l.installed).map((l) => l.entry.id),
    });
    const offers = listings.flatMap(({ entry, offer }) => (offer ? [`${entry.id} ${offer.version}`] : []));
    if (offers.length > 0) persistDebugLog('addons', 'updates offered', { offers });
    return listings;
  } catch (error) {
    log('list failed', { error: errorText(error) });
    throw error;
  }
}

type ListedUpdates = Pick<AddonListing, 'offer' | 'updateUndone'>;
const NO_UPDATES: ListedUpdates = { offer: null, updateUndone: null };

/** The version on offer, and the one that failed here last while main can still start it again. */
async function updatesFor(root: string, id: UpdatableAddonId): Promise<{ offer: AddonOffer | null; failed: AddonOffer | null }> {
  const failedRef = readAddonVersions(root).failed.findLast((failure) => failure.id === id)?.ref;
  const [offer, failed] = await Promise.all([currentOffer(id), failedRef === undefined ? null : currentOffer(id, failedRef)]);
  return { offer, failed };
}

/** An installed add-on's offer and undone update. A failure to read them is logged, and lists neither. */
async function listedUpdates(root: string, id: UpdatableAddonId): Promise<ListedUpdates> {
  try {
    const { offer, failed } = await updatesFor(root, id);
    // A newer version on offer replaces the one that failed.
    const undone = failed && !(offer && isNewerImage(offer.ref, failed.ref)) ? failed : null;
    return {
      offer: offer && { version: offer.version, summary: offer.summary, notes: offer.notes },
      updateUndone: undone && { version: undone.version },
    };
  } catch (error) {
    persistDebugLog('addons', 'offers not read', { id, error: errorText(error).slice(0, 300) });
    return NO_UPDATES;
  }
}

export async function readListings(root: string, localStack: boolean): Promise<AddonListing[]> {
  // Actual and Bitwarden record themselves in the stack's .env, not Boundary's store.
  const files = stackFilesAt(root);
  const installed = await installedAddonsAt(root, files);
  // The installer refuses removal in local stack mode, so the page offers it only outside it.
  const canRemoveData = !localStack;
  return Promise.all(
    (await availableAddons(files)).map(async (entry) => {
      // The installer's check uses the same function, so Try again sees the same fit.
      const on = installed.includes(entry.id);
      const updatable = !localStack && isUpdatableAddonId(entry.id);
      const [{ fit, facts, leftover, stopped }, version, updates] = await Promise.all([
        checkAddonFit(entry, { installed }),
        installedAddonVersion(files, entry.id),
        updatable && on ? listedUpdates(root, entry.id as UpdatableAddonId) : NO_UPDATES,
      ]);
      const dataLeft =
        entry.id === 'vikunja'
          ? {
              dataLeft: await vikunjaDataLeft(files, root),
              remoteOnly: await vikunjaRemoteOnly(files),
              listStores: await vikunjaInstancesSupported(files),
            }
          : entry.id === 'email-alias' && !installed.includes('email-alias')
            ? { dataLeft: (await readAliasAccounts(files)).length > 0 }
            : // A local stack's data is its own; there is no Remove there anyway.
              entry.id === 'n8n' && !localStack && !installed.includes('n8n')
              ? { dataLeft: await n8nDataLeft(files) }
              : {};
      return { entry, version, installed: on, updatable, ...updates, canRemoveData, leftover, stopped, ...dataLeft, fit, facts };
    })
  );
}

/** Rejects an id the active stack has no add-on for, before the installer sees it. */
async function knownId(id: unknown): Promise<AddonId> {
  const { root } = tryResolveAssistantRoot();
  if (root && (await availableAddons(stackFilesAt(root))).some((entry) => entry.id === id)) return id as AddonId;
  throw new Error(`This stack has no add-on called ${String(id)}.`);
}

/**
 * The update run's input for the version on offer, or for `retry`, the version to try again. That
 * one failed here and isn't offered any more, or was undone before its containers were judged and
 * still is. The renderer names no image.
 */
async function updateInput(id: AddonId, retry: string | null): Promise<AddonUpdateInput> {
  const { root } = tryResolveAssistantRoot();
  const stack = installedStackVersion();
  if (root && stack !== null && isUpdatableAddonId(id)) {
    const { offer: offered, failed } = await updatesFor(root, id);
    const offer = retry === null ? offered : [offered, failed].find((candidate) => candidate?.version === retry);
    if (offer) {
      const from = await installedAddonVersion(stackFilesAt(root), id);
      return { addon: id, version: offer.version, key: offer.key, ref: offer.ref, stack, from };
    }
  }
  throw new Error(`There’s no update for ${ADDON_ENTRIES[id].name} now.`);
}

const OPEN_FAILED = 'Couldn’t open Twenty.';
const NO_OWNER_LOGIN = 'This stack has no saved Twenty owner login.';

/**
 * Opens Twenty in the system browser, signed in when it can. The link carries a login token, so
 * this opens it with `shell` directly rather than through `openHttpUrlExternally`, which logs
 * and returns Electron's error text, and that text can include the URL. The renderer gets a fixed
 * message on failure and the link never leaves main.
 */
async function openTwenty(): Promise<IpcResult<{ warning?: string }>> {
  const files = getStackFiles();
  const { url, signedIn, warning, reason } = await twentyLoginLink({
    // stdout is only the link and stderr names the owner, so neither is logged.
    runCrm: (args, { timeoutMs }) => runPlainOnStack('crm.sh', args, { timeoutMs }),
    port: await readAddonPort(files, TWENTY_ENTRY.port!),
    endpoints: getStackEndpoints(),
    files,
  });
  // Metadata only: never the link, its token or the password.
  const log = (opened: boolean) =>
    persistDebugLog('addons', 'twenty open', { signedIn, warning: reason ?? null, opened });
  try {
    const protocol = new URL(url).protocol;
    if (protocol !== 'http:' && protocol !== 'https:') {
      log(false);
      return { success: false, error: OPEN_FAILED };
    }
    await shell.openExternal(url);
  } catch {
    log(false);
    return { success: false, error: OPEN_FAILED };
  }
  log(true);
  return warning ? { success: true, warning } : { success: true };
}

function removeOptions(opts: unknown): { deleteImages: boolean } {
  const deleteImages = (opts as { deleteImages?: unknown } | null)?.deleteImages;
  if (typeof deleteImages !== 'boolean') throw new Error('Say whether to delete the images.');
  return { deleteImages };
}

function knownSlug(slug: unknown): string {
  if (typeof slug === 'string' && ADDON_SLUG.test(slug)) return slug;
  throw new Error(`crm-${String(slug)} is not a workspace name.`);
}

/** A hosted owner's sign-in from the renderer: two non-empty strings. */
function ownerLogin(owner: unknown): { email: string; password: string } {
  const o = recordOf(owner);
  if (typeof o.email !== 'string' || !o.email.trim() || typeof o.password !== 'string' || !o.password) {
    throw new Error('Enter the owner’s email and password.');
  }
  return { email: o.email.trim(), password: o.password };
}

function knownAccess(access: unknown): TwentyAccess {
  if (access === 'read' || access === 'write') return access;
  throw new Error('Access must be read or write.');
}

/** Checks the renderer's connect input field by field; crm.sh checks the URL itself. */
function connectInput(input: unknown): TwentyConnectInput {
  const i = recordOf(input);
  const ok =
    typeof i.slug === 'string' &&
    ADDON_SLUG.test(i.slug) &&
    typeof i.url === 'string' &&
    typeof i.keyRw === 'string' &&
    typeof i.keyRo === 'string' &&
    (i.access === 'read' || i.access === 'write') &&
    typeof i.replace === 'boolean';
  if (!ok) throw new Error('The workspace details are incomplete.');
  if (i.slug === 'main') throw new Error(`crm-main is ${THIS_HOST}’s Twenty. Pick another name.`);
  const { slug, url, keyRw, keyRo, access, replace } = i as unknown as TwentyConnectInput;
  return { slug, url, keyRw, keyRo, access, replace };
}

function actualSlug(slug: unknown): string {
  if (typeof slug === 'string' && ADDON_SLUG.test(slug)) return slug;
  throw new Error(`budget-${String(slug)} is not a budget name.`);
}

/** A connected account's name. Older terminal accounts may break the new-slug rule, so this checks only the shape. */
function bitwardenSlug(slug: unknown): string {
  if (typeof slug === 'string' && /^[a-z0-9-]+$/.test(slug)) return slug;
  throw new Error(`${String(slug)} is not a Bitwarden account name.`);
}

const EMAIL_SLUG_MESSAGE = 'Use lowercase letters, numbers and dashes for the name.';

function emailSlug(slug: unknown): string {
  if (isEmailSlug(slug)) return slug;
  throw new Error(EMAIL_SLUG_MESSAGE);
}

function emailMailboxes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('Pick at least one mailbox.');
  if (!value.every((name) => typeof name === 'string' && name !== '')) throw new Error('A mailbox name is empty.');
  return value as string[];
}

const VIKUNJA_OPEN_FAILED = 'Couldn’t open that list store.';

function vikunjaSlug(slug: unknown): string {
  if (typeof slug === 'string' && ADDON_SLUG.test(slug)) return slug;
  throw new Error('That isn’t a list store name.');
}

const NO_VIKUNJA_LOGIN = 'This stack has no saved Todo lists login. Turn Todo lists on first.';
const NO_LIGHTRAG_PASSWORD = 'This stack has no LightRAG WebUI password. Update the agent stack, then try again.';
const NO_SERVER_PASSWORD = `This stack has no stored password for ${THIS_HOST}’s Actual server.`;
const ACTUAL_OPEN_FAILED = 'Couldn’t open Actual.';

/** `openRuns: false` for a second instance, which must not open the shared run journal. */
export function registerAddonHandlers(options: { openRuns?: boolean } = {}): void {
  registerBitwardenStackHooks();
  registerStackTokenSources();
  registerVikunjaStackHooks();
  const installer = getAddonInstaller();
  // After the installers registered their runners: the first sweep resumes runs a quit or crash cut off.
  const runs = getAddonRuns();
  if (options.openRuns !== false) runs.open();
  installer.onChange((snapshot) => broadcast('addons:progress', snapshot));
  registerRunHost(runs);

  onPendingChanges((list) => broadcast('addons:pending-changed', list));

  handle('addons:list', () => listAddons());
  handle('addons:running-work', () => runningWork());
  handle('addons:snapshot', () => installer.snapshot());
  handle('addons:pending', () => pendingChanges());
  handleResult('addons:apply-pending', async () => {
    await runExclusive(() => applyPendingChanges(reloadHermesForAddons));
    return { success: true };
  });
  handle('addons:twenty-workspaces', () => getTwentyService().listWorkspaces());
  handleResult('addons:twenty-connect', async (_event, input) => {
    const result = await getTwentyService().connect(connectInput(input));
    return { success: true, result };
  });
  handleResult('addons:twenty-disconnect', async (_event, slug) => {
    await getTwentyService().disconnect(knownSlug(slug));
    return { success: true };
  });
  handleResult('addons:twenty-make-read-key', async (_event, slug, owner) => {
    const result = await getTwentyService().makeReadKey(knownSlug(slug), ownerLogin(owner));
    return { success: true, result };
  });
  handleResult('addons:twenty-access', async (_event, slug, access) => {
    await getTwentyService().setAccess(knownSlug(slug), knownAccess(access));
    return { success: true };
  });
  handleResult('addons:twenty-open', () => openTwenty());
  handleResult('addons:twenty-copy-password', async () => {
    const { root } = getLocalStackPaths();
    if (!(await copyOwnerPassword({ root, clipboard: electronSecretClipboard(), files: getStackFiles() }))) throw new Error(NO_OWNER_LOGIN);
    return { success: true };
  });
  handle('addons:actual-overview', () => getActualService().overview());
  handle('addons:actual-refresh', () => getActualService().refreshStatus());
  handleResult('addons:actual-server-budgets', async (_event, input) => {
    const result = await getActualService().serverBudgets(actualServerInput(input));
    return { success: true, result };
  });
  handle('addons:actual-sign-in-method', (_event, server) => probeActualSignIn(typeof server === 'string' ? server : ''));
  handleResult('addons:actual-connect', async (_event, input) => {
    const result = await getActualService().connect(actualConnectInput(input));
    return { success: true, result };
  });
  handleResult('addons:actual-disconnect', async (_event, slug) => {
    const result = await getActualService().disconnect(actualSlug(slug));
    return { success: true, result };
  });
  handleResult('addons:actual-access', async (_event, slug, access) => {
    const budget = actualSlug(slug);
    const result = await getActualService().setAccess(budget, knownAccess(access));
    // A budget shared at write stays served read-write whatever the provider's own access.
    if (result.ok) await instanceAccessChanged('actual', budget);
    return { success: true, result };
  });
  handleResult('addons:actual-open', async (_event, slug) => {
    const url = await actualOpenTarget(slug === null ? null : actualSlug(slug));
    if (!url) return { success: false, error: ACTUAL_OPEN_FAILED };
    try {
      await shell.openExternal(url);
    } catch {
      return { success: false, error: ACTUAL_OPEN_FAILED };
    }
    return { success: true };
  });
  handleResult('addons:vikunja-open', async (_event, slug) => {
    let url: string;
    if (slug === undefined || slug === null || slug === 'main') {
      const target = await getVikunjaService().webUrl();
      if ('error' in target) return { success: false, error: target.error };
      url = target.url;
    } else {
      const target = await vikunjaOpenTarget(getStackFiles(), vikunjaSlug(slug));
      if (!target) return { success: false, error: VIKUNJA_OPEN_FAILED };
      url = target;
    }
    try {
      await shell.openExternal(url);
    } catch {
      return { success: false, error: 'Couldn’t open Todo lists in the browser.' };
    }
    return { success: true };
  });
  // Stacks before the manifest named it (CR 0051) register each store as `todos-<slug>`.
  const vikunjaEntryName = async (files: StackFiles) => (await readAddonEntryName(files, 'vikunja')) ?? 'todos-{slug}';
  handle('addons:vikunja-instances', async () => {
    const files = getStackFiles();
    const entryName = await vikunjaEntryName(files);
    return (await readVikunjaInstances(files)).map((store) => vikunjaStoreView(store, entryName));
  });
  handle('addons:vikunja-entry-name', () => vikunjaEntryName(getStackFiles()));
  handleResult('addons:vikunja-connect', async (_event, input) => {
    const result = await connectVikunjaInstance(getVikunjaInstanceDeps(), vikunjaConnectInput(input));
    return { success: true, result };
  });
  handleResult('addons:vikunja-disconnect', async (_event, slug) => {
    const name = vikunjaSlug(slug);
    if (name === 'main') throw new Error(`main is ${THIS_HOST}’s server. Turn it off instead.`);
    await disconnectVikunjaInstance(getVikunjaInstanceDeps(), name);
    return { success: true };
  });
  handle('addons:vikunja-account', () => vikunjaAccount(getStackFiles()));
  handleResult('addons:vikunja-copy-password', async () => {
    const copied = await copyVikunjaPassword({ files: getStackFiles(), clipboard: electronSecretClipboard() });
    if (!copied) throw new Error(NO_VIKUNJA_LOGIN);
    return { success: true };
  });
  handle('addons:alias-accounts', () => readAliasAccounts(getStackFiles()));
  handleResult('addons:alias-connect', async (_event, input) => ({
    success: true,
    result: await connectAliasAccount(getAliasDeps(), aliasConnectInput(input)),
  }));
  handleResult('addons:alias-disconnect', async (_event, slug) => {
    await disconnectAliasAccount(getAliasDeps(), slug);
    return { success: true };
  });
  handleResult('addons:alias-list', async (_event, slug) => ({
    success: true,
    aliases: await listAliases(getAliasDeps(), slug),
  }));
  handleResult('addons:alias-change', async (_event, slug, id, action) => {
    await changeAlias(getAliasDeps(), slug, id, action);
    return { success: true };
  });
  handleResult('addons:lightrag-copy-password', async () => {
    const copied = await copyLightragWebuiPassword({ files: getStackFiles(), clipboard: electronSecretClipboard() });
    if (!copied) throw new Error(NO_LIGHTRAG_PASSWORD);
    return { success: true };
  });
  handleResult('addons:actual-copy-password', async () => {
    if (!(await copyActualServerPassword(electronSecretClipboard()))) throw new Error(NO_SERVER_PASSWORD);
    return { success: true };
  });
  getBitwardenService().onChange((overview) => broadcast('addons:bitwarden-changed', overview));
  handle('addons:bitwarden-overview', () => getBitwardenService().overview());
  handle('addons:bitwarden-refresh', () => getBitwardenService().refresh());
  handleResult('addons:bitwarden-connect', async (_event, input) => {
    const result = await getBitwardenService().connect(bitwardenConnectInput(input));
    return { success: true, result };
  });
  handleResult('addons:bitwarden-disconnect', async (_event, slug) => {
    const name = bitwardenSlug(slug);
    if (name === 'local') throw new Error('The stack’s own account is managed at the terminal.');
    const result = await getBitwardenService().disconnect(name);
    return { success: true, result };
  });
  handleResult('addons:bitwarden-unlock', async (_event, slug, masterPassword) => {
    if (typeof masterPassword !== 'string' || masterPassword === '') throw new Error('Enter the master password.');
    const result = await getBitwardenService().unlock(bitwardenSlug(slug), masterPassword);
    return { success: true, result };
  });
  handleResult('addons:bitwarden-lock', async (_event, slug) => {
    const result = await getBitwardenService().lock(bitwardenSlug(slug));
    return { success: true, result };
  });
  handleResult('addons:bitwarden-sync', async () => {
    const result = await getBitwardenService().sync();
    return { success: true, result };
  });
  getEmailService().onChange((overview) => broadcast('addons:email-changed', overview));
  handle('addons:email-overview', () => getEmailService().overview());
  handle('addons:email-refresh', () => getEmailService().refresh());
  handleResult('addons:email-save-account', async (_event, input) => {
    const result = await getEmailService().saveAccount(emailAccountInput(input));
    return { success: true, result };
  });
  handleResult('addons:email-mailboxes', async (_event, slug) => {
    const result = await getEmailService().listMailboxes(emailSlug(slug));
    return { success: true, result };
  });
  handleResult('addons:email-set-mailboxes', async (_event, slug, mailboxes) => {
    const result = await getEmailService().setMailboxes(emailSlug(slug), emailMailboxes(mailboxes));
    return { success: true, result };
  });
  handleResult('addons:email-cancel-account', async (_event, slug) => {
    await getEmailService().removeNewAccount(emailSlug(slug));
    return { success: true };
  });
  handleResult('addons:email-remove-account', async (_event, slug) => {
    const result = await getEmailService().removeAccount(emailSlug(slug));
    return { success: true, result };
  });
  handleResult('addons:email-settings', async (_event, input) => {
    const result = await getEmailService().setSettings(emailSettingsInput(input));
    return { success: true, result };
  });
  handleResult('addons:install', async (_event, id, options) => {
    const { access, remote, email, makeRoom } = (options ?? {}) as {
      access?: unknown;
      remote?: unknown;
      email?: unknown;
      makeRoom?: unknown;
    };
    const addon = await knownId(id);
    // Only a literal true asks the installer to restart the engine larger (ADR 0055 §3).
    const room = makeRoom === true ? { makeRoom: true } : {};
    if (email !== undefined) {
      if (addon !== 'email') throw new Error('Only email takes an account as it installs.');
      const account = emailSlug((email as { account?: unknown } | null)?.account);
      await installer.install(addon, { email: { account } });
    } else if (remote !== undefined) {
      if (addon !== 'actual') throw new Error('Only Actual connects a budget as it installs.');
      await installer.install(addon, { remote: actualConnectInput(remote) });
    } else if (access === undefined) {
      if (makeRoom === true) await installer.install(addon, room);
      else await installer.install(addon);
    } else await installer.install(addon, { access: knownAccess(access), ...room });
    return { success: true };
  });
  handleResult('addons:cancel', async (_event, id) => {
    installer.cancel(await knownId(id));
    return { success: true };
  });
  handleResult('addons:undo', async (_event, id) => {
    await installer.undo(await knownId(id));
    return { success: true };
  });
  handleResult('addons:restart', async (_event, id) => {
    await installer.restart(await knownId(id));
    return { success: true };
  });
  handleResult('addons:start', async (_event, id) => {
    const addon = await knownId(id);
    await installer.start(addon);
    // It runs now, so an update whose restore couldn't start it is over.
    const run = runs.snapshot(addon);
    if (run?.kind === 'update' && run.error) runs.clear(addon);
    return { success: true };
  });
  handleResult('addons:turn-off', async (_event, id) => {
    await installer.turnOff(await knownId(id));
    return { success: true };
  });
  handleResult('addons:update', async (_event, id, options) => {
    const { retry } = recordOf(options);
    const input = await updateInput(await knownId(id), typeof retry === 'string' ? retry : null);
    await runs.update(input.addon, input);
    return { success: true };
  });
  handleResult('addons:remove', async (_event, id, opts) => {
    await installer.remove(await knownId(id), removeOptions(opts));
    return { success: true };
  });
}
