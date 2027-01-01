import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoundaryBrowserState, HostAccessView, HostBridgeGrant } from '../../../shared/types/hostBridge';
import type { ExperimentSettingsTab } from '../../experiments';
import { stubElectronAPI, type ElectronAPIStubs } from '../../__tests__/electronApiFake';
import { ProductReadyShell } from '../ProductReadyShell';
import { openSettings } from '../settingsNavigation';
import { setStackCapabilitiesForTests } from '../stackCapabilities';

// The Settings page with its panels, as the shell mounts them (settings spec, Phase 4).

const added = vi.hoisted(() => ({ list: [] as ExperimentSettingsTab[] }));

vi.mock('../../experiments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../experiments')>()),
  rendererExperiments: [],
  experimentSettingsTabs: () => added.list,
}));
vi.mock('../chat/WorkbenchChatScreen', () => ({ WorkbenchChatScreen: () => <div>chat-screen</div> }));

const grant: HostBridgeGrant = { capability: 'notify', resource: '*', createdAt: '2026-10-08T10:00:00Z', expiresAt: null };
const hostAccess = (over: Partial<HostAccessView> = {}): HostAccessView => ({
  available: false,
  level: 'off',
  effective: 'off',
  fullDiskAccess: null,
  unavailableReason: null,
  hidden: [],
  ...over,
});
const browser = (enabled: boolean): BoundaryBrowserState => ({
  settings: { enabled, blocked: null, allowed: [] },
  effectiveBlocked: [],
  defaultBlocked: [],
  chromeInstalled: true,
  running: false,
  clients: 0,
});

function stub(over: ElectronAPIStubs = {}): void {
  stubElectronAPI({
    ...over,
    onboarding: {
      getStatus: vi.fn().mockResolvedValue({ configured: false, encryptionAvailable: true, appDefault: null, slots: {} }),
    },
    hostBridge: {
      reportScreen: vi.fn(async () => undefined),
      getHostAccess: vi.fn(async () => hostAccess()),
      listGrants: vi.fn(async (): Promise<HostBridgeGrant[]> => []),
      agentStopped: vi.fn(async (stopped?: boolean) => ({ stopped: stopped ?? false })),
      getBrowserState: vi.fn(async () => browser(false)),
      ...over.hostBridge,
    },
  });
}

const row = (name: RegExp) => screen.getByRole('button', { name });
const settle = () => act(async () => undefined);

beforeEach(() => {
  added.list = [];
  setStackCapabilitiesForTests({});
});
afterEach(() => setStackCapabilitiesForTests({}));

describe('the Settings page', () => {
  it('has no tabs, and opens every panel in a sheet over itself', async () => {
    stub();
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await settle();
    expect(screen.queryByRole('tab')).toBeNull();
    for (const name of [
      'Reply text',
      'Writing voices',
      'Computer access',
      'Passwords & Logins',
      'Agent browser',
      'Coding folders',
      'Assistant',
      'Updates',
    ]) {
      fireEvent.click(row(new RegExp(`^${name}`)));
      expect(screen.getByRole('dialog', { name }), name).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Settings' })).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog'), name).toBeNull();
    }
    // Calendars are set in Services.
    expect(screen.queryByRole('button', { name: /^Calendars/ })).toBeNull();
  });

  it('keeps the guide anchors the tabs had', async () => {
    stub();
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await settle();
    expect(document.querySelector('button[data-guide-anchor="settings-writing-voices"]')).toBeTruthy();
  });

  it('gives an experiment’s panel a row, which opens it in a sheet', async () => {
    stub();
    added.list = [{ id: 'flags', label: 'Flags', Panel: () => <p>Panel from an experiment</p> }];
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await settle();
    fireEvent.click(row(/^Flags/));
    expect(within(screen.getByRole('dialog', { name: 'Flags' })).getByText('Panel from an experiment')).toBeTruthy();
  });

  it('opens an experiment’s panel over another screen, and the page for one that isn’t there', async () => {
    stub();
    added.list = [{ id: 'flags', label: 'Flags', Panel: () => <p>Panel from an experiment</p> }];
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    act(() => openSettings({ tab: 'experiment:flags' }));
    expect(screen.getByRole('dialog', { name: 'Flags' })).toBeTruthy();
    expect(onNavigate).not.toHaveBeenCalled();
    act(() => openSettings({ tab: 'experiment:missing' }));
    expect(onNavigate).toHaveBeenCalledWith('settings');
    await settle();
  });
});

