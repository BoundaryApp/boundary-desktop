import { BOUNDARY_ASSISTANT_COMPOSE_PROFILES, buildComposeProfileArgs } from '../../../shared/assistantStackConstants';
import type { AddonCatalogEntry, AddonId } from '../../../shared/types/addons';
import { getInstalledAddons, setAddonInstalled } from '../assistant/AssistantStackStore';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { stackFilesAt } from '../stackHost/activeStack';
import type { StackFiles } from '../stackHost/types';
import { actualAvailable, readActualFlags } from './actualAddon';
import { bitwardenOffered, readBitwardenEnabled } from './bitwardenAddon';
import { emailAvailable, readEmailFlags } from './emailAddon';
import { readVikunjaEnabled, readVikunjaLocalEnabled, vikunjaAvailable } from './vikunjaAddon';
import { builtinAddonAvailable, readBuiltinEnabled, type BuiltinAddonId } from './builtinAddons';
import { emailAliasAvailable, readEmailAliasEnabled } from './emailAliasAddon';
import { BITWARDEN_ENTRY, EMAIL_ALIAS_ENTRY, LIGHTRAG_ENTRY, N8N_ENTRY, TWENTY_ENTRY, VIKUNJA_ENTRY } from './addonCatalog';
import { hasActiveHostedWorkspaces } from './twentyWorkspaces';
import { moveFlagsToEnv, type EnvMoveRecord } from './envFlagMove';
import { hasCalDavAccounts } from '../assistant/calendar/calendarStore';
import { CALENDAR_COMPOSE_PROFILE } from '../assistant/calendar/calendarModel';
import { isOneOf } from '../../../shared/utils/isOneOf';

/** Entry per add-on id whose compose profile follows its installed state. */
const ENTRIES: Partial<Record<AddonId, AddonCatalogEntry>> = {
  twenty: TWENTY_ENTRY,
  bitwarden: BITWARDEN_ENTRY,
  vikunja: VIKUNJA_ENTRY,
  n8n: N8N_ENTRY,
  lightrag: LIGHTRAG_ENTRY,
  'email-alias': EMAIL_ALIAS_ENTRY,
};

/**
 * Installed add-ons of the stack root this session resolves (the listing resolves the same
 * one). None while no root resolves. Twenty comes from Boundary's store; Actual and Bitwarden from
 * the stack's `.env`, which `addon.sh` writes (spec decision 14): Actual is installed while this
 * Mac's server is on, Bitwarden while `BITWARDEN_ENABLED` is 1, email while `EMAIL_ENABLED` is 1, Todo lists while
 * `VIKUNJA_MCP_ENABLED` is 1 and, on a stack with list stores, `VIKUNJA_LOCAL_ENABLED` too, n8n while `AUTOMATION_ENABLED` is 1 and LightRAG while
 * `LIGHTRAG_MCP_ENABLED` is 1, and Email aliases while `EMAIL_ALIAS_ENABLED` is 1.
 */
export async function installedAddonsHere(): Promise<AddonId[]> {
  const { root } = tryResolveAssistantRoot();
  return root ? installedAddonsAt(root) : [];
}

/** `installedAddonsHere` for a root the caller already resolved, such as the store's listing. */
export async function installedAddonsAt(root: string, files: StackFiles = stackFilesAt(root)): Promise<AddonId[]> {
  const ids: AddonId[] = getInstalledAddons(root).filter((id) => !(id in INSTALLED_PER_ENV));
  for (const [id, installed] of Object.entries(INSTALLED_PER_ENV) as [AddonId, (files: StackFiles) => Promise<boolean>][]) {
    if (await installed(files)) ids.push(id);
  }
  return ids;
}

/**
 * Add-ons whose installed state the stack's `.env` holds, with the read for each. Twenty is the
 * one add-on Boundary's store records.
 */
const INSTALLED_PER_ENV: Record<Exclude<AddonId, 'twenty'>, (files: StackFiles) => Promise<boolean>> = {
  actual: async (files) => (await actualAvailable(files)) && (await readActualFlags(files)).local,
  bitwarden: async (files) => (await bitwardenOffered(files)) && (await readBitwardenEnabled(files)),
  email: async (files) => (await emailAvailable(files)) && (await readEmailFlags(files)).enabled,
  // With list stores Todo lists can be on with this Mac's server off; it's installed here only
  // while that server runs (`VIKUNJA_LOCAL_ENABLED`, the `todo` profile).
  vikunja: async (files) =>
    (await vikunjaAvailable(files)) && (await readVikunjaEnabled(files)) && (await readVikunjaLocalEnabled(files)),
  n8n: (files) => builtinOn(files, 'n8n'),
  lightrag: (files) => builtinOn(files, 'lightrag'),
  'email-alias': async (files) => (await emailAliasAvailable(files)) && (await readEmailAliasEnabled(files)),
};

async function builtinOn(files: StackFiles, id: BuiltinAddonId): Promise<boolean> {
  return (await builtinAddonAvailable(files, id)) && (await readBuiltinEnabled(files, id));
}

/** Records `id` as installed or off for the stack root this session resolves. */
export function setAddonInstalledHere(id: AddonId, installed: boolean): void {
  const { root, error } = tryResolveAssistantRoot();
  if (!root) throw new Error(error ?? 'The agent stack folder could not be found.');
  setAddonInstalled(root, id, installed);
}

