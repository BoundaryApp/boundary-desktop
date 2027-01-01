import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge, type FakeBridge } from '../../../__tests__/fakeBridge';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import type { CalendarAccountView } from '../../../../shared/types/calendars';
import type { CodingGrantRow } from '../../../../shared/types/codingFolders';
import type { VaultLogin } from '../../../../shared/types/hermesVault';
import type { HostAccessLevel, HostAccessView } from '../../../../shared/types/hostBridge';
import { announceSavedLoginsChanged } from '../../savedLoginsEvent';
import { useOpenSettingsRequests, type OpenSettingsRequest } from '../../settingsNavigation';
import { setStackCapabilitiesForTests } from '../../stackCapabilities';
import { applyCodingFoldersResult, resetCodingFoldersStoreForTests } from '../codingFoldersStore';
import { GetStartedList } from '../GetStartedList';
import { GET_STARTED_STORAGE_KEY, resetGetStartedForTests } from '../getStartedStore';

const calendar = { slug: 'home', name: 'Home' } as CalendarAccountView;
const login = { id: 'l1' } as VaultLogin;
const grant = { resource: '/Users/me/Code/app' } as CodingGrantRow;
const access = (level: HostAccessLevel, available = true): HostAccessView => ({
  available,
  level,
  effective: level,
  fullDiskAccess: null,
  unavailableReason: null,
  hidden: [],
});

let bridge: FakeBridge;
let state: {
  calendars: CalendarAccountView[];
  logins: VaultLogin[];
  loginsFail: boolean;
  access: HostAccessView;
  grants: CodingGrantRow[];
  managed: boolean;
};
const listLogins = vi.fn(async () =>
  state.loginsFail ? { success: false, logins: [], error: 'offline' } : { success: true, logins: state.logins }
);
const requests: OpenSettingsRequest[] = [];
const onAddCodingFolder = vi.fn();

const Harness: React.FC = () => {
  useOpenSettingsRequests((request) => requests.push(request));
  return <GetStartedList onAddCodingFolder={onAddCodingFolder} />;
};

const list = () => screen.findByRole('region', { name: 'Get started' });
const settle = () => act(async () => undefined);

beforeEach(() => {
  window.localStorage.removeItem(GET_STARTED_STORAGE_KEY);
  resetGetStartedForTests();
  resetIpcStoresForTests();
  resetCodingFoldersStoreForTests();
  requests.length = 0;
  vi.clearAllMocks();
  state = { calendars: [], logins: [], loginsFail: false, access: access('off'), grants: [], managed: true };
  bridge = createFakeBridge();
  bridge.install({
    calendars: {
      list: async () => ({ success: true, accounts: state.calendars }),
      onChanged: bridge.listen('calendars:changed'),
    },
    hermesVault: { listLogins },
    hostBridge: {
      getHostAccess: async () => state.access,
      onHostAccess: bridge.listen('host-bridge:host-access-changed'),
    },
    codingFolders: {
      list: async () => ({ success: true, managed: state.managed, grants: state.grants }),
      onProgress: () => () => undefined,
    },
  });
});

afterEach(() => cleanup());

describe('GetStartedList', () => {
  it('opens the screen that completes each row', async () => {
    render(<Harness />);
    await list();
    fireEvent.click(screen.getByRole('button', { name: 'Connect a calendar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save a login your assistant can use' }));
    fireEvent.click(screen.getByRole('button', { name: 'Allow computer access' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add a coding folder' }));
    expect(requests).toEqual([
      { tab: 'calendars', connectFromChat: true },
      { tab: 'passwords' },
      { tab: 'access' },
    ]);
    expect(onAddCodingFolder).toHaveBeenCalledTimes(1);
  });

  it('ticks rows as each thing appears, then goes for good', async () => {
    const { unmount } = render(<Harness />);
    expect((await list()).textContent).toContain('0 of 4 done');

    state.calendars = [calendar];
    await bridge.emit('calendars:changed', undefined as never);
    await waitFor(() => expect(screen.getByText('1 of 4 done')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Connect a calendar' })).toBeNull();

    state.logins = [login];
    await act(async () => announceSavedLoginsChanged());
    expect(screen.getByText('2 of 4 done')).toBeTruthy();

    await bridge.emit('host-bridge:host-access-changed', access('standard'));
    expect(screen.getByText('3 of 4 done')).toBeTruthy();

    act(() => applyCodingFoldersResult({ success: true, managed: true, grants: [grant] }));
    expect(screen.queryByRole('region', { name: 'Get started' })).toBeNull();

    // Losing one later, and a relaunch, don't bring it back.
    unmount();
    state.calendars = [];
    resetGetStartedForTests();
    render(<Harness />);
    await settle();
    expect(screen.queryByRole('region', { name: 'Get started' })).toBeNull();
  });

  it('stays hidden after a relaunch, and then asks for nothing', async () => {
    const { unmount } = render(<Harness />);
    await list();
    fireEvent.click(screen.getByRole('button', { name: 'Hide Get started' }));
    expect(screen.queryByRole('region', { name: 'Get started' })).toBeNull();
    unmount();
    listLogins.mockClear();
    resetGetStartedForTests();
    render(<Harness />);
    await settle();
    expect(screen.queryByRole('region', { name: 'Get started' })).toBeNull();
    expect(listLogins).not.toHaveBeenCalled();
  });

  it('leaves out rows that can’t be completed here', async () => {
    state.access = access('off', false);
    state.managed = false;
    render(<Harness />);
    expect((await list()).textContent).toContain('0 of 2 done');
    expect(screen.queryByRole('button', { name: 'Allow computer access' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add a coding folder' })).toBeNull();
  });

  it('leaves out coding folders when the stack is on another computer', async () => {
    render(<Harness />);
    await list();
    act(() => setStackCapabilitiesForTests({ hostFolders: false }));
    expect(screen.queryByRole('button', { name: 'Add a coding folder' })).toBeNull();
  });

  it('keeps the login row when the vault can’t be read', async () => {
    state.loginsFail = true;
    state.calendars = [calendar];
    state.access = access('standard');
    state.grants = [grant];
    render(<Harness />);
    expect((await list()).textContent).toContain('3 of 4 done');
    expect(window.localStorage.getItem(GET_STARTED_STORAGE_KEY)).toBeNull();
  });
});
