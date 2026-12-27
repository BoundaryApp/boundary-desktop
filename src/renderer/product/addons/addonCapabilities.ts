import type { AddonId, AddonListing, TwentyAccess } from '../../../shared/types/addons';
import { ACTUAL_ACCESS_HELP, engineDown, TWENTY_INSTALL_ACCESS_HELP } from './addonCopy';

// What the store and detail pages do for each add-on. Keyed by id, so a new add-on fails the
// type check until it has a row.

export interface AddonCapabilities {
  /**
   * What the store's Get does when the add-on doesn't ask which way first: the install sheet,
   * the add-on's own page, Email's connect sheet, which installs once an account has mailboxes, or
   * Email aliases' connect sheet, which turns it on once the first account's key passed.
   */
  get: 'sheet' | 'page' | 'email-sheet' | 'alias-sheet';
  /** Where Turn on runs for an add-on with data from before: the store's sheet, or its own page. */
  turnOn: 'sheet' | 'page';
  /** The access choice the install sheet asks, with where it starts and its help; null asks none. */
  access: { initial: TwentyAccess; help: Record<TwentyAccess, string> } | null;
  /** What Open starts in the browser, or null when there's nothing to open. */
  opens: 'twenty' | 'actual' | 'vikunja' | 'builtin' | null;
  /**
   * Whether it can run on this Mac or connect to one the person already runs (store decision 14).
   * `list-stores`: only on a stack with list stores, which the listing says.
   */
  twoWay: 'always' | 'never' | 'list-stores';
  /**
   * Whether its install can restart the container engine larger first when memory is short
   * (ADR 0055 §3). Only Twenty's installer does; phase 2 of the ADR adds the others.
   */
  makeRoom: boolean;
}

export const ADDON_CAPABILITIES: Record<AddonId, AddonCapabilities> = {
  twenty: {
    get: 'sheet',
    turnOn: 'sheet',
    access: { initial: 'write', help: TWENTY_INSTALL_ACCESS_HELP },
    opens: 'twenty',
    twoWay: 'always',
    makeRoom: true,
  },
  actual: {
    get: 'sheet',
    turnOn: 'sheet',
    // A budget is financial data, so Actual starts at Look things up (decision 21).
    access: { initial: 'read', help: ACTUAL_ACCESS_HELP },
    opens: 'actual',
    twoWay: 'always',
    makeRoom: false,
  },
  // Bitwarden does nothing without an account, so Get happens on its page, beside the sheet.
  bitwarden: { get: 'page', turnOn: 'sheet', access: null, opens: null, twoWay: 'never', makeRoom: false },
  // Email's Turn on is `enable` with the stored accounts, so its page runs it.
  email: { get: 'email-sheet', turnOn: 'page', access: null, opens: null, twoWay: 'never', makeRoom: false },
  // Todo lists' agents' access follows the tokens `init` mints, so there's nothing to ask.
  vikunja: { get: 'page', turnOn: 'page', access: null, opens: 'vikunja', twoWay: 'list-stores', makeRoom: false },
  // n8n and LightRAG open on ports Boundary assigns, not one the catalog names.
  n8n: { get: 'page', turnOn: 'page', access: null, opens: 'builtin', twoWay: 'never', makeRoom: false },
  lightrag: { get: 'page', turnOn: 'page', access: null, opens: 'builtin', twoWay: 'never', makeRoom: false },
  'email-alias': { get: 'alias-sheet', turnOn: 'page', access: null, opens: null, twoWay: 'never', makeRoom: false },
};

/** The add-ons whose `twoWay` isn't `never`, which SETUP_WAYS words. A test keeps the two in step. */
export type TwoWayAddon = 'twenty' | 'actual' | 'vikunja';

export function isTwoWay(id: AddonId, listing?: AddonListing | null): id is TwoWayAddon {
  const { twoWay } = ADDON_CAPABILITIES[id];
  return twoWay === 'always' || (twoWay === 'list-stores' && Boolean(listing?.listStores));
}

/**
 * Short of memory only, on an engine that can grow, for an add-on whose install makes room:
 * Install restarts the engine larger first (ADR 0055 §3).
 */
export function canMakeRoom(listing: AddonListing): boolean {
  const { fit } = listing;
  return (
    ADDON_CAPABILITIES[listing.entry.id].makeRoom &&
    !engineDown(listing) &&
    fit.memory === 'over' &&
    fit.disk !== 'over' &&
    fit.port !== 'over' &&
    fit.suggestedEngineMiB !== null
  );
}

/** Whether an installed add-on has something to open. */
export const canOpen = (id: AddonId): boolean => ADDON_CAPABILITIES[id].opens !== null;
