import type { AddonFit, AddonHostFacts } from '../addonFit';
import { APP_NAME } from '../buildIdentity';
import { isOneOf } from '../utils/isOneOf';

/** Add-ons this build knows. A store or IPC call can carry an id from another build. */
export const ADDON_IDS = ['twenty', 'actual', 'bitwarden', 'email', 'vikunja', 'n8n', 'lightrag', 'email-alias'] as const;

export type AddonId = (typeof ADDON_IDS)[number];

export function isAddonId(value: unknown): value is AddonId {
  return isOneOf(ADDON_IDS, value);
}

export interface AddonCatalogEntry {
  id: AddonId;
  name: string;
  summary: string;
  /** Compose profile the add-on's services belong to. */
  profile: string;
  /** Stack `.env` flags that turn the add-on on. */
  flags: string[];
  services: string[];
  /**
   * The profile and services that run only while the add-on is installed on this Mac, when
   * that isn't all of `services`: Actual's MCP containers also serve budgets on other servers,
   * so only `actual-server` says whether it's installed, stopped or left over.
   */
  ownServices?: { profile: string; services: string[] };
  reserveMiB: number;
  limitMiB: number;
  downloadBytes: number;
  port: { envKey: string; default: number } | null;
  restartsHermes: boolean;
  account: { username: string } | null;
  /**
   * The words for sharing its instances with a Circle (ADR 0076 §2), for an add-on whose stack
   * manifest has a `share` block. Everything else about sharing comes from the manifest.
   */
  share?: AddonShareWords;
}

/** What Boundary's catalog keeps per shareable add-on (ADR 0076 §2). */
export interface AddonShareWords {
  /** One instance, in lower case: `workspace`, `budget`, `list`. */
  noun: string;
  /** A panel title for several: `Workspaces`, `Budgets`, `Lists`. */
  nouns: string;
  /**
   * The owner's sign-in a remote instance with member keys needs before Boundary can make keys
   * there. Left out when Boundary never makes member keys on a remote instance.
   */
  ownerFields?: readonly ['email' | 'username', 'password'];
  /**
   * The add-on setting that turns its share listeners on (`addon.sh configure <id>`), for an
   * add-on whose `share` has `listen`, until the stack names it (change request 0053).
   */
  listenersSetting?: string;
}

export type AddonStepId =
  | 'check'
  | 'download'
  | 'start'
  | 'answer'
  | 'setup'
  | 'connect'
  | 'restart'
  | 'disconnect'
  | 'stop'
  | 'remove-containers'
  | 'delete-data'
  | 'delete-keys'
  | 'delete-images'
  | 'update'
  | 'restore';

export interface AddonStep {
  id: AddonStepId;
  /** `cancelled`: the step that was running when the user cancelled the run. */
  status: 'pending' | 'running' | 'done' | 'error' | 'waiting' | 'cancelled';
  detail?: string;
  bytes?: { done: number; total: number };
  /** On a done `delete-images` step: the images left because another container uses them. */
  kept?: string[];
}

/**
 * An install's steps, in order. Main begins each run with these, and the renderer shows them
 * before main's first snapshot arrives, so the bar doesn't jump.
 */
export function installStepIds(id: AddonId, input: { remote?: boolean } = {}): AddonStepId[] {
  switch (id) {
    case 'twenty':
      return ['check', 'download', 'start', 'answer', 'setup', 'restart'];
    case 'actual':
      // A first budget on another server has no setup step: this Mac's server stays off.
      return input.remote ? ['check', 'download', 'start', 'connect'] : ['check', 'download', 'start', 'setup', 'connect'];
    case 'bitwarden':
    case 'email':
    case 'vikunja':
    case 'n8n':
    case 'lightrag':
    case 'email-alias':
      // Through `addon.sh enable`: nothing to download and nothing to connect.
      return ['check', 'start', 'setup'];
  }
}

/** What decides a removal's steps beyond the add-on. */
export interface RemovalStepsInput {
  /** Twenty: the add-on was installed when the run started, so it ends with a restart. */
  installed?: boolean;
  /** Twenty and Actual: the user asked to delete the downloaded images too. */
  deleteImages?: boolean;
  /**
   * Actual: a remote budget is connected. Bitwarden: an account Boundary can disconnect. Main
   * knows; the renderer's first snapshot leaves it out and assumes Bitwarden has one.
   */
  disconnect?: boolean;
}

