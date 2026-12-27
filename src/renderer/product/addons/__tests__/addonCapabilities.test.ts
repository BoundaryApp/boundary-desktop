import { describe, expect, it, vi } from 'vitest';
import { ADDON_IDS, type AddonId, type AddonListing } from '../../../../shared/types/addons';
import { ADDON_CAPABILITIES, canOpen, isTwoWay } from '../addonCapabilities';
import { SETUP_WAYS } from '../addonCopy';
import { openAddon } from '../AddonDetail';
import { addonStoreItem } from '../storeItems';
import {
  actualListing,
  bitwardenListing,
  emailAliasListing,
  emailListing,
  lightragListing,
  listing,
  n8nListing,
  vikunjaListing,
} from './addonFixtures';

const opened = vi.hoisted(() => {
  const calls: string[] = [];
  /** An opener that notes which add-on it opened and shows no line. */
  const opener =
    (fixed?: string) =>
    async (id?: string): Promise<string | null> => {
      calls.push(fixed ?? id ?? '');
      return null;
    };
  return { calls, opener };
});
vi.mock('../useActual', async (orig) => ({
  ...(await orig<object>()),
  openActual: opened.opener('actual'),
}));
vi.mock('../VikunjaDetail', async (orig) => ({
  ...(await orig<object>()),
  openVikunja: opened.opener('vikunja'),
}));
vi.mock('../useStoreItems', async (orig) => ({
  ...(await orig<object>()),
  openBuiltinAddon: opened.opener(),
}));
vi.mock('../useTwenty', async (orig) => ({
  ...(await orig<object>()),
  openLocalTwenty: opened.opener('twenty'),
}));

const INSTALLED: Record<AddonId, AddonListing> = {
  twenty: listing({}, true),
  actual: actualListing(true),
  bitwarden: bitwardenListing(true),
  email: emailListing(true),
  vikunja: vikunjaListing(true),
  n8n: n8nListing(true),
  lightrag: lightragListing(true),
  'email-alias': emailAliasListing(true),
};

describe('ADDON_CAPABILITIES', () => {
  it('has a row for every add-on id', () => {
    expect(Object.keys(ADDON_CAPABILITIES).sort()).toEqual([...ADDON_IDS].sort());
  });

  it('words both ways for exactly the add-ons that can go either way', () => {
    const twoWay = ADDON_IDS.filter((id) => ADDON_CAPABILITIES[id].twoWay !== 'never');
    expect(twoWay.sort()).toEqual(Object.keys(SETUP_WAYS).sort());
  });

  it('asks which way for Todo lists only on a stack with list stores', () => {
    expect(isTwoWay('vikunja', vikunjaListing())).toBe(false);
    expect(isTwoWay('vikunja', vikunjaListing(false, false, { listStores: true }))).toBe(true);
    expect(isTwoWay('twenty')).toBe(true);
    expect(isTwoWay('bitwarden')).toBe(false);
  });

  it.each(ADDON_IDS)('agrees on whether %s opens: the store card, the install page and Open', async (id) => {
    opened.calls.length = 0;
    await openAddon(INSTALLED[id]);
    expect(opened.calls.length === 1).toBe(canOpen(id));
    expect(addonStoreItem(INSTALLED[id], null, []).state).toEqual({ kind: 'on', canOpen: canOpen(id) });
  });

  it('opens Twenty, Actual, Todo lists, n8n and LightRAG, and not Bitwarden or Email', () => {
    expect(ADDON_IDS.filter(canOpen).sort()).toEqual(['actual', 'lightrag', 'n8n', 'twenty', 'vikunja']);
  });
});
