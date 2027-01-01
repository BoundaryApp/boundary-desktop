import type { AddonFit } from '../../../shared/addonFit';
import type {
  AddonCatalogEntry,
  AddonId,
  AddonInstallSnapshot,
  AddonListing,
  AddonStep,
  AddonStepId,
  ActualAccess,
  TwentyAccess,
  TwentyWorkspace,
  VikunjaAccess,
} from '../../../shared/types/addons';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { TwoWayAddon } from './addonCapabilities';
import { THIS_HOST, THIS_HOST_TITLE } from '../thisHost';

/** An add-on's state and the button that brings it back, said the same on every screen. */
export const ADDON_STATE_TEXT = { installing: 'Installing', updating: 'Updating', updateAvailable: 'Update available', offDataKept: 'Off · data kept', turnOn: 'Turn on' } as const;

// Words and figures for the Add-ons screens (docs/addons-ux-study/prototype.html). Memory is
// in GiB, as the engine's size is set; downloads and disk are decimal GB, as Finder shows them.

/** The add-on store's name rule (ADDON_SLUG), as every connect sheet words it. */
export const ADDON_SLUG_RULE = 'Start the name with a letter, and use up to 31 lowercase letters, numbers and dashes.';

const ENTRY_PREFIX = { twenty: 'crm', actual: 'budget' } as const;

/** What agents see a connected workspace or budget as: the stack's entry name, such as `crm-work`. */
export const entryName = (addon: keyof typeof ENTRY_PREFIX, slug: string): string => `${ENTRY_PREFIX[addon]}-${slug}`;

/** One decimal: `2208` MiB → `2.2`. */
export const memGB = (mib: number): string => (Math.round((mib / 1024) * 10) / 10).toFixed(1);
export const bytesGB = (bytes: number): string => (Math.round(bytes / 1e8) / 10).toFixed(1);
/** Whole GB for engine sizes the user picks: `16384` → `16`. */
export const wholeGB = (mib: number): string => String(Math.round(mib / 1024));

/** What only the stack's docs say about an add-on, which the catalog doesn't carry. */
interface AddonFacts {
  /** "Open Twenty", "Sign in to Twenty". */
  shortName: string;
  tools: { lead: string; names: string[] } | null;
  setupDetail: string;
  tryAsking: string | null;
  /** The stack `.env` key holding the generated sign-in password, until Passwords & Logins does. */
  passwordEnvKey: string | null;
  /** What the finished install says in place of the agents' tools, for an add-on agents don't reach. */
  doneLine?: string;
  /** The setup step's name, when it isn't "First-time setup". */
  setupName?: string;
  /** The removal's step that disconnects accounts, for an add-on that has one. */
  disconnect?: { name: string; detail: string };
  /** What the removal's delete-data step deletes. */
  deletedData: string;
}