describe('row summaries', () => {
  it('name what is set', async () => {
    stub({
      hostBridge: {
        getHostAccess: vi.fn(async () => hostAccess({ available: true, level: 'full', effective: 'standard' })),
        listGrants: vi.fn(async () => [grant, { ...grant, capability: 'open_url' }]),
        getBrowserState: vi.fn(async () => browser(true)),
      },
      hermesVault: { listLogins: vi.fn(async () => ({ success: true, logins: [{}, {}] })) },
      agents: { list: vi.fn(async () => ({ success: true, agents: [{ slug: 'a' }, { slug: 'b' }] })) },
      writingVoices: { list: vi.fn(async () => ({ success: true, voices: [{}] })) },
      stackLocation: { getState: vi.fn(async () => ({ location: { kind: 'ssh' } })) },
    });
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    // The level commands really run at, not the one waiting for Full Disk Access.
    await waitFor(() => expect(row(/^Computer access/).textContent).toBe('Computer accessStandard · 2 always allowed'));
    await waitFor(() => expect(row(/^Passwords/).textContent).toBe('Passwords & Logins4 logins'));
    expect(row(/^Agent browser/).textContent).toBe('Agent browserOn');
    expect(row(/^Writing voices/).textContent).toBe('Writing voices1 voice');
    expect(row(/^Assistant/).textContent).toBe('AssistantOn another computer');
  });

  it('say what is empty', async () => {
    stub({
      hermesVault: { listLogins: vi.fn(async () => ({ success: true, logins: [] })) },
      writingVoices: { list: vi.fn(async () => ({ success: true, voices: [] })) },
    });
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await waitFor(() => expect(row(/^Computer access/).textContent).toBe('Computer accessAsks each time'));
    await waitFor(() => expect(row(/^Passwords/).textContent).toBe('Passwords & LoginsNo logins'));
    expect(row(/^Agent browser/).textContent).toBe('Agent browserOff');
    expect(row(/^Writing voices/).textContent).toBe('Writing voicesNo voices');
  });

  it('stay blank while loading or after a failed read, and the row still opens', async () => {
    stub({
      hostBridge: {
        listGrants: vi.fn(async () => Promise.reject(new Error('no store'))),
        getBrowserState: vi.fn(() => new Promise(() => undefined)),
      },
      hermesVault: { listLogins: vi.fn(async () => ({ success: false, error: 'locked' })) },
    });
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await settle();
    expect(row(/^Computer access/).textContent).toBe('Computer access');
    expect(row(/^Agent browser/).textContent).toBe('Agent browser');
    expect(row(/^Passwords/).textContent).toBe('Passwords & Logins');
    fireEvent.click(row(/^Agent browser/));
    expect(screen.getByRole('dialog', { name: 'Agent browser' })).toBeTruthy();
  });

  it('are read again when a panel closes', async () => {
    const getBrowserState = vi.fn(async () => browser(false));
    stub({ hostBridge: { getBrowserState } });
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await waitFor(() => expect(row(/^Agent browser/).textContent).toBe('Agent browserOff'));
    fireEvent.click(row(/^Agent browser/));
    await settle();
    getBrowserState.mockImplementation(async () => browser(true));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(row(/^Agent browser/).textContent).toBe('Agent browserOn'));
  });

  it('say what a stack on another computer can’t have, with no Stop agent', async () => {
    setStackCapabilitiesForTests({ hostCallbacks: false, hostFolders: false });
    stub();
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await settle();
    for (const name of ['Computer access', 'Agent browser', 'Coding folders']) {
      expect(row(new RegExp(`^${name}`)).textContent).toBe(`${name}Not available`);
    }
    expect(screen.queryByRole('button', { name: 'Stop agent' })).toBeNull();
  });
});

describe('Stop agent on the page', () => {
  it('stops at once, and the open Computer access sheet and the row follow', async () => {
    stub();
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    await settle();
    fireEvent.click(row(/^Computer access/));
    await settle();
    const page = screen.getByRole('region', { name: 'Settings' });
    const sheet = screen.getByRole('dialog', { name: 'Computer access' });

    fireEvent.click(within(page).getByRole('button', { name: 'Stop agent' }));
    expect(await within(sheet).findByText(/Agent stopped\./)).toBeTruthy();
    expect(row(/^Computer access/).textContent).toBe('Computer accessStopped');

    // And the reverse: turning it back on in the sheet shows on the page.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Turn access back on' }));
    expect(await within(page).findByRole('button', { name: 'Stop agent' })).toBeTruthy();
  });
});
