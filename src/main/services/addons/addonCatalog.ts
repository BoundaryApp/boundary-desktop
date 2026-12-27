import { isAddonId, type AddonCatalogEntry, type AddonId } from '../../../shared/types/addons';
import type { StackFiles } from '../stackHost/types';
import { actualAvailable } from './actualAddon';
import { bitwardenOffered } from './bitwardenAddon';
import { builtinAddonAvailable } from './builtinAddons';
import { emailAliasAvailable } from './emailAliasAddon';
import { emailAvailable } from './emailAddon';
import { vikunjaAvailable } from './vikunjaAddon';
import { THIS_HOST } from '../../thisHost';

export const TWENTY_ENTRY: AddonCatalogEntry = {
  id: 'twenty',
  name: 'Twenty CRM',
  summary: 'Contacts, companies and deals that your agents can look up and keep current.',
  version: '2.55.0',
  profile: 'crm',
  flags: ['TWENTY_LOCAL_ENABLED', 'TWENTY_MCP_ENABLED'],
  services: ['twenty-server', 'twenty-worker', 'twenty-db', 'twenty-redis'],
  reserveMiB: 2208,
  limitMiB: 2688,
  downloadBytes: 1_120_000_000,
  port: { envKey: 'TWENTY_PORT', default: 3000 },
  restartsHermes: true,
  account: { username: 'owner@crm.localhost' },
  share: { noun: 'workspace', nouns: 'Workspaces', ownerFields: ['email', 'password'] },
};

/**
 * Actual Budget (spec decision 19). No Actual service has a memory reservation in compose, so
 * the figures are estimates: the server, the two MCP containers idle, and one connected budget
 * (about 200 MB across both MCP containers, CR 0026's measurement). `actual-mcp` is built from
 * the stack's tree, not pulled, so the download is the server image plus the build's base.
 */
export const ACTUAL_ENTRY: AddonCatalogEntry = {
  id: 'actual',
  name: 'Actual Budget',
  summary: 'Your budgets, which agents can look up and, if you allow it, change.',
  version: '26.11.0',
  profile: 'budget',
  flags: ['ACTUAL_LOCAL_ENABLED', 'ACTUAL_MCP_ENABLED'],
  services: ['actual-server', 'actual-mcp-rw', 'actual-mcp-ro'],
  ownServices: { profile: 'budget-local', services: ['actual-server'] },
  reserveMiB: 640,
  limitMiB: 1024,
  downloadBytes: 600_000_000,
  port: { envKey: 'ACTUAL_PORT', default: 5006 },
  restartsHermes: false,
  account: null,
  share: { noun: 'budget', nouns: 'Budgets', listenersSetting: 'host_ports' },
};

/**
 * Bitwarden logins (spec decision 26): the broker beside Hermes, and from stack v0.3.16
 * `bitwarden-signin`, the Chromium that fills sign-in pages. Both images are built from the
 * stack's tree, the signer's FROM the Hermes image already on this Mac, so the download is the
 * broker's. Compose gives neither a memory reservation; it caps the signer at 768 MiB. The
 * reservation is an estimate (the broker's Python and one `bw` CLI, plus the signer idle between
 * sign-ins), and the limit adds the signer's cap to the broker's 512 MiB estimate. Neither
 * publishes a port. The broker stays first: the fit check reads it as the add-on's server.
 */
export const BITWARDEN_ENTRY: AddonCatalogEntry = {
  id: 'bitwarden',
  name: 'Bitwarden',
  summary: 'Sign in to websites with logins from one folder of your Bitwarden vault.',
  version: '1.0.0',
  profile: 'bitwarden',
  flags: ['BITWARDEN_ENABLED'],
  services: ['bitwarden-broker', 'bitwarden-signin'],
  reserveMiB: 320,
  limitMiB: 1280,
  downloadBytes: 300_000_000,
  port: null,
  restartsHermes: false,
  account: null,
};