export const ADDON_FACTS: Record<AddonId, AddonFacts> = {
  twenty: {
    shortName: 'Twenty',
    // ../assistant docs/crm.md, "What Hermes sees" and the profile table.
    tools: {
      lead: '7 tools per workspace. Every record change goes through execute_tool. Unattended runs, such as scheduled tasks, get the read-only key whatever you choose here.',
      names: ['execute_tool', 'get_tool_catalog', '5 more'],
    },
    setupDetail:
      'Database migrations, a workspace, the owner account, and a read-only and a read-write key for agents',
    tryAsking: 'Who did I meet from Acme last month?',
    passwordEnvKey: 'TWENTY_PASSWORD',
    deletedData: 'Postgres data and attachments',
  },
  actual: {
    shortName: 'Actual',
    // ../assistant addons/actual/addon.json: 18 read tools, and 32 write tools with Make changes.
    tools: {
      lead: 'Per budget: 18 tools to look things up, and 32 more that make changes when you allow it. Unattended runs get only the read-only tools.',
      names: ['get-transactions', 'monthly-summary', 'budget-vs-actual', '15 more'],
    },
    setupDetail: 'A generated server password and a first budget',
    tryAsking: 'How much did I spend on groceries last month?',
    passwordEnvKey: null,
    disconnect: {
      name: `Disconnecting ${THIS_HOST}’s budgets`,
      detail: 'Their entries and stored sign-ins. Budgets on other servers stay',
    },
    deletedData: `${THIS_HOST_TITLE}’s server and its budgets`,
  },
  bitwarden: {
    shortName: 'Bitwarden',
    // ../assistant addons/bitwarden/addon.json, vaultBackend: logins reach the agent through
    // browser_vault, and these two tools ask for a login and hand one back.
    tools: {
      lead: 'The agent lists and fills logins from the folder through the browser’s vault tool, and never sees a password. Chats on the default and browser profiles get these; scheduled jobs and the API profile don’t.',
      names: ['bitwarden_request_access', 'bitwarden_release_access'],
    },
    setupDetail: 'The agents’ tools, without restarting the assistant',
    tryAsking: 'Sign in to my electricity account and download last month’s bill.',
    passwordEnvKey: null,
    disconnect: {
      name: 'Disconnecting the accounts',
      detail: 'Their API keys, master passwords and bw data. Nothing in Bitwarden changes',
    },
    deletedData: 'The add-on’s store and the broker’s data',
  },
  email: {
    shortName: 'Email',
    tools: null,
    setupDetail: 'The indexer reads the mailboxes you chose',
    tryAsking: 'What did Pat say about the venue?',
    passwordEnvKey: null,
    setupName: 'First pass started',
    deletedData: 'The index, the drafts queue and the stored passwords',
  },
  vikunja: {
    shortName: 'Todo lists',
    // ../assistant docs/todo.md, "Two tokens, enforced by Vikunja" (Vikunja 2.9.1).
    tools: {
      lead: '30 tools on the default and browser profiles to read and change lists, tasks, labels and comments. Unattended runs get the 14 read-only ones.',
      names: ['tasks_list', 'tasks_create', 'tasks_update', 'projects_list', '26 more'],
    },
    setupDetail: 'The database schema, the account and the agents’ two tokens',
    tryAsking: 'Add “renew passport” to my todo list, due Friday.',
    passwordEnvKey: null,
    deletedData: 'Every list and task, the vikunja database schema and attachments',
  },
  n8n: {
    shortName: 'n8n',
    // ../assistant addons/n8n/addon.json: exposesToAgent false, and n8n-import generates its credentials.
    tools: null,
    setupDetail: 'The starter workflows and their credentials, on the first start',
    tryAsking: null,
    passwordEnvKey: null,
    doneLine: 'Agents don’t reach n8n. Open it and create the owner account to build workflows.',
    deletedData: 'Workflows, credentials, run history and research reports',
  },
  lightrag: {
    shortName: 'LightRAG',
    // ../assistant addons/lightrag/addon.json `mcp.tools`, all read-only.
    tools: {
      lead: '5 read-only tools on the default, browser and API profiles. The tools that change the knowledge graph aren’t registered.',
      names: ['query_document', 'get_documents', 'get_pipeline_status', '2 more'],
    },
    setupDetail: 'The agents’ tools, without restarting the assistant',
    tryAsking: 'What do my documents say about the lease renewal?',
    passwordEnvKey: null,
    deletedData: 'The add-on’s settings. The index and graph stay',
  },
  'email-alias': {
    shortName: 'Email aliases',
    // ../assistant addons/email-alias/addon.json `mcp.tools` and `mcp.profiles`: default and browser.
    tools: {
      lead: '3 tools per account, for the Assistant and its browser. It makes an alias without asking you first. Other agents and scheduled jobs don’t get them.',
      names: ['alias_create', 'alias_list', 'alias_disable'],
    },
    setupDetail: 'The agents’ tools, without restarting the assistant',
    tryAsking: 'Sign me up for example.com with an email alias.',
    passwordEnvKey: null,
    deletedData: 'The connected accounts and their API keys. Aliases stay on the service',
  },
};

/** What agents may do in a workspace. */
export const ACCESS_LABEL: Record<TwentyAccess, string> = { read: 'Look things up', write: 'Make changes' };

/** Help under each access setting when Twenty is installed here. */
export const TWENTY_INSTALL_ACCESS_HELP: Record<TwentyAccess, string> = {
  read: 'Search people, companies and deals. Agents can still link a note to a record, but can’t create or change people, companies, deals or notes.',
  write:
    'Agents create, update and archive records. They can’t delete records for good or change workspace settings.',
};

/** Help under each access setting when a hosted Twenty workspace is connected. */
export const TWENTY_CONNECT_ACCESS_HELP: Record<TwentyAccess, string> = {
  read: 'Uses the read-only key. What it can still change depends on its role in Twenty.',
  write: 'Uses the read-write key.',
};

/** Help under each access setting for an Actual budget. */
export const ACTUAL_ACCESS_HELP: Record<ActualAccess, string> = {
  read: 'Chats get only the read-only tools for this budget.',
  write: 'Chats also get the tools that add, change and delete transactions, categories and rules.',
};