/**
 * A removal's steps, in order. Main begins each run with these, and the renderer shows them
 * before main's first snapshot arrives, so the bar doesn't jump.
 */
export function removalStepIds(id: AddonId, input: RemovalStepsInput): AddonStepId[] {
  const images: AddonStepId[] = input.deleteImages ? ['delete-images'] : [];
  switch (id) {
    case 'twenty':
      // Every run stops and removes the containers before it deletes data: after an app
      // relaunch a resumed run can't tell whether an earlier one stopped them. Only a run that
      // starts while the add-on is installed ends with a restart, so agents drop its tools.
      return [
        'stop',
        'remove-containers',
        'delete-data',
        'delete-keys',
        ...images,
        ...(input.installed ? (['restart'] as const) : []),
      ];
    case 'actual':
      // Through addon.sh, with no restart: the stack reloads Hermes in place.
      return [...(input.disconnect ? (['disconnect'] as const) : []), 'stop', 'delete-data', ...images];
    case 'bitwarden':
      // Its image is built from the stack's tree, so its removal deletes no images.
      return [...((input.disconnect ?? true) ? (['disconnect'] as const) : []), 'stop', 'delete-data'];
    case 'email':
    case 'vikunja':
    case 'n8n':
    case 'lightrag':
    case 'email-alias':
      // `disable`, then `remove <id> --delete-data`.
      return ['stop', 'delete-data'];
  }
}

/** An install, a removal or an update, which share the installer's snapshot and its progress events. */
export interface AddonInstallSnapshot {
  id: AddonId;
  kind: 'install' | 'remove' | 'update';
  /** An update's target version, and the one it replaces when the stack's files name it. */
  update?: { version: string; from: string | null };
  steps: AddonStep[];
  /** `retry: false`: Try again can't redo the run, and the message says where to go instead. */
  error?: { step: AddonStepId; message: string; logTail: string[]; retry?: false };
  /** The user asked to cancel and the run is stopping. */
  cancelling?: boolean;
  /**
   * The run ended because the user cancelled it, with `done` true. An install has removed what
   * it started; a removal stopped before it deleted anything.
   */
  cancelled?: boolean;
  done: boolean;
}

/** An update's steps, in order. A `restore` step joins them when the update is undone. */
export const UPDATE_STEP_IDS = ['check', 'download', 'update'] as const satisfies readonly AddonStepId[];

/** The steps that a run can't be cancelled from. */
const NO_CANCEL_FROM: Record<AddonInstallSnapshot['kind'], readonly AddonStepId[]> = {
  install: ['restart'],
  remove: ['delete-data', 'delete-keys', 'delete-images'],
  update: ['update', 'restore'],
};

/**
 * Whether the run can still be cancelled: an install until its restart step, a removal until a
 * delete step starts, an update until it replaces the containers.
 */
export function canCancelAddonRun(s: AddonInstallSnapshot | null): boolean {
  if (!s || s.done || s.error || s.cancelling) return false;
  const later = NO_CANCEL_FROM[s.kind];
  return s.steps.every((step) => !later.includes(step.id) || step.status === 'pending');
}

/** A cancelled run's last snapshot: the running step shows as cancelled, the run as done. */
export function cancelledSnapshot(s: AddonInstallSnapshot): AddonInstallSnapshot {
  return {
    ...s,
    steps: s.steps.map((step) => (step.status === 'running' ? { ...step, status: 'cancelled', detail: undefined } : step)),
    cancelling: false,
    cancelled: true,
    done: true,
  };
}

/** Why Remove and delete data is unavailable when Boundary runs the developer's own stack checkout. */
export const ADDON_LOCAL_REMOVE_MESSAGE =
  `Remove the add-on's data from the stack checkout instead; ${APP_NAME} doesn't delete files in a local stack.`;