/**
 * Email (IMAP accounts): `email-indexer` and `email-mcp` run under the `email` profile, and the
 * drafts pair under `email-drafts`. Compose gives them no memory reservation, so the figures are
 * estimates (the spec's open-work item). `email-imap` is built from the stack's tree, not pulled.
 */
export const EMAIL_ENTRY: AddonCatalogEntry = {
  id: 'email',
  name: 'Email',
  summary: 'Mail from your IMAP accounts that agents can search and read. They can’t send.',
  version: '1.0.0',
  profile: 'email',
  flags: ['EMAIL_ENABLED', 'EMAIL_DRAFTS_ENABLED'],
  services: ['email-mcp', 'email-indexer', 'email-drafts-mcp', 'email-outbox'],
  ownServices: { profile: 'email', services: ['email-mcp', 'email-indexer'] },
  reserveMiB: 384,
  limitMiB: 768,
  downloadBytes: 300_000_000,
  port: null,
  restartsHermes: false,
  account: null,
};

/**
 * Todo lists (Vikunja 2.8, CR 0032): `vikunja` and `vikunja-proxy` under the `todo` profile, with
 * its data in the shared Postgres that Boundary already runs (`db`). Compose gives neither a memory
 * reservation, so the figures are estimates: Vikunja's Go server idle with one person's lists, and
 * the proxy's few MiB. The download is both images; Postgres is already on this Mac. With list
 * stores (CR 0051 R1) the add-on can be on with only remote Vikunjas, and these figures and the
 * `todo` profile then apply only while this Mac's server (`VIKUNJA_LOCAL_ENABLED`) is on.
 */
export const VIKUNJA_ENTRY: AddonCatalogEntry = {
  id: 'vikunja',
  name: 'Todo lists',
  summary: `Todo lists you and your agents both edit, with a web app on ${THIS_HOST}.`,
  version: '2.8.0',
  profile: 'todo',
  flags: ['VIKUNJA_MCP_ENABLED'],
  services: ['vikunja', 'vikunja-proxy'],
  reserveMiB: 192,
  limitMiB: 384,
  downloadBytes: 300_000_000,
  port: { envKey: 'VIKUNJA_PORT', default: 3456 },
  restartsHermes: false,
  account: null,
  share: { noun: 'list', nouns: 'Lists', ownerFields: ['username', 'password'] },
};

/**
 * n8n (addons/n8n/addon.json, stack 0.3.13): `n8n-import` runs once before `n8n` starts, and its
 * profile `automation` joins Boundary's compose calls while it's installed. The stack's manifest
 * also lists the GPT Researcher API its starter research workflow calls, but Boundary runs that on
 * every install (the `research` profile, through its compose overlay), so removing n8n leaves it.
 * Compose sets no memory limit, so the figures are estimates. Its port is one of Boundary's own
 * (`ports.n8n`), so the fit check doesn't look at it.
 */
export const N8N_ENTRY: AddonCatalogEntry = {
  id: 'n8n',
  name: 'n8n',
  summary: 'Workflows that run on a schedule or a webhook, with starter workflows for research.',
  version: '2.47.4',
  profile: 'automation',
  flags: ['AUTOMATION_ENABLED'],
  services: ['n8n'],
  reserveMiB: 1024,
  limitMiB: 2048,
  downloadBytes: 1_500_000_000,
  port: null,
  restartsHermes: false,
  account: null,
};

/**
 * LightRAG over the active workspace, with Neo4j as its graph store, and five read-only tools for
 * agents through `lightrag-mcp` (addons/lightrag/addon.json, stack 0.3.13). The `rag` profile holds
 * all three; `enable` names `lightrag` and `lightrag-mcp`, and Neo4j starts as `lightrag`'s
 * dependency. Neo4j's heap and page cache come to 1.5 GB at most; LightRAG has no limit, so the
 * figure is the stack's older estimate. Its ports are Boundary's own (`ports.lightrag`, `ports.neo4j`).
 */
