import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { flushMenu, openMenu } from '../../../__tests__/openMenu';
import type { HostAccessLevel, HostAccessView } from '../../../../shared/types/hostBridge';

const settings = vi.hoisted(() => ({ openSettings: vi.fn() }));
vi.mock('../../settingsNavigation', () => settings);
// jsdom isn't a Mac; these tests pin the wording, and one switches it to Linux's.
const host = vi.hoisted(() => ({ THIS_HOST: 'this Mac', THIS_HOST_TITLE: 'This Mac' }));
vi.mock('../../thisHost', () => host);

import { HostAccessChip } from '../HostAccessChip';

function view(overrides: Partial<HostAccessView> = {}): HostAccessView {
  const level = overrides.level ?? 'standard';
  return { available: true, level, effective: level, fullDiskAccess: null, unavailableReason: null, hidden: [], ...overrides };
}

let hostBridge: Record<string, ReturnType<typeof vi.fn>>;
let pushChange: ((next: HostAccessView) => void) | null;

beforeEach(() => {
  host.THIS_HOST = 'this Mac';
  host.THIS_HOST_TITLE = 'This Mac';
  settings.openSettings.mockReset();
  pushChange = null;
  hostBridge = {
    getHostAccess: vi.fn(async () => view()),
    setHostAccess: vi.fn(async (level: HostAccessLevel) => view({ level })),
    onHostAccess: vi.fn((listener: (next: HostAccessView) => void): (() => void) => {
      pushChange = listener;
      return () => undefined;
    }),
  };
  stubElectronAPI({ hostBridge });
});

async function mounted(): Promise<HTMLElement> {
  render(<HostAccessChip />);
  return screen.findByRole('button', { name: 'This Mac · Standard' });
}

describe('HostAccessChip', () => {
  it('names the computer rather than the Mac off macOS', async () => {
    host.THIS_HOST = 'this computer';
    host.THIS_HOST_TITLE = 'This computer';
    render(<HostAccessChip />);
    const chip = await screen.findByRole('button', { name: 'This computer · Standard' });
    openMenu(chip);
    await flushMenu();
    expect(screen.getByRole('menu', { name: 'Commands on this computer' })).toBeTruthy();
  });

  it('shows nothing while the feature flag is off or the level is Off', async () => {
    hostBridge.getHostAccess.mockImplementation(async () => view({ available: false }));
    const { container } = render(<HostAccessChip />);
    await act(async () => undefined);
    expect(container.innerHTML).toBe('');
    act(() => pushChange?.(view({ level: 'off' })));
    expect(container.innerHTML).toBe('');
    act(() => pushChange?.(view()));
    expect(screen.getByRole('button', { name: 'This Mac · Standard' })).toBeTruthy();
  });

  it('lists the levels and turns commands off from the menu', async () => {
    const chip = await mounted();
    openMenu(chip);
    await flushMenu();
    const menu = screen.getByRole('menu', { name: 'Commands on this Mac' });
    expect(within(menu).getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual([
      'OffIn every chat',
      'Standard',
      'Full access',
    ]);
    expect(within(menu).getByRole('menuitemradio', { name: /Standard/ }).getAttribute('aria-checked')).toBe('true');
    expect(within(menu).queryByText(/for this chat/i)).toBeNull();
    await act(async () => {
      fireEvent.click(within(menu).getByRole('menuitemradio', { name: /Off/ }));
    });
    expect(hostBridge.setHostAccess).toHaveBeenCalledWith('off');
    expect(screen.queryByRole('button', { name: /This Mac/ })).toBeNull();
  });

  it('shows the level in effect while Full waits for Full Disk Access', async () => {
    hostBridge.getHostAccess.mockImplementation(async () => view({ level: 'full', effective: 'standard', fullDiskAccess: 'missing' }));
    const chip = await mounted();
    openMenu(chip);
    await flushMenu();
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitemradio', { name: /Full access/ }).getAttribute('aria-checked')).toBe('true');
    expect(within(menu).getByText(/Full access starts once Boundary has Full Disk Access\./)).toBeTruthy();
  });

  it('keeps reading Standard after choosing Full access without Full Disk Access, and says why', async () => {
    hostBridge.setHostAccess.mockImplementation(async () => view({ level: 'full', effective: 'standard', fullDiskAccess: 'missing' }));
    const chip = await mounted();
    openMenu(chip);
    await flushMenu();
    await act(async () => {
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: /Full access/ }));
    });
    expect(hostBridge.setHostAccess).toHaveBeenCalledWith('full');
    const after = screen.getByRole('button', { name: 'This Mac · Standard' });
    if (!screen.queryByRole('menu')) {
      openMenu(after);
      await flushMenu();
    }
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitemradio', { name: /Full access/ }).getAttribute('aria-checked')).toBe('true');
    expect(within(menu).getByText(/Full access starts once Boundary has Full Disk Access\./)).toBeTruthy();
  });

  it('reads Full access once the grant is in place', async () => {
    hostBridge.getHostAccess.mockImplementation(async () => view({ level: 'full', effective: 'full', fullDiskAccess: 'granted' }));
    render(<HostAccessChip />);
    const chip = await screen.findByRole('button', { name: 'This Mac · Full access' });
    openMenu(chip);
    await flushMenu();
    expect(within(screen.getByRole('menu')).queryByText(/Full access starts once/)).toBeNull();
  });

  it('opens Settings → Computer access', async () => {
    openMenu(await mounted());
    await flushMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Computer access settings…' }));
    expect(settings.openSettings).toHaveBeenCalledWith({ tab: 'access' });
  });

  it('says why commands can’t run when the stack is elsewhere', async () => {
    const reason = 'host_run works only while the agent stack runs on this computer.';
    hostBridge.getHostAccess.mockImplementation(async () => view({ unavailableReason: reason }));
    const chip = await mounted();
    expect(chip.getAttribute('title')).toBe(reason);
    openMenu(chip);
    await flushMenu();
    expect(within(screen.getByRole('menu')).getByText(reason)).toBeTruthy();
  });
});
