import React from 'react';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfferedService, SharedServicesView, SharingCircle } from '../../../../../packages/circles/src/shared/sharedServices';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { AddonDetail } from '../AddonDetail';
import {
  clearTwentyRequest,
  openTwenty,
  resetTwentyRequests,
  sharedRowId,
  takeTwentyPage,
  useTwentyRequest,
} from '../twentyNavigation';
import { reloadSharedServices } from '../useSharedServices';
import { listing, localWorkspace, stubAddons } from './addonFixtures';

const family: SharingCircle = {
  service: 'twenty.main',
  credential: 'member',
  circle: 'c1',
  circleName: 'Family',
  offer: null,
  members: [{ identity: 'bo', name: 'Bo', level: null, callsToday: 0 }],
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

afterEach(() => resetTwentyRequests());

describe('Twenty requests', () => {
  it('opens Twenty’s page once per request', () => {
    expect(takeTwentyPage()).toBe(false);
    openTwenty({ row: 'x' });
    expect(takeTwentyPage()).toBe(true);
    expect(takeTwentyPage()).toBe(false);
    openTwenty();
    expect(takeTwentyPage()).toBe(true);
  });

  it('drops a row and a share nothing took', () => {
    const { result } = renderHook(() => useTwentyRequest());
    act(() => openTwenty({ row: 'x', share: { service: 'twenty.main', circle: 'c1' } }));
    expect(result.current).toMatchObject({ row: 'x', share: { circle: 'c1' }, seq: 1 });
    act(() => clearTwentyRequest());
    expect(result.current).toEqual({ row: null, share: null, seq: 1 });
  });
});

describe('Twenty’s page from a link', () => {
  it('focuses the From your Circles row a link asked for, and lets go of it', async () => {
    stubAddons([listing()], { workspaces: [] });
    await stubCircles({ sharing: [], offered: [adasTwenty] });
    const { result } = renderHook(() => useTwentyRequest());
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
    const { result } = renderHook(() => useTwentyRequest());
    openTwenty({ row: 'twenty-offered-gone' });
    const { unmount } = render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    unmount();
    expect(result.current.row).toBeNull();
  });
});