export interface AddonListing {
  entry: AddonCatalogEntry;
  /**
   * The version the stack runs for this add-on, or would install when it isn't installed. Null
   * when the stack's files don't name one.
   */
  version: string | null;
  installed: boolean;
  /** Its image can change without the stack: a published image, on the stack Boundary manages here. */
  updatable: boolean;
  /** The published version an installed add-on can move to, if any. */
  offer: { version: string; summary: string[]; notes: string | null } | null;
  /** The last update that failed here, while it can be tried again and nothing newer is offered. */
  updateUndone: { version: string } | null;
  /** False in local stack mode, where the installer refuses to delete files. */
  canRemoveData: boolean;
  /**
   * The add-on's containers run for this stack while it isn't recorded as installed: an
   * install that didn't finish, or a Turn off whose stop or rm failed. `fit` then counts
   * the port as free and leaves those containers' memory out of `facts.usedMiB`.
   */
  leftover: boolean;
  /**
   * Recorded as installed, but its server isn't running while the agent stack is ready: a
   * local stack started by its own `make up` without the add-on, or a server that exited.
   * The app offers to start it, or to record it as not installed.
   */
  stopped: boolean;
  /**
   * Todo lists: its files folder from an earlier install is still on this Mac, so its lists are
   * too. n8n: it's off and the stack's `data/n8n`, which Boundary's compose overlay binds in
   * place of the `n8n_storage` volume, has files in it. Remove deletes them.
   */
  dataLeft?: boolean;
  /**
   * Todo lists: on with this Mac's server off and at least one remote list store connected.
   * `installed` is false then, since nothing runs here.
   */
  remoteOnly?: boolean;
  /** Todo lists: the stack keeps Vikunja as list stores (its manifest has `instances`). */
  listStores?: boolean;
  fit: AddonFit;
  facts: AddonHostFacts;
}

/** What agents may do in a Vikunja list store: read lists (`read`) or change them (`write`). */
export type VikunjaAccess = 'read' | 'write';

/** One Vikunja instance (list store) from the add-on's store, without its tokens. Main only: the renderer gets VikunjaStoreView. */
export interface VikunjaInstance {
  /** The agent sees it as `todos-<slug>`. `main` is the bundled server on this Mac. */
  slug: string;
  /** The instance file's `local` is true: the bundled server. */
  local: boolean;
  /** As stored; '' when missing. */
  url: string;
  /** Stored value; the manifest default is write. */
  access: VikunjaAccess;
  /** `secrets/<slug>.token_ro` is non-empty. */
  hasReadToken: boolean;
  /** `secrets/<slug>.token_rw` is non-empty. */
  hasWriteToken: boolean;
}

/** What the renderer sees of a list store: the host to show, never the stored URL or its path. */
export interface VikunjaStoreView {
  slug: string;
  local: boolean;
  /** The remote server's host (and port); '' for this Mac's server or an address that doesn't parse. */
  host: string;
  access: VikunjaAccess;
  /** What agents see it as, from the manifest's entry name, such as `todos-main`. */
  entry: string;
}

/** What the renderer sends to connect a list store. The tokens go to `addon.sh`'s stdin only. */
export interface VikunjaConnectInput {
  slug: string;
  url: string;
  access: VikunjaAccess;
  tokenRo: string;
  tokenRw: string;
  /** Replace a store of the same name (`addon.sh connect --force`). */
  replace: boolean;
}

/**
 * The stack's connect error codes (todo.sh connect, addon.sh), or `failed` for anything else.
 * Stack v0.3.21 renamed `bad_value` to `bad_input`; both are kept for older trees.
 */
export type VikunjaConnectError =
  | 'bad_input'
  | 'bad_value'
  | 'local_mismatch'
  | 'local_off'
  | 'missing_token'
  | 'login_refused'
  | 'no_mcp'
  | 'server_unreachable'
  | 'certificate_untrusted'
  | 'timeout'
  | 'ro_can_write'
  | 'rw_cant_write'
  | 'exists'
  | 'failed';

/**
 * `saved` on a failure: the list store is stored although the connect failed, because the stack
 * stored it (step `register` or `reload`) and no undo removed it. Agents see it after a restart.
 */
export type VikunjaConnectResult = { ok: true } | { ok: false; reason: VikunjaConnectError; message: string; saved: boolean };

/** The alias services the stack's `email-alias` add-on connects (its `service` setting). */
export type AliasServiceId = 'simplelogin' | 'addy';

