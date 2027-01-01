import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateSnapshot } from '../../../shared/types/updates';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { UpdateCard, UpdateRailButton, useUpdates } from '../updates';
import { UpdatesPanel } from '../UpdatesPanel';
import { resetAddonPageRequests, takeAddonPage } from '../addons/addonNavigation';
import { bitwardenListing, listing, n8nListing, n8nOffer, stubAddons } from '../addons/__tests__/addonFixtures';

const base: UpdateSnapshot = {
  currentVersion: '0.0.1-rc.9',
  channel: 'beta',
  checksEnabled: true,
  blocked: 'none',
  phase: 'available',
  version: '0.0.1-rc.10',
  summary: ['Chats remember their project.'],
  size: 324000000,
  downloadPercent: null,
  stackChanges: false,
  checking: false,
  lastCheckedAt: null,
  error: null,
  keyRequired: false,
  showCard: true,
  waiting: [],
  restartIn: null,
  restarting: false,
  updated: null,
  showUpdated: false,
};

const task = { id: 'task:1', kind: 'task' as const, title: 'Summarize invoices', detail: 'Board task' };

function mockApi(state: UpdateSnapshot) {
  let push: (next: UpdateSnapshot) => void = () => undefined;
  let requestRestart: () => void = () => undefined;
  const api = {
    getState: vi.fn(async () => state),
    onState: vi.fn((callback: (next: UpdateSnapshot) => void) => {
      push = callback;
      return (): void => undefined;
    }),
    onRestartRequested: vi.fn((callback: () => void) => {
      requestRestart = callback;
      return (): void => undefined;
    }),
    download: vi.fn(async () => state),
    closeCard: vi.fn(async () => undefined),
    closeUpdated: vi.fn(async () => undefined),
    restart: vi.fn(async () => ({ status: 'restarting' })),
    restartWhenFinished: vi.fn(async () => undefined),
    cancelWaiting: vi.fn(async () => undefined),
    skipVersion: vi.fn(async () => undefined),
    setFeedKey: vi.fn(async () => state),
    setChannel: vi.fn(async () => state),
    setChecksEnabled: vi.fn(async () => state),
    moveToApplications: vi.fn(async () => undefined),
    check: vi.fn(async () => state),
  };
  stubElectronAPI({ updates: api });
  return {
    api,
    push: (next: UpdateSnapshot) => act(() => push(next)),
    requestRestart: () => act(async () => requestRestart()),
  };
}

async function mount(element: React.ReactElement) {
  await act(async () => {
    render(element);
  });
}

const openUpdates = vi.fn();
const card = <UpdateCard onOpenUpdates={openUpdates} />;

/** The rail shows the button once a snapshot names a version, as ProductIconRail does. */
const Rail: React.FC = () => (useUpdates()?.version ? <UpdateRailButton /> : null);

