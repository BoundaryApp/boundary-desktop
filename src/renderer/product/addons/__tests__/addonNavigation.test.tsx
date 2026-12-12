import React from 'react';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfferedService, SharedServicesView, SharingCircle } from '../../../../../packages/circles/src/shared/sharedServices';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { AddonDetail } from '../AddonDetail';
import {
  clearAddonPageRequest,
  openAddonPage,
  openTwenty,
  resetAddonPageRequests,
  sharedRowId,
  takeAddonPage,
  useAddonPageRequest,
} from '../addonNavigation';
import { reloadSharedServices } from '../useSharedServices';
import { actualListing, listing, localWorkspace, mainStore, stubAddons, vikunjaListing } from './addonFixtures';

const family: SharingCircle = {
  service: 'twenty.main',
  credential: 'member',
  ownerSignIn: null,
  handout: false,
  circle: 'c1',
  circleName: 'Family',
  offer: null,
  members: [{ identity: 'bo', name: 'Bo', level: null, callsToday: 0, offline: false }],
};

const adasTwenty: OfferedService = {
  circle: 'c1',
  circleName: 'Family',
  provider: 'ada',
  providerName: 'Ada',
  online: true,
  service: 'twenty.main',
  name: 'Twenty',
  credential: 'member',
  levels: ['read'],
  available: true,
  slug: null,
  direct: false,
  trusted: false,
};

async function stubCircles(view: SharedServicesView) {
  stubElectronAPI({
    circles: {
      services: vi.fn(async () => ({ success: true, view })),
      onServicesChanged: vi.fn((): (() => void) => () => undefined),
      onState: vi.fn((): (() => void) => () => undefined),
    },
  });
  // The view is one store for the renderer; read it again for this test's Circles.
  await reloadSharedServices();
}

afterEach(() => resetAddonPageRequests());

describe('Add-on page requests', () => {
  it('opens the asked add-on’s page once per request', () => {
    expect(takeAddonPage()).toBeNull();
    openTwenty({ row: 'x' });
    expect(takeAddonPage()).toBe('twenty');
    expect(takeAddonPage()).toBeNull();
    openAddonPage('actual');
    expect(takeAddonPage()).toBe('actual');
  });

  it('drops a row and a share nothing took', () => {
    const { result } = renderHook(() => useAddonPageRequest());
    act(() => openTwenty({ row: 'x', share: { service: 'twenty.main', circle: 'c1' } }));
    expect(result.current).toMatchObject({ row: 'x', share: { circle: 'c1' }, seq: 1 });
    act(() => clearAddonPageRequest());
    expect(result.current).toEqual({ addon: 'twenty', row: null, share: null, seq: 1 });
  });
});

describe('Twenty’s page from a link', () => {
  it('focuses the From your Circles row a link asked for, and lets go of it', async () => {
    stubAddons([listing()], { workspaces: [] });
    await stubCircles({ sharing: [], offered: [adasTwenty] });
    const { result } = renderHook(() => useAddonPageRequest());
    openTwenty({ row: sharedRowId.offered(adasTwenty) });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: 'Ada’s Twenty in Family' });
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(result.current.row).toBeNull();
  });

  it('opens the share sheet at the Circle a link asked for', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace()] });
    await stubCircles({ sharing: [family], offered: [] });
    openTwenty({ share: { service: 'twenty.main', circle: 'c1' } });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const sheet = await screen.findByRole('dialog');
    expect(sheet.textContent).toContain('Bo');
  });

  it('forgets an unused request when the page closes', async () => {
    stubAddons([listing()], { workspaces: [] });
    await stubCircles({ sharing: [], offered: [] });
    const { result } = renderHook(() => useAddonPageRequest());
    openTwenty({ row: 'twenty-offered-gone' });
    const { unmount } = render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    unmount();
    expect(result.current.row).toBeNull();
  });
});

// ADR 0076: a Circle's Shared rows for budgets and list stores open their own add-on's page.
describe('Another add-on’s page from a link', () => {
  const budget = { slug: 'home', server: 'local', local: true, syncId: 'home-1', access: 'read' as const, state: 'ok' as const };
  const actualOverview = { enabled: true, local: true, localSetUp: true, budgets: [budget], statusError: null as string | null };

  it('opens the share sheet on the budget and at the Circle a link asked for', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    await stubCircles({ sharing: [{ ...family, service: 'actual.home', credential: 'instance' }], offered: [] });
    openAddonPage('actual', { share: { service: 'actual.home', circle: 'c1' } });
    render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const sheet = await screen.findByRole('dialog');
    expect(sheet.textContent).toContain('Share budget-home with a Circle');
    expect(sheet.textContent).toContain('Bo');
  });

  it('focuses the From your Circles row a link asked for on Todo lists’ page', async () => {
    stubAddons([vikunjaListing(true, true, { listStores: true })], { vikunjaStores: [mainStore] });
    const adasLists = { ...adasTwenty, service: 'vikunja.main', name: 'Todo lists' };
    await stubCircles({ sharing: [], offered: [adasLists] });
    const { result } = renderHook(() => useAddonPageRequest());
    openAddonPage('vikunja', { row: sharedRowId.offered(adasLists) });
    render(<AddonDetail id="vikunja" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: 'Ada’s Todo lists in Family' });
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(result.current.row).toBeNull();
  });

  it('forgets an unused request when another add-on’s page closes', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    await stubCircles({ sharing: [], offered: [] });
    const { result } = renderHook(() => useAddonPageRequest());
    openAddonPage('actual', { row: 'actual-offered-gone' });
    const { unmount } = render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    unmount();
    expect(result.current.row).toBeNull();
  });
});