/** A connected email alias account, without its API key. */
export interface AliasAccount {
  /** The agent sees it as `alias-<slug>`. */
  slug: string;
  service: AliasServiceId;
  /** The service's host for display; '' when the stored address doesn't parse. */
  host: string;
  /** The domain new aliases use; '' when the service picks. */
  domain: string;
}

/** An alias the stack made on an account, from `alias.sh list`. */
export interface EmailAlias {
  id: string;
  address: string;
  /** The site's host. */
  origin: string;
  /** `YYYY-MM-DD`. */
  created: string;
  enabled: boolean;
}

/** What the renderer sends to connect an alias account. The key goes to `addon.sh`'s stdin only. */
export interface AliasConnectInput {
  slug: string;
  service: AliasServiceId;
  url: string;
  apiKey: string;
  domain: string;
  /** Replace an account of the same name (`addon.sh connect --force`). */
  replace: boolean;
}

/** The connect errors (`alias.sh connect`, `addon.sh`), or `failed` for anything else. */
export type AliasConnectError =
  | 'bad_input'
  | 'login_refused'
  | 'server_unreachable'
  | 'timeout'
  | 'service_error'
  | 'exists'
  | 'failed';

/** `saved`: the account is stored though the connect failed, as when Hermes didn't reload. */
export type AliasConnectResult = { ok: true } | { ok: false; reason: AliasConnectError; message: string; saved: boolean };

/** What a person can do to one alias from its row. */
export type AliasAction = 'enable' | 'disable' | 'delete';

/** What the agent may do in a Twenty workspace: look things up (`read`) or make changes (`write`). */
export type TwentyAccess = 'read' | 'write';

/** What `crm.sh add` gets to connect a hosted workspace. The keys go in its environment. */
export interface TwentyConnectInput {
  slug: string;
  url: string;
  keyRw: string;
  keyRo: string;
  access: TwentyAccess;
  replace: boolean;
}

/**
 * The outcome of making a hosted workspace's read-only key from its owner's sign-in. `leftKey`
 * names a key Boundary made in Twenty and couldn't revoke after the stack refused to store it.
 */
export type TwentyReadKeyResult = { ok: true } | { ok: false; message: string; leftKey?: string };

export type TwentyConnectResult =
  | { ok: true; checks: string[] }
  | {
      ok: false;
      reason: 'no-answer' | 'certificate' | 'rejected' | 'exists' | 'no-catalog' | 'invalid' | 'failed';
      key?: 'RW' | 'RO';
      status?: number;
      message: string;
      checks: string[];
    };

/** One Twenty workspace file, without its API keys. */
export interface TwentyWorkspace {
  /** The file name without `.env`; the agent sees it as `crm-<slug>`. */
  slug: string;
  /** Twenty runs in this stack's own `twenty-server` container. */
  local: boolean;
  url: string;
  workspaceUrl: string;
  access: TwentyAccess;
  /** Why the stack's bootstrap skips this file (an unknown `TWENTY_ACCESS`), or null. */
  skippedReason: string | null;
  hasReadKey: boolean;
  hasWriteKey: boolean;
}

/** What the agent may do with an Actual budget: look things up (`read`) or make changes (`write`). */
export type ActualAccess = 'read' | 'write';

/**
 * A connected budget's sign-in, from `budget.sh status --json`. `server_off` is Boundary's own:
 * the row is on this Mac's server while that server is turned off. `unknown` is a state this
 * build doesn't know.
 */
export type ActualBudgetState =
  | 'ok'
  | 'token_expired'
  | 'no_access'
  | 'encryption_password'
  | 'server_unreachable'
  | 'timeout'
  | 'server_off'
  | 'unknown';

/** One connected budget, from the stack's index row. Never carries a password or token. */
export interface ActualBudget {
  /** Agents see `budget-<slug>`, with write tools when `access` is `write`. */
  slug: string;
  /** `local` for this Mac's server, else the server's address. */
  server: string;
  local: boolean;
  /** The budget's Sync ID on its server; not a secret. */
  syncId: string;
  /** `write` when the row's `bind` gives the owner's profile (`default`) `rw`. */
  access: ActualAccess;
  /** Null until `status` has checked it. */
  state: ActualBudgetState | null;
}