export const PASSWORD_COPIED = `Password copied. ${APP_NAME} clears it from the clipboard in 60 seconds.`;

export const OWNER_PASSWORD_COPIED = `Owner password copied. ${APP_NAME} clears it from the clipboard in 60 seconds.`;

/** Which of a hosted workspace's two keys Boundary holds. */
export function keysText(w: Pick<TwentyWorkspace, 'hasReadKey' | 'hasWriteKey'>): string {
  if (w.hasReadKey && w.hasWriteKey) return 'read-only and read-write keys';
  if (w.hasWriteKey) return 'read-write key only';
  if (w.hasReadKey) return 'read-only key only';
  return 'no keys';
}

/** The pill while an installed add-on's server isn't running. */
const NOT_RUNNING_LABEL = 'Not running';

/** The alert and the detail page's callout for a stopped add-on. */
export function stoppedCopy(name: string): { title: string; body: string } {
  return {
    title: `${name} isn’t running`,
    body: `It’s installed, but its containers aren’t running. Start it to bring its tools back to your agents, or mark it as not installed. Its data stays on ${THIS_HOST} either way.`,
  };
}

/** The detail page's state, and the pill, while the add-on's containers run uninstalled. */
export const LEFTOVER_TITLE = 'Install didn’t finish';

export type PillTone = 'default' | 'brand' | 'ok' | 'warn' | 'destructive' | 'outline';

/**
 * True while an install or removal has started and not finished: running, failed or waiting to
 * restart. A failed update has finished: the add-on is there to use, or its page says it isn't.
 */
export const inProgress = (s: AddonInstallSnapshot | null): s is AddonInstallSnapshot =>
  Boolean(s && !s.done && !(s.kind === 'update' && s.error));

/** A run that's working or waits for its restart. One that failed holds nothing up. */
export const isRunning = (s: AddonInstallSnapshot | null): boolean => inProgress(s) && !s.error;

/**
 * How a failed update left the add-on. `undone`: the earlier version was put back. `stuck`: it
 * wasn't, or didn't start. `unfinished`: the update ended before anything had to be put back.
 * Null for any other run.
 */
export function updateFailure(s: AddonInstallSnapshot | null): 'undone' | 'stuck' | 'unfinished' | null {
  if (s?.kind !== 'update' || !s.error) return null;
  const restore = s.steps.find((step) => step.id === 'restore');
  if (!restore) return 'unfinished';
  return restore.status === 'done' ? 'undone' : 'stuck';
}

/** The sentence for an update that was undone. `running` is false while the add-on is stopped. */
export function undoneText(id: AddonId, version: string, from: string | null, running: boolean): string {
  const earlier = from ? `version ${from}` : 'the earlier version';
  return `The update to ${version} was undone. ${ADDON_FACTS[id].shortName} didn’t start with it, so ${earlier} is ${running ? 'running again' : 'back'} with your data.`;
}

/** The sentence for an add-on whose earlier version didn't start again. */
export function stuckText(id: AddonId, version: string, from: string | null): string {
  return `${ADDON_FACTS[id].shortName} couldn’t start again after the update to ${version} failed. Quit and reopen ${APP_NAME} to start ${from ? `version ${from}` : 'the earlier version'}.`;
}

/** What stops while an add-on updates. */
export function pauseText(id: AddonId): string {
  if (id === 'n8n') return 'n8n stops for about a minute. Workflows that are running end, and scheduled ones wait.';
  if (id === 'vikunja') return 'Todo lists stop for about a minute. Agents can’t use them until they’re back.';
  return `${ADDON_FACTS[id].shortName} stops for about a minute. Agents can’t use it until it’s back.`;
}

const restartStep = (s: AddonInstallSnapshot) => s.steps.find((step) => step.id === 'restart');

export const waitingForRestart = (s: AddonInstallSnapshot | null): boolean =>
  Boolean(s && !s.error && restartStep(s)?.status === 'waiting');

/** No engine figures from a running engine. An engine on a host Boundary doesn't control has none to give. */
export const engineDown = (listing: AddonListing): boolean =>
  listing.facts.measured !== false && listing.facts.engineMiB === 0;