export const LIGHTRAG_ENTRY: AddonCatalogEntry = {
  id: 'lightrag',
  name: 'LightRAG',
  summary: 'A knowledge graph over your documents, stored in Neo4j, so agents can answer from them.',
  version: '1.5.7',
  profile: 'rag',
  flags: ['LIGHTRAG_MCP_ENABLED'],
  services: ['lightrag', 'lightrag-mcp', 'neo4j'],
  reserveMiB: 3072,
  limitMiB: 4096,
  downloadBytes: 2_000_000_000,
  port: null,
  restartsHermes: false,
  account: null,
};

/**
 * Email aliases (addons/email-alias/addon.json, stack v0.3.24): one small Python server,
 * `alias-mcp`, under the `email-alias` profile, holding no credentials. It's built from the stack's
 * tree on `python:3.11-slim`. Compose sets no memory reservation or limit, so the figures are
 * estimates.
 */
export const EMAIL_ALIAS_ENTRY: AddonCatalogEntry = {
  id: 'email-alias',
  name: 'Email aliases',
  summary: 'A separate email address for a site the Assistant signs you up to, when you ask for one.',
  version: '1.0.0',
  profile: 'email-alias',
  flags: ['EMAIL_ALIAS_ENABLED'],
  services: ['alias-mcp'],
  reserveMiB: 64,
  limitMiB: 256,
  downloadBytes: 100_000_000,
  port: null,
  restartsHermes: false,
  account: null,
};

/**
 * Add-ons the stack's files can run. Twenty needs `scripts/crm.sh` (stack 0.3.10 and
 * later); Actual needs `scripts/addon.sh` and a manifest with the init and connect hooks (0.3.13); Bitwarden
 * needs `scripts/vault.sh` and a manifest with accounts as instances (CR 0028, after 0.3.12); Email needs `scripts/addon.sh` and a manifest
 * with accounts as instances and a mailboxes command (0.3.13); Todo lists needs `scripts/addon.sh`
 * and a manifest with the `prepare` hook (0.3.15). n8n and LightRAG need `scripts/addon.sh` and
 * their manifests' `builtin` blocks (0.3.13). Email aliases needs `scripts/alias.sh` and its manifest (0.3.24).
 */
export async function availableAddons(files: StackFiles): Promise<AddonCatalogEntry[]> {
  const offered: Record<AddonId, Promise<boolean>> = {
    twenty: files.exists('stack', 'scripts/crm.sh').catch(() => false),
    actual: actualAvailable(files),
    bitwarden: bitwardenOffered(files),
    email: emailAvailable(files),
    vikunja: vikunjaAvailable(files),
    n8n: builtinAddonAvailable(files, 'n8n'),
    lightrag: builtinAddonAvailable(files, 'lightrag'),
    'email-alias': emailAliasAvailable(files),
  };
  const ids = Object.keys(ADDON_ENTRIES) as AddonId[];
  const runs = await Promise.all(ids.map((id) => offered[id]));
  return ids.filter((_, i) => runs[i]).map((id) => ({ ...ADDON_ENTRIES[id] }));
}

/** Every add-on this build knows, by id, in the order the store lists them. */
export const ADDON_ENTRIES: Record<AddonId, AddonCatalogEntry> = {
  twenty: TWENTY_ENTRY,
  actual: ACTUAL_ENTRY,
  bitwarden: BITWARDEN_ENTRY,
  email: EMAIL_ENTRY,
  vikunja: VIKUNJA_ENTRY,
  n8n: N8N_ENTRY,
  lightrag: LIGHTRAG_ENTRY,
  'email-alias': EMAIL_ALIAS_ENTRY,
};

/** Add-on `id`'s catalog entry, whether or not this stack can run it; null for one the catalog doesn't list. */
export function catalogEntryOf(id: string): AddonCatalogEntry | null {
  return isAddonId(id) ? ADDON_ENTRIES[id] : null;
}