export interface ActualOverview {
  /** `ACTUAL_MCP_ENABLED`: Hermes registers the connected budgets. */
  enabled: boolean;
  /** `ACTUAL_LOCAL_ENABLED`: this Mac's server runs. */
  local: boolean;
  /** This Mac's server has a stored password (`init --server-only` ran). */
  localSetUp: boolean;
  budgets: ActualBudget[];
  /** Why the last `status` run failed, or null. */
  statusError: string | null;
}

/** A server and the credential that signs in to it. Credentials go only to the script's stdin. */
export interface ActualServerInput {
  /** `local`, or an `http(s)://` address. */
  server: string;
  password?: string;
  sessionToken?: string;
}

/**
 * How a remote Actual server signs people in, from its unauthenticated `needs-bootstrap` reply.
 * `password` servers take the shared server password; `openid` and `header` (a sign-in proxy)
 * servers need a session token copied from the browser. `setUp` is false until someone has opened
 * the server and set its password. `unknown` covers unreachable servers and replies that aren't
 * Actual's.
 */
export type ActualSignInMethod =
  | { method: 'password' | 'openid' | 'header'; setUp: boolean }
  | { method: 'unknown' };

export interface ActualServerBudget {
  syncId: string;
  name: string;
  encrypted: boolean;
}

/** A named error from `budget.sh` or `addon.sh`, keyed on the name, never the exit code. */
export interface AddonScriptFailure {
  ok: false;
  error: string;
  message: string;
}

/** True for a failed script result. */
export function isAddonScriptFailure(result: { ok: boolean }): result is AddonScriptFailure {
  return result.ok === false;
}

/** A script result: `T`'s fields when the script succeeded, its named error when it failed. */
export type AddonScriptResult<T extends object = object> = ({ ok: true } & T) | AddonScriptFailure;

export type ActualBudgetsResult = AddonScriptResult<{ budgets: ActualServerBudget[] }>;

export interface ActualConnectInput extends ActualServerInput {
  slug: string;
  syncId: string;
  encryptionPassword?: string;
  access: ActualAccess;
  /**
   * Replace a budget already connected under `slug` (Sign in again, or replacing an `exists`
   * name). The stack's connect has no `--force`, so main disconnects it first.
   */
  replace: boolean;
}

export type ActualConnectResult = AddonScriptResult<{ mcp: string[] }>;

/**
 * A Bitwarden account's state, from `vault.sh status --json` (CR 0028 R2). `refused` is an
 * account file the stack can't read. `unknown` is a state this build doesn't know.
 */
export type BitwardenAccountState = 'unlocked' | 'locked' | 'offline' | 'error' | 'refused' | 'unknown';

/** How an account unlocks: `manual` (Ask me each time) or `stored` (Keep me unlocked). */
export type BitwardenUnlock = 'manual' | 'stored';

/** One account, from a `status --json` line. Never carries the API key or a master password. */
export interface BitwardenAccount {
  /** The account's name; null only for a refused file the stack couldn't name. */
  slug: string | null;
  /** `cloud`, `selfhosted`, or `local` for the stack's own Vaultwarden account. */
  mode: string | null;
  /** `folder:<name>`, `collection:<id>`, or `all` for a terminal-added account. */
  scope: string | null;
  unlock: BitwardenUnlock | null;
  state: BitwardenAccountState;
  /**
   * `login_refused`, `server_unreachable`, `rate_limited`, `unknown`, `bad_file`, `not_loaded`,
   * `broker_down`, or null.
   */
  error: string | null;
  /** Seconds to wait while rate limited, or null when unknown. */
  retryAfter: number | null;
  /** The refused file's name (`refused` only). */
  file: string | null;
  /** The add-on store has an entry for it, so `addon.sh disconnect` can remove it. */
  canDisconnect: boolean;
}

/** A login the agent asked for and can't reach (`requests --json`, `pending[]`). */
export interface BitwardenRequest {
  requestId: string;
  account: string;
  site: string;
  /** The agent's words. */
  reason: string;
  /** Unix seconds. */
  created: number;
}