/** The card and detail pill: the install's state first, then installed, then the fit. */
export function addonPill(
  listing: AddonListing,
  install: AddonInstallSnapshot | null,
  hostedCount = 0
): { tone: PillTone; label: string; dot?: boolean } {
  if (updateFailure(install) === 'stuck') return { tone: 'destructive', label: 'Update failed' };
  if (inProgress(install)) {
    const removal = install.kind === 'remove';
    if (install.error) return { tone: 'destructive', label: removal ? 'Removal failed' : 'Install failed' };
    if (waitingForRestart(install)) return { tone: 'warn', label: 'Restart to finish', dot: true };
    if (install.cancelling) return { tone: 'brand', label: removal ? 'Stopping' : 'Cancelling', dot: true };
    return { tone: 'brand', label: removal ? 'Removing' : install.kind === 'update' ? ADDON_STATE_TEXT.updating : ADDON_STATE_TEXT.installing, dot: true };
  }
  if (listing.installed && listing.stopped) return { tone: 'warn', label: NOT_RUNNING_LABEL };
  if (listing.installed) return { tone: 'ok', label: 'On', dot: true };
  if (listing.leftover) return { tone: 'warn', label: LEFTOVER_TITLE };
  if (hostedCount > 0) return { tone: 'ok', label: 'Connected', dot: true };
  if (engineDown(listing)) return { tone: 'outline', label: 'Stack not running' };
  return fitPill(listing.fit);
}

function fitPill(fit: AddonFit): { tone: PillTone; label: string } {
  if (fit.memory === 'over') return { tone: 'destructive', label: 'Needs more memory' };
  if (fit.disk === 'over') return { tone: 'destructive', label: 'Needs more disk' };
  if (fit.port === 'over') return { tone: 'destructive', label: 'Port in use' };
  if (fit.verdict === 'tight') return { tone: 'warn', label: 'Fits, tight' };
  return { tone: 'default', label: `Fits ${THIS_HOST}` };
}

export function stepName(entry: AddonCatalogEntry, id: AddonStepId): string {
  switch (id) {
    case 'check':
      return `Checking ${THIS_HOST}`;
    case 'download':
      return 'Downloading';
    case 'start':
      return `Starting ${entry.name}`;
    case 'answer':
      return 'Checking it answers';
    case 'setup':
      return ADDON_FACTS[entry.id].setupName ?? 'First-time setup';
    case 'connect':
      return 'Connecting the first budget';
    case 'disconnect':
      return ADDON_FACTS[entry.id].disconnect?.name ?? 'Disconnecting';
    case 'restart':
      return 'Restart the assistant';
    case 'stop':
      return `Stopping ${entry.name}`;
    case 'remove-containers':
      return 'Removing its containers';
    case 'delete-data':
      return 'Deleting its database and files';
    case 'delete-keys':
      return 'Removing the owner sign-in and agent keys';
    case 'delete-images':
      return 'Deleting the downloaded images';
    case 'update':
      return `Updating ${entry.name}`;
    case 'restore':
      return 'Putting the earlier version back';
  }
}

/** Whether main can start `version` again: it is on offer, or failed here and is still published. */
export const canRetryUpdate = ({ offer, updateUndone }: AddonListing, version: string): boolean =>
  offer?.version === version || updateUndone?.version === version;

/** The port the add-on publishes on: the one the fit check read from the stack's `.env`, else the catalog default. */
export function listingPort(listing: AddonListing): number | null {
  return listing.facts.port ?? listing.entry.port?.default ?? null;
}

function updateStepDetail(short: string, step: AddonStep, { version, from }: NonNullable<AddonInstallSnapshot['update']>): string {
  const details: Partial<Record<AddonStep['id'], string>> = {
    check: 'The version, and room to download it',
    download: `${short} ${version}`,
    update: `${short} stops, then starts as ${version}`,
    restore: from ? `${short} ${from}` : short,
  };
  return details[step.id] ?? '';
}

export function stepDetail(
  listing: AddonListing,
  step: AddonStep,
  { kind, update }: Pick<AddonInstallSnapshot, 'kind' | 'update'>
): string {
  if (step.status === 'running' && step.detail) return step.detail;
  if (update) return updateStepDetail(ADDON_FACTS[listing.entry.id].shortName, step, update);
  const { entry } = listing;
  const port = listingPort(listing);
  switch (step.id) {
    case 'check':
      return port ? `Memory, disk, port ${port}` : 'Memory and disk';
    case 'download':
      return entry.services.join(', ');
    case 'start':
      return entry.services.length === 1 ? entry.services[0]! : `${entry.services.length} containers`;
    case 'answer':
      return port ? `localhost:${port}` : 'Health check';
    case 'setup':
      return ADDON_FACTS[entry.id].setupDetail;
    case 'connect':
      return 'With Look things up, as budget-<name>-ro';
    case 'disconnect':
      return ADDON_FACTS[entry.id].disconnect?.detail ?? '';
    case 'restart':
      return kind === 'remove' ? 'So agents drop crm-main' : 'So agents can use the new tools';
    case 'stop':
    case 'remove-containers':
      return entry.services.join(', ');
    case 'delete-data':
      return ADDON_FACTS[entry.id].deletedData;
    case 'delete-keys':
      return 'The crm-main workspace file and the owner sign-in';
    case 'delete-images':
    case 'update':
    case 'restore':
      return step.detail ?? '';
  }
}

