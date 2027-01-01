import type {
  ActualOverview,
  AddonId,
  AddonInstallSnapshot,
  AddonListing,
  BitwardenOverview,
  EmailOverview,
  TwentyWorkspace,
} from '../../../shared/types/addons';
import { bitwardenAttention } from './useBitwarden';
import { emailAttention } from './useEmail';
import { ADDON_FACTS, engineDown, inProgress, overallPercent, updateFailure, waitingForRestart } from './addonCopy';
import { canMakeRoom, canOpen } from './addonCapabilities';

// What the add-on store shows for each entry (docs/addon-store-ux-study/spec.md), from the catalog.

export type StoreCategory = 'work' | 'money' | 'knowledge' | 'automation';

/** Category names and the hue of their icon tiles, in sidebar order. */
export const STORE_CATEGORIES: Record<StoreCategory, { name: string; hue: number }> = {
  work: { name: 'Work & CRM', hue: 250 },
  money: { name: 'Money', hue: 145 },
  knowledge: { name: 'Knowledge', hue: 205 },
  automation: { name: 'Automation', hue: 25 },
};

export type StoreKey = AddonId;

/**
 * The store's state for one entry, which sets the card's action and the tile's mark. `view`
 * states have no action of their own, so the card opens the detail page.
 */
export type StoreState =
  | { kind: 'get' }
  | { kind: 'installing'; percent: number }
  | { kind: 'removing' }
  /** An update under way. The add-on's page stays open while it runs. */
  | { kind: 'updating'; percent: number }
  | { kind: 'restart' }
  | { kind: 'start' }
  | { kind: 'on'; canOpen: boolean }
  | { kind: 'off-data' }
  | {
      kind: 'view';
      line: string;
      tone: 'muted' | 'warn' | 'danger' | 'ok';
      /** Set up here in some form (connected elsewhere, or a run to look at), so it's on Services. */
      ours?: boolean;
      /** Installed here, whatever `line` says went wrong. */
      installed?: boolean;
    };

export interface StoreItem {
  key: StoreKey;
  name: string;
  summary: string;
  category: StoreCategory;
  /** Engine memory it reserves, when the catalog says. */
  reserveMiB: number | null;
  /** True when nothing it stores leaves this Mac. */
  staysLocal: boolean;
  /** False only while it isn't installed and the engine lacks the memory, disk or port it needs. */
  fits: boolean;
  /** Words people search with that its name and summary don't contain. */
  keywords: string[];
  state: StoreState;
  /** A newer version is on offer. */
  updateAvailable: boolean;
  /** Something needs the person, such as a connected budget whose sign-in stopped working. */
  attention: boolean;
  /** A first question to ask once it's on. */
  tryAsking: string | null;
}

/** Facts the catalog doesn't carry yet (spec, Needs from the stack). */
const FACTS: Record<
  StoreKey,
  { category: StoreCategory; staysLocal: boolean; tryAsking: string | null; keywords: string[] }
> = {
  twenty: {
    category: 'work',
    staysLocal: true,
    tryAsking: ADDON_FACTS.twenty.tryAsking,
    keywords: ['crm', 'contacts', 'customers', 'people', 'sales', 'deals', 'leads', 'companies', 'pipeline'],
  },
  actual: {
    category: 'money',
    staysLocal: true,
    tryAsking: ADDON_FACTS.actual.tryAsking,
    keywords: ['budget', 'budgets', 'money', 'finance', 'spending', 'transactions', 'accounts', 'expenses', 'ynab'],
  },
  bitwarden: {
    category: 'work',
    staysLocal: false,
    tryAsking: ADDON_FACTS.bitwarden.tryAsking,
    keywords: ['passwords', 'logins', 'vault', 'vaultwarden', 'password manager', 'sign in', '2fa', 'credentials'],
  },
  email: {
    category: 'work',
    staysLocal: true,
    tryAsking: ADDON_FACTS.email.tryAsking,
    keywords: ['email', 'mail', 'inbox', 'imap', 'gmail', 'icloud', 'fastmail', 'yahoo', 'proton'],
  },
  vikunja: {
    category: 'work',
    staysLocal: true,
    tryAsking: ADDON_FACTS.vikunja.tryAsking,
    keywords: ['todo', 'todos', 'to-do', 'tasks', 'vikunja', 'checklist', 'reminders', 'kanban', 'caldav'],
  },
  n8n: {
    category: 'automation',
    staysLocal: false,
    tryAsking: ADDON_FACTS.n8n.tryAsking,
    keywords: ['workflows', 'zapier', 'schedule', 'webhooks', 'cron', 'integrations'],
  },
  lightrag: {
    category: 'knowledge',
    staysLocal: true,
    tryAsking: ADDON_FACTS.lightrag.tryAsking,
    keywords: ['rag', 'documents', 'files', 'pdf', 'graph', 'neo4j', 'notes'],
  },
  'email-alias': {
    category: 'work',
    staysLocal: false,
    tryAsking: ADDON_FACTS['email-alias'].tryAsking,
    keywords: ['email', 'alias', 'aliases', 'simplelogin', 'addy', 'anonaddy', 'hide my email', 'sign up', 'privacy', 'spam'],
  },
};