export interface BitwardenOverview {
  /** `BITWARDEN_ENABLED` in the stack's `.env`. */
  enabled: boolean;
  accounts: BitwardenAccount[];
  requests: BitwardenRequest[];
  /** Why the last `status` run failed, or null. */
  statusError: string | null;
  /** `broker_down` or `command_failed` when the last `requests` run had no reply, else null. */
  requestsError: string | null;
  /**
   * The stack signs the agent in through `bitwarden-signin` (stack v0.3.16): a login is filled into
   * the agent's own page only when its item has the `agent-in-page-fill` custom field.
   */
  signInBrowser: boolean;
}

/** Where the account lives (decision 28). */
export type BitwardenServer = { kind: 'us' } | { kind: 'eu' } | { kind: 'selfhosted'; url: string };

/** What the connect sheet sends. Main writes the secrets to `addon.sh`'s stdin and keeps none. */
export interface BitwardenConnectInput {
  slug: string;
  server: BitwardenServer;
  /** `folder:<name>` or `collection:<id>`. */
  scope: string;
  unlock: BitwardenUnlock;
  clientId: string;
  clientSecret: string;
  /** With `stored` only. */
  masterPassword?: string;
  /**
   * Replace an account already connected under `slug` (`addon.sh connect --force`). The stack
   * keeps the old account until the new key signs in, and puts it back if it doesn't.
   */
  replace: boolean;
}

/** `connect`'s `done` message names the manual accounts its broker restart locked. */
export type BitwardenConnectResult = { ok: true; message: string } | (AddonScriptFailure & { retryAfter?: number | null });

/**
 * `vault.sh sync --json` (CR 0028 R4). `recent`: the reply is the last sync's, from within 30
 * seconds. Another sync running is the failure `busy`; the broker down is `broker_down`.
 */
export type BitwardenSyncResult = AddonScriptResult<{ synced: string[]; recent: boolean }>;

export type EmailSecurity = 'tls' | 'starttls' | 'plain';

export type EmailProviderId = 'icloud' | 'gmail' | 'fastmail' | 'yahoo' | 'other';

/** One account as the connect sheet sends it. A null `password` keeps the stored one. */
export interface EmailAccountInput {
  slug: string;
  host: string;
  port: number;
  security: EmailSecurity;
  user: string;
  address: string;
  password: string | null;
}

/** A mailbox the server lists. `messages` is null when the server did not say. */
export interface EmailMailbox {
  name: string;
  messages: number | null;
  specialUse: string[];
}

export type EmailMailboxesResult = AddonScriptResult<{ mailboxes: EmailMailbox[] }>;

export interface EmailSettingsInput {
  /** `YYYY-MM-DD`; `1970-01-01` is everything. */
  since: string;
  attachments: boolean;
  drafts: boolean;
}

export type EmailAccountState = 'waiting' | 'indexed' | 'login_refused' | 'unreachable' | 'left_out';

export interface EmailAccount {
  slug: string;
  host: string;
  port: number;
  security: EmailSecurity;
  user: string;
  address: string;
  mailboxes: string[];
  passwordSet: boolean;
  state: EmailAccountState;
  detail: string | null;
  indexedAt: string | null;
  /** The account's messages in the index, from the stack's `run email status`; null when unknown. */
  messages: number | null;
}

export interface EmailOverview {
  available: boolean;
  enabled: boolean;
  drafts: boolean;
  since: string | null;
  attachments: boolean;
  accounts: EmailAccount[];
  lastPass: { at: string; inScope: number } | null;
  passOwed: boolean;
  readError: string | null;
}

/**
 * Options for an add-on install. `access` is the first connection's access. `remote` is Actual
 * only: the add-on is off, so the install turns it on without this Mac's server and connects
 * that budget, with the progress view showing the steps. `email.account` is the slug the first
 * install connects.
 */
export interface AddonInstallOptions {
  access?: TwentyAccess;
  remote?: ActualConnectInput;
  email?: { account: string };
  /**
   * When the add-on needs more memory than the engine has and the engine can grow, restart the
   * engine at a size that fits before installing (ADR 0055 §3).
   */
  makeRoom?: boolean;
  /**
   * Main only, for test runs: fails this step as it starts. The IPC handler never sets it.
   */
  failAt?: AddonStepId;
}