describe('updates', () => {
  beforeEach(() => {
    openUpdates.mockClear();
    // Stubs stay on the shared fake; without this, a stack upgrade one test stubs shows in the next.
    stubElectronAPI({
      assistantStack: {
        getUpgradeResult: () => new Promise<never>(() => undefined),
        dismissUpgradeResult: () => new Promise<never>(() => undefined),
        onReady: () => (): void => undefined,
      },
    });
  });
  afterEach(() => {
    // Unmount while fake timers are installed; RTL's own cleanup runs after this hook.
    cleanup();
    vi.useRealTimers();
  });

  it('asks before downloading, then offers the restart', async () => {
    const { api, push } = mockApi(base);
    await mount(card);
    expect(screen.getByText(/0\.0\.1-rc\.10 is available/)).toBeTruthy();
    expect(screen.getByText('324 MB')).toBeTruthy();
    expect(api.download).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(api.download).toHaveBeenCalledOnce();
    push({ ...base, phase: 'downloading' });
    expect(screen.getByText(/Downloading Boundary/)).toBeTruthy();
    push({ ...base, phase: 'ready' });
    expect(screen.getByText(/installs when you quit/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    });
    expect(api.restart).toHaveBeenCalledWith({ force: false });
  });

  it('shows a rejected action on the card instead of dropping it, and clears it on the next try', async () => {
    const { api } = mockApi(base);
    api.download.mockRejectedValueOnce(
      new Error("Error invoking remote method 'updates:download': Error: The feed didn’t answer.")
    );
    await mount(card);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    });
    expect(screen.getByRole('alert').textContent).toBe('Couldn’t start the download. The feed didn’t answer.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a rejected Restart to update on the card', async () => {
    const { api } = mockApi({ ...base, phase: 'ready' });
    api.restart.mockRejectedValueOnce(new Error('Squirrel refused'));
    await mount(card);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    });
    expect(screen.getByRole('alert').textContent).toBe('Couldn’t restart. Squirrel refused');
  });

  it('shows a rejected action on the Updates page', async () => {
    const { api } = mockApi({ ...base, blocked: 'not-in-applications', showCard: false });
    api.moveToApplications.mockRejectedValueOnce(new Error('Error invoking remote method \'updates:move-to-applications\': Error: Permission denied'));
    await mount(<UpdatesPanel />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move to Applications' }));
    });
    expect(screen.getByRole('alert').textContent).toBe('Couldn’t move Boundary to Applications. Permission denied');
  });

  it('fills the bar and the ring with the download, then loops while Squirrel checks', async () => {
    const { push } = mockApi({ ...base, phase: 'downloading', downloadPercent: 42 });
    await mount(
      <>
        {card}
        <Rail />
      </>
    );
    expect(screen.getByText('42% of 324 MB')).toBeTruthy();
    const bar = screen.getByRole('progressbar', { name: 'Update download' });
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect((bar.firstElementChild as HTMLElement).style.width).toBe('42%');
    const ring = document.querySelector('.wb-update-ring');
    expect(ring?.classList.contains('is-sweeping')).toBe(false);
    expect(Number(ring?.querySelector('.is-arc')?.getAttribute('stroke-dashoffset'))).toBeCloseTo(75.4 * 0.58);

    push({ ...base, phase: 'downloading', downloadPercent: 100 });
    expect(screen.getByRole('heading', { name: /Checking Boundary/ })).toBeTruthy();
    expect(screen.getByText('324 MB')).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.querySelector('.wb-update-ring')?.classList.contains('is-sweeping')).toBe(true);
  });

  it('loops when the total is unknown', async () => {
    mockApi({ ...base, phase: 'downloading', size: null, downloadPercent: null });
    await mount(card);
    expect(screen.getByRole('heading', { name: /Downloading Boundary/ })).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('shows the percent on the Updates page', async () => {
    mockApi({ ...base, phase: 'downloading', downloadPercent: 42, showCard: false });
    await mount(<UpdatesPanel />);
    expect(screen.getByText('42% of 324 MB. Keep working. Boundary tells you when it’s ready.')).toBeTruthy();
  });

  it('warns about a slow next start when the update moves the stack', async () => {
    mockApi({ ...base, phase: 'ready', stackChanges: true });
    await mount(card);
    expect(screen.getByText(/next start takes a few minutes/)).toBeTruthy();
  });

  it('names running work and defaults to waiting for it', async () => {
    const { api } = mockApi({ ...base, phase: 'ready' });
    api.restart.mockResolvedValueOnce({ status: 'work-running', items: [task] } as never);
    await mount(card);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    });
    expect(screen.getByText('Summarize invoices')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Restart when finished' }));
    expect(api.restartWhenFinished).toHaveBeenCalledWith([task]);
  });

  it('runs the running-work check when the menu asks for a restart', async () => {
    const { api, requestRestart } = mockApi({ ...base, phase: 'ready', showCard: false });
    await mount(card);
    await requestRestart();
    expect(api.restart).toHaveBeenCalledWith({ force: false });
  });

  it('collapses on Later and on a click elsewhere, and the rail button reopens it', async () => {
    const { api, push } = mockApi(base);
    await mount(
      <>
        {card}
        <Rail />
      </>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(api.closeCard).toHaveBeenCalledOnce();
    push({ ...base, showCard: false });
    expect(screen.queryByRole('status')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /is available/ }));
    expect(screen.getByRole('status')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps a click on the rail button from counting as a click elsewhere', async () => {
    mockApi({ ...base, showCard: false });
    await mount(
      <>
        {card}
        <Rail />
      </>
    );
    const button = screen.getByRole('button', { name: /is available/ });
    fireEvent.click(button);
    fireEvent.pointerDown(button);
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('tells a failed download apart and offers a retry', async () => {
    mockApi({ ...base, error: 'download' });
    await mount(card);
    expect(screen.getByText(/didn’t download/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Skip this version' })).toBeTruthy();
  });

  it('ticks off waited-for work', async () => {
    mockApi({
      ...base,
      phase: 'ready',
      showCard: false,
      waiting: [
        { ...task, finished: true },
        { ...task, id: 'task:2', title: 'Fix login redirect', finished: false },
      ],
    });
    await mount(
      <>
        {card}
        <Rail />
      </>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Restarting when work finishes' }));
    expect(screen.getByText('Restarting when 1 task finishes')).toBeTruthy();
    expect(screen.getByText('Summarize invoices').closest('li')?.className).toContain('is-finished');
  });

  it('holds the last call open through a click elsewhere, and Not now cancels it', async () => {
    const { api } = mockApi({ ...base, phase: 'ready', showCard: false, restartIn: 22 });
    await mount(card);
    expect(screen.getByText('Restarting in 22 seconds')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.getByText('Restarting in 22 seconds')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(api.cancelWaiting).toHaveBeenCalledOnce();
  });

  it('confirms a finished update, then closes after ten seconds', async () => {
    vi.useFakeTimers();
    const updated = { version: '0.0.1-rc.9', summary: ['Chats remember their project.'] };
    const { api } = mockApi({
      ...base,
      phase: 'idle',
      version: null,
      showCard: false,
      updated,
      showUpdated: true,
    });
    await mount(card);
    expect(screen.getByText('Boundary is now 0.0.1-rc.9')).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(api.closeUpdated).toHaveBeenCalledOnce();
  });

  it('opens the Updates page from See what changed', async () => {
    mockApi({
      ...base,
      phase: 'idle',
      version: null,
      showCard: false,
      updated: { version: '0.0.1-rc.9', summary: [] },
      showUpdated: true,
    });
    await mount(card);
    fireEvent.click(screen.getByRole('button', { name: 'See what changed' }));
    expect(openUpdates).toHaveBeenCalledOnce();
  });

  it('shows what the agent stack upgrade left until it is dismissed', async () => {
    mockApi({ ...base, phase: 'idle', version: null, summary: [], showCard: false });
    let ready: (value: boolean) => void = () => undefined;
    const stack = {
      getUpgradeResult: vi.fn(async () => ({
        from: 'v0.3.17',
        to: 'v0.3.18',
        at: '2026-11-21T12:00:00.000Z',
        needsUser: [{ id: 'some-step', message: 'Run make some-step.', version: 'v0.3.18' }],
        notices: [{ message: 'Hermes Agent is now v0.23.2.', version: 'v0.3.18' }],
      })),
      dismissUpgradeResult: vi.fn(async () => undefined),
      onReady: vi.fn((callback: (value: boolean) => void) => {
        ready = callback;
        return (): void => undefined;
      }),
    };
    stubElectronAPI({ assistantStack: stack });
    await mount(<UpdatesPanel />);
    expect(screen.getByText('Your tools moved from 0.3.17 to 0.3.18')).toBeTruthy();
    expect(screen.getByText('Needs you')).toBeTruthy();
    expect(screen.getByText(/Run make some-step\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Update Twenty' })).toBeNull();
    expect(screen.getByText(/Hermes Agent is now v0\.23\.2\./)).toBeTruthy();
    // Read again when the stack comes up, since the hooks run during that start.
    await act(async () => ready(true));
    expect(stack.getUpgradeResult).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(stack.dismissUpgradeResult).toHaveBeenCalledOnce();
    expect(screen.queryByText('Your tools moved from 0.3.17 to 0.3.18')).toBeNull();
  });

  describe('the Twenty needs-you entry', () => {
    const twentyResult = () => ({
      from: 'v0.3.17',
      to: 'v0.3.18',
      at: '2026-11-21T12:00:00.000Z',
      needsUser: [{ id: 'twenty-crm-init', message: 'run make crm-init ROTATE=1', version: 'v0.3.18' }],
      notices: [{ message: 'Hermes Agent is now v0.23.2.', version: 'v0.3.18' }],
    });
    const stubStack = (resolveUpgradeNeed: ReturnType<typeof vi.fn>) => {
      const stack = {
        getUpgradeResult: vi.fn(async () => twentyResult()),
        dismissUpgradeResult: vi.fn(async () => undefined),
        resolveUpgradeNeed,
        onReady: vi.fn(() => (): void => undefined),
      };
      stubElectronAPI({ assistantStack: stack });
      return stack;
    };

    it('replaces the make hint with Update Twenty, and drops the entry once it succeeds', async () => {
      mockApi({ ...base, phase: 'idle', version: null, summary: [], showCard: false });
      const after = { ...twentyResult(), needsUser: [] as Array<{ id: string; message: string; version: string }> };
      const stack = stubStack(vi.fn(async () => ({ success: true, result: after })));
      await mount(<UpdatesPanel />);
      expect(screen.queryByText(/make crm-init/)).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Update Twenty' }));
      });
      expect(stack.resolveUpgradeNeed).toHaveBeenCalledWith('twenty-crm-init');
      expect(screen.queryByText('Needs you')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Update Twenty' })).toBeNull();
      expect(screen.getByText(/Hermes Agent is now v0\.23\.2\./)).toBeTruthy();
    });

    it('keeps the entry and shows the error when it fails', async () => {
      mockApi({ ...base, phase: 'idle', version: null, summary: [], showCard: false });
      stubStack(vi.fn(async () => ({ success: false, error: 'twenty-server is not running' })));
      await mount(<UpdatesPanel />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Update Twenty' }));
      });
      expect(screen.getByText('twenty-server is not running')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Update Twenty' })).toBeTruthy();
    });

    it('shows a thrown call and leaves Update Twenty usable', async () => {
      mockApi({ ...base, phase: 'idle', version: null, summary: [], showCard: false });
      stubStack(vi.fn(async () => Promise.reject(new Error('No handler registered'))));
      await mount(<UpdatesPanel />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Update Twenty' }));
      });
      expect(screen.getByText('No handler registered')).toBeTruthy();
      expect((screen.getByRole('button', { name: 'Update Twenty' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('offers Replace certificate for the local web vault CA entry', async () => {
    mockApi({ ...base, phase: 'idle', version: null, summary: [], showCard: false });
    const result = {
      from: 'v0.3.18',
      to: 'v0.3.19',
      at: '2026-11-25T12:00:00.000Z',
      needsUser: [{ id: 'bitwarden-local-ca', message: 'run docker compose --profile bitwarden-tools run --rm bitwarden-setup tls --rotate', version: 'v0.3.19' }],
      notices: [] as Array<{ message: string; version: string }>,
    };
    const stack = {
      getUpgradeResult: vi.fn(async () => result),
      dismissUpgradeResult: vi.fn(async () => undefined),
      resolveUpgradeNeed: vi.fn(async () => ({ success: false, error: 'The certificate was replaced, but macOS didn’t trust it: cancelled.' })),
      onReady: vi.fn(() => (): void => undefined),
    };
    stubElectronAPI({ assistantStack: stack });
    await mount(<UpdatesPanel />);
    expect(screen.queryByText(/bitwarden-setup tls --rotate/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Replace certificate' }));
    });
    expect(stack.resolveUpgradeNeed).toHaveBeenCalledWith('bitwarden-local-ca');
    expect(screen.getByText(/macOS didn’t trust it/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Replace certificate' })).toBeTruthy();
  });

  it('closes the card when the Updates tab opens', async () => {
    const { api } = mockApi(base);
    await mount(<UpdatesPanel />);
    expect(api.closeCard).toHaveBeenCalledOnce();
  });

  it('leads the page with where things stand', async () => {
    mockApi({ ...base, phase: 'idle', version: null, summary: [], showCard: false });
    await mount(<UpdatesPanel />);
    expect(screen.getByRole('heading', { name: 'Boundary is up to date' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy();
  });

  it('shows a failed download at the top of the page', async () => {
    mockApi({ ...base, error: 'download', showCard: false });
    await mount(<UpdatesPanel />);
    expect(screen.getByRole('heading', { name: /didn’t download/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('keeps What’s new on the page after the update installed', async () => {
    mockApi({
      ...base,
      phase: 'idle',
      version: null,
      summary: [],
      showCard: false,
      updated: { version: '0.0.1-rc.9', summary: ['Search answers sooner.'] },
    });
    await mount(<UpdatesPanel />);
    expect(screen.getByRole('heading', { name: 'What’s new in 0.0.1-rc.9' })).toBeTruthy();
    expect(screen.getByText('Search answers sooner.')).toBeTruthy();
  });

  it('explains a build outside Applications and offers the move', async () => {
    const { api } = mockApi({ ...base, phase: 'idle', version: null, blocked: 'not-in-applications' });
    await mount(<UpdatesPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Move to Applications' }));
    expect(api.moveToApplications).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
  });

  it('asks for a key on a gated build and says the key identifies the person', async () => {
    const { api } = mockApi({
      ...base,
      phase: 'idle',
      version: null,
      blocked: 'no-key',
      keyRequired: true,
    });
    await mount(<UpdatesPanel />);
    expect(screen.getByRole('heading', { name: 'Enter your update key' })).toBeTruthy();
    expect(screen.getByText(/Your update key identifies you/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Update key'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect(api.setFeedKey).toHaveBeenCalledWith('abc');
  });

  it('keeps the key row off a public build', async () => {
    mockApi({ ...base, phase: 'idle', version: null });
    await mount(<UpdatesPanel />);
    expect(screen.queryByLabelText('Update key')).toBeNull();
  });
});

describe('Settings → Updates, Add-ons', () => {
  const section = () => screen.queryByRole('region', { name: 'Add-ons' });

  it('is there only with an add-on installed', async () => {
    mockApi({ ...base, phase: 'idle', version: null });
    stubAddons([listing(), n8nListing(false)]);
    await mount(<UpdatesPanel />);
    expect(screen.getByRole('region', { name: 'Versions' })).toBeTruthy();
    expect(section()).toBeNull();
  });

  it('lists each installed add-on’s version, with View update for one that has an update', async () => {
    mockApi({ ...base, phase: 'idle', version: null });
    stubAddons([listing(), { ...n8nListing(true), offer: n8nOffer }, bitwardenListing(true), { ...listing({}, true), version: null }]);
    await mount(<UpdatesPanel />);
    const rows = within(section()!);
    expect(rows.getByText('n8n')).toBeTruthy();
    expect(rows.getByText('2.50.8')).toBeTruthy();
    expect(rows.getByText('Version 2.50.16 is available.')).toBeTruthy();
    expect(rows.getByText('Bitwarden')).toBeTruthy();
    expect(rows.getByText('1.0.0')).toBeTruthy();
    expect(rows.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(rows.getByRole('button', { name: 'View update for n8n' }));
    expect(takeAddonPage()).toBe('n8n');
    resetAddonPageRequests();
  });

  it('shows an offer that arrives while the page is open', async () => {
    mockApi({ ...base, phase: 'idle', version: null });
    const addons = stubAddons([n8nListing(true)]);
    await mount(<UpdatesPanel />);
    expect(within(section()!).queryByRole('button')).toBeNull();
    addons.list.mockResolvedValue([{ ...n8nListing(true), offer: n8nOffer }]);
    await act(async () => addons.emitOffersChanged());
    expect(within(section()!).getByRole('button', { name: 'View update for n8n' })).toBeTruthy();
  });
});