/** Installed here or set to run: what the Installed page lists and counts. */
export function isInstalled(state: StoreState): boolean {
  if (state.kind === 'view') return Boolean(state.installed);
  return ['installing', 'removing', 'updating', 'restart', 'start', 'on', 'off-data'].includes(state.kind);
}

/**
 * On the Services screen's Add-ons row: installed or set to run, connected to an account
 * elsewhere, being turned on or off, or a run that needs a look. Not what's only for sale.
 */
export function onServicesHome(item: StoreItem): boolean {
  const s = item.state;
  return isInstalled(s) || item.attention || (s.kind === 'view' && Boolean(s.ours));
}

/** The line for an add-on used only through accounts on other servers. */
const CONNECTED = 'Connected';

/** What the store reads about an add-on beyond its listing and install run. */
interface Overviews {
  workspaces: TwentyWorkspace[] | null;
  actual: ActualOverview | null;
  bitwarden: BitwardenOverview | null;
  email: EmailOverview | null;
}

/**
 * Per add-on: whether it has something connected elsewhere (`remote`), data from before here
 * (`offData`, such as Twenty's workspace files or Actual's index rows and stored password), and
 * whether something needs the person.
 */
const READS: Record<
  AddonId,
  {
    connections(listing: AddonListing, o: Overviews): { remote: boolean; offData: boolean };
    attention(o: Overviews): boolean;
  }
> = {
  twenty: {
    connections: (_, { workspaces }) => ({
      remote: Boolean(workspaces?.some((w) => !w.local)),
      offData: Boolean(workspaces?.some((w) => w.local)),
    }),
    attention: () => false,
  },
  actual: {
    connections: (_, { actual }) => ({
      remote: Boolean(actual?.budgets.some((b) => !b.local)),
      offData: Boolean(actual?.localSetUp),
    }),
    attention: ({ actual }) =>
      Boolean(actual?.budgets.some((b) => b.state !== null && b.state !== 'ok' && b.state !== 'server_off')),
  },
  // Bitwarden's accounts live on Bitwarden's servers; their files stay here while it's off.
  bitwarden: {
    connections: (_, { bitwarden }) => ({ remote: false, offData: Boolean(bitwarden?.accounts.length) }),
    attention: ({ bitwarden }) => bitwardenAttention(bitwarden),
  },
  // Email's accounts and index stay here while it's off.
  email: {
    connections: (_, { email }) => ({ remote: false, offData: Boolean(email?.accounts.length) }),
    attention: ({ email }) => emailAttention(email),
  },
  // Todo lists' lists stay in the shared database while it's off. Todo lists used only through
  // list stores on other servers reads as connected.
  vikunja: {
    connections: (listing) => ({ remote: Boolean(listing.remoteOnly), offData: Boolean(listing.dataLeft) }),
    attention: () => false,
  },
  // n8n's workflows stay in its data folder.
  n8n: {
    connections: (listing) => ({ remote: false, offData: Boolean(listing.dataLeft) }),
    attention: () => false,
  },
  // LightRAG's index and graph stay too, but `remove` can't delete them, so off is plain off.
  lightrag: {
    connections: () => ({ remote: false, offData: false }),
    attention: () => false,
  },
  // Email aliases' accounts stay stored while it's off.
  'email-alias': {
    connections: (listing) => ({ remote: false, offData: Boolean(listing.dataLeft) }),
    attention: () => false,
  },
};