/** Relative weight of each step in the overall bar, from the prototype. */
const STEP_WEIGHT: Record<AddonStepId, number> = {
  check: 4,
  download: 46,
  start: 12,
  answer: 6,
  setup: 18,
  connect: 10,
  restart: 6,
  disconnect: 10,
  stop: 10,
  'remove-containers': 10,
  'delete-data': 40,
  'delete-keys': 10,
  'delete-images': 20,
  update: 30,
  restore: 10,
};

export function overallPercent(s: AddonInstallSnapshot): number {
  if (s.done && !s.cancelled) return 100;
  let total = 0;
  let done = 0;
  for (const step of s.steps) {
    const weight = STEP_WEIGHT[step.id];
    total += weight;
    if (step.status === 'done') done += weight;
    else if (step.status === 'running' && step.bytes && step.bytes.total > 0) {
      done += weight * Math.min(1, step.bytes.done / step.bytes.total);
    }
  }
  return total ? Math.round((done / total) * 100) : 0;
}

/** What a finished removal did, from the run's steps. Catalog sizes are approximate, so they say "about". */
export function freedText(entry: AddonCatalogEntry, s: AddonInstallSnapshot): string {
  const images = s.steps.find((step) => step.id === 'delete-images');
  let disk = '';
  if (images?.status === 'done') {
    // Any other detail means the run didn't delete all of them as planned, so no size.
    disk = images.kept?.length
      ? ` Deleted its downloaded images except ${images.kept.join(', ')}, which another container uses.`
      : images.detail
        ? ' Deleted its downloaded images.'
        : ` Deleted its downloaded images (about ${bytesGB(entry.downloadBytes)} GB).`;
  }
  const memory = s.steps.some((step) => step.id === 'restart')
    ? ` Freed about ${memGB(entry.reserveMiB)} GB of engine memory.`
    : '';
  return `Its data is deleted.${disk}${memory}`;
}

/** What each way does, for the store's choice and the detail page's two cards. */
export const SETUP_WAYS: Record<TwoWayAddon, { here: string; connect: string; connectFacts: string[]; connectLabel: string }> = {
  actual: {
    here: 'Actual runs beside your assistant with a first budget, connected so agents can look things up. You type nothing.',
    connect: `Agents sign in to an Actual server you already run. Nothing runs on ${THIS_HOST}.`,
    connectFacts: ['Nothing to download', 'Needs the server address and password'],
    connectLabel: 'Connect a budget',
  },
  twenty: {
    here: `Twenty runs in the container engine beside your assistant. Records stay on ${THIS_HOST}. There’s no account to set up: Twenty opens signed in as you.`,
    connect:
      `Your agents use a Twenty that runs somewhere else, such as Twenty’s cloud or your company’s server. Nothing runs on ${THIS_HOST}.`,
    connectFacts: ['No containers', 'No memory', 'Needs an API key'],
    connectLabel: 'Connect a workspace',
  },
  vikunja: {
    here: 'Vikunja runs beside your assistant, with its data in the shared database. Agents and the web app sign in for you.',
    connect: `Agents use a Vikunja you already run, such as your own server or your team’s. Nothing runs on ${THIS_HOST}.`,
    connectFacts: ['No containers', 'No memory', 'Needs an API token'],
    connectLabel: 'Connect a list store',
  },
};

/** What agents may do in a list store, as the Todo lists page and its connect sheet name it. */
export const VIKUNJA_ACCESS_LABEL: Record<VikunjaAccess, string> = { read: 'Read only', write: 'Can make changes' };

/** The figures for running an add-on on this Mac. */
export function hereFacts(entry: AddonCatalogEntry): string[] {
  return [`${memGB(entry.reserveMiB)} GB memory`, `${bytesGB(entry.downloadBytes)} GB download`];
}