/**
 * Compose profiles of the installed add-ons. Actual's follow its three flags in the stack's
 * `.env`: `budget` (the MCP containers) while connected budgets get tools, `budget-local` while
 * this Mac's server runs, and `budget-share` (the token-checked loopback listeners) while
 * `ACTUAL_HOST_PORTS_ENABLED` is 1 (stack v0.3.20). Bitwarden's `bitwarden` (the broker) follows `BITWARDEN_ENABLED`, Todo lists' `todo` follows
 * `VIKUNJA_MCP_ENABLED` (and `VIKUNJA_LOCAL_ENABLED` on a stack with list stores) and LightRAG's `rag` follows `LIGHTRAG_MCP_ENABLED`, and n8n's `automation`
 * follows `AUTOMATION_ENABLED`. Email aliases' `email-alias` follows `EMAIL_ALIAS_ENABLED`.
 * Boundary's COMPOSE_PROFILES replaces the one `addon.sh` syncs into
 * `.env`, so the managed stack needs them here.
 */
export async function addonComposeProfiles(): Promise<string[]> {
  const { root } = tryResolveAssistantRoot();
  if (!root) return [];
  const files = stackFilesAt(root);
  const profiles = (await installedAddonsAt(root, files)).flatMap((id) => {
    const entry = ENTRIES[id];
    return entry && !isOneOf(BOUNDARY_ASSISTANT_COMPOSE_PROFILES, entry.profile) ? [entry.profile] : [];
  });
  if (await actualAvailable(files)) {
    const flags = await readActualFlags(files);
    if (flags.enabled) profiles.push('budget');
    if (flags.local) profiles.push('budget-local');
    if (flags.hostPorts) profiles.push('budget-share');
  }
  if (await emailAvailable(files)) {
    const flags = await readEmailFlags(files);
    if (flags.enabled) profiles.push('email');
    if (flags.enabled && flags.drafts) profiles.push('email-drafts');
  }
  return profiles;
}

/**
 * Twenty's two flags as they follow the installed record and the store, for the one-time move
 * into `.env`. `TWENTY_LOCAL_ENABLED` starts this Mac's Twenty, and the bootstraps register the
 * local workspace only while it is 1. `TWENTY_MCP_ENABLED` makes them register a `crm-<slug>` per
 * stored workspace; at 0 they remove every `crm-*` entry, so it stays 1 while a hosted workspace
 * is stored even with this Mac's Twenty off. The installer leaves the same values through
 * `addon.sh` (twentyInstaller.ts).
 */
export async function twentyFlags(
  installed: boolean,
  files: StackFiles
): Promise<{ TWENTY_LOCAL_ENABLED: '0' | '1'; TWENTY_MCP_ENABLED: '0' | '1' }> {
  return {
    TWENTY_LOCAL_ENABLED: installed ? '1' : '0',
    TWENTY_MCP_ENABLED: installed || (await hasActiveHostedWorkspaces(files)) ? '1' : '0',
  };
}

export interface MoveTwentyFlagsDeps extends EnvMoveRecord {
  /** Twenty is in Boundary's installed list for `root`. */
  installed(root: string): boolean;
}

/**
 * Writes Twenty's flags into the managed stack's `.env`, once per stack root, with the values
 * Boundary passed to every compose call before `.env` became their only source. After the move,
 * a flag missing from `.env` (a stack folder set up again) is written the same way, so compose's
 * `${TWENTY_*:-0}` default never turns off a Twenty that is installed. Doesn't run the profile
 * sync: Boundary's compose calls pass COMPOSE_PROFILES, and the next install, Start or Turn off
 * syncs it. Returns the flags it wrote; none when there's no `.env`, in which case nothing is
 * marked and it runs again at the next start.
 */
export function moveTwentyFlagsToEnv(
  files: StackFiles,
  root: string,
  deps: MoveTwentyFlagsDeps
): Promise<Record<string, string>> {
  return moveFlagsToEnv(files, root, deps, async (moved, current) => {
    const flags = await twentyFlags(deps.installed(root), files);
    return Object.fromEntries(Object.entries(flags).filter(([flag]) => !moved || !(flag in current)));
  });
}

/**
 * Every Compose profile Boundary runs the stack with: its own, `calendar` while a CalDAV calendar
 * is connected so caldav-mcp starts and stops with the rest of the stack (the Mac account doesn't
 * use caldav-mcp, docs/calendar-ux-study/spec.md), then the installed add-ons' `addonProfiles`.
 * Both COMPOSE_PROFILES and the `--profile` args come from this list: Compose reads
 * COMPOSE_PROFILES only when a call passes no `--profile` flag, so the two must name the same
 * profiles.
 */
export function boundaryComposeProfileList(addonProfiles: readonly string[]): string[] {
  return [
    ...BOUNDARY_ASSISTANT_COMPOSE_PROFILES,
    ...(hasCalDavAccounts() ? [CALENDAR_COMPOSE_PROFILE] : []),
    ...addonProfiles,
  ];
}

/** `--profile` args for every compose call Boundary makes, from `boundaryComposeProfileList`. */
export async function boundaryComposeProfileArgs(): Promise<string[]> {
  return buildComposeProfileArgs(boundaryComposeProfileList(await addonComposeProfiles()));
}