/** The card's state for a catalog add-on: a run under way first, then installed, then the fit. */
function addonStoreState(listing: AddonListing, install: AddonInstallSnapshot | null, o: Overviews): StoreState {
  if (updateFailure(install) === 'stuck') {
    return { kind: 'view', line: 'Update failed', tone: 'danger', ours: true, installed: listing.installed };
  }
  if (inProgress(install)) {
    if (install.error) {
      return { kind: 'view', line: install.kind === 'remove' ? 'Removal failed' : 'Install failed', tone: 'danger', ours: true };
    }
    if (install.kind === 'remove') return { kind: 'removing' };
    if (install.kind === 'update') return { kind: 'updating', percent: overallPercent(install) };
    if (waitingForRestart(install)) return { kind: 'restart' };
    return { kind: 'installing', percent: overallPercent(install) };
  }
  if (listing.installed && listing.stopped) return { kind: 'start' };
  if (listing.installed) return { kind: 'on', canOpen: canOpen(listing.entry.id) };
  // Connected budgets on other servers run Actual's MCP containers here, so it's on; without
  // this Mac's server there's nothing to open.
  if (listing.entry.id === 'actual' && o.actual?.enabled && o.actual.budgets.some((b) => !b.local)) {
    return { kind: 'on', canOpen: false };
  }
  if (listing.leftover) return { kind: 'view', line: 'Install didn’t finish', tone: 'warn', ours: true };
  const { remote, offData } = READS[listing.entry.id].connections(listing, o);
  if (remote) return { kind: 'view', line: CONNECTED, tone: 'ok', ours: true };
  if (offData) return { kind: 'off-data' };
  if (engineDown(listing)) return { kind: 'view', line: 'Stack not running', tone: 'muted' };
  // Its page offers Make room and install; the store's Get sheet doesn't make room.
  if (canMakeRoom(listing)) return { kind: 'view', line: 'Needs more memory', tone: 'warn' };
  if (listing.fit.verdict === 'over') return { kind: 'view', line: 'Won’t fit', tone: 'danger' };
  return { kind: 'get' };
}

export function addonStoreItem(
  listing: AddonListing,
  install: AddonInstallSnapshot | null,
  workspaces: TwentyWorkspace[] | null,
  actual: ActualOverview | null = null,
  bitwarden: BitwardenOverview | null = null,
  email: EmailOverview | null = null
): StoreItem {
  const { entry } = listing;
  const o: Overviews = { workspaces, actual, bitwarden, email };
  return {
    key: entry.id,
    name: entry.name,
    summary: entry.summary,
    reserveMiB: entry.reserveMiB,
    // With the engine down nothing is known, so the Fits filter doesn't hide it.
    fits: listing.installed || engineDown(listing) || listing.fit.verdict !== 'over' || canMakeRoom(listing),
    state: addonStoreState(listing, install, o),
    updateAvailable: listing.offer !== null,
    attention: READS[entry.id].attention(o),
    ...FACTS[entry.id],
  };
}

/**
 * Discover's shelves (spec decision 8): the first item not yet installed is featured, and
 * a category gets a shelf of its own only with two or more items; the rest share one.
 */
export function discoverShelves(items: StoreItem[]): {
  featured: StoreItem | null;
  categories: { category: StoreCategory; items: StoreItem[] }[];
  rest: StoreItem[];
} {
  const featured = items.find((i) => !isInstalled(i.state)) ?? null;
  const others = items.filter((i) => i !== featured);
  const categories = (Object.keys(STORE_CATEGORIES) as StoreCategory[])
    .map((category) => ({ category, items: others.filter((i) => i.category === category) }))
    .filter((c) => c.items.length >= 2);
  const shelved = new Set(categories.flatMap((c) => c.items));
  return { featured, categories, rest: others.filter((i) => !shelved.has(i)) };
}
