import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import type { HostAccessLevel, HostAccessView } from '../../../shared/types/hostBridge';
import { HostAccessSection } from '../HostAccessSection';

function view(overrides: Partial<HostAccessView> = {}): HostAccessView {
  const level = overrides.level ?? 'off';
  return {
    available: true,
    level,
    effective: level,
    fullDiskAccess: null,
    unavailableReason: null,
    hidden: [
      { label: 'Keychains and credentials', paths: ['~/.ssh', '~/Library/Keychains'] },
      { label: 'Boundary’s own data and the agent stack’s settings', paths: ['~/Library/Application Support/Boundary'] },
    ],
    ...overrides,
  };
}

let hostBridge: Record<string, ReturnType<typeof vi.fn>>;
let pushChange: ((next: HostAccessView) => void) | null;

beforeEach(() => {
  pushChange = null;
  hostBridge = {
    getHostAccess: vi.fn(async () => view()),
    setHostAccess: vi.fn(async (level: HostAccessLevel) => view({ level })),
    openFullDiskAccess: vi.fn(async () => undefined),
    onHostAccess: vi.fn((listener: (next: HostAccessView) => void): (() => void) => {
      pushChange = listener;
      return () => undefined;
    }),
  };
  stubElectronAPI({ hostBridge });
});

describe('HostAccessSection', () => {
  it('shows nothing while the feature flag is off', async () => {
    hostBridge.getHostAccess.mockImplementation(async () => view({ available: false }));
    const { container } = render(<HostAccessSection />);
    await act(async () => undefined);
    expect(container.innerHTML).toBe('');
  });

  it('sets the level from the segments', async () => {
    render(<HostAccessSection />);
    const standard = await screen.findByRole('radio', { name: 'Standard' });
    expect(screen.getByRole('radio', { name: 'Off' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(standard);
    await act(async () => undefined);
    expect(hostBridge.setHostAccess).toHaveBeenCalledWith('standard');
    expect(standard.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/runs commands without asking. Changes to files keep the originals for 7 days/)).toBeTruthy();
  });

  it('offers Off, Standard and Full access', async () => {
    render(<HostAccessSection />);
    await screen.findByRole('radio', { name: 'Off' });
    expect(screen.getAllByRole('radio').map((radio) => radio.textContent)).toEqual(['Off', 'Standard', 'Full access']);
  });

  it('waits for Full Disk Access at Full and opens System Settings', async () => {
    hostBridge.getHostAccess.mockImplementation(async () => view({ level: 'full', effective: 'standard', fullDiskAccess: 'missing' }));
    render(<HostAccessSection />);
    expect(await screen.findByText(/Full access starts once Boundary has Full Disk Access\./)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Full access' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/can’t see at Standard/)).toBeTruthy();
    // The hint describes the level in effect, so it doesn't promise Full's reach above the Standard list.
    expect(screen.queryByText(/can read what you can/)).toBeNull();
    expect(screen.getByText(/can’t use the network or open the folders below/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }));
    expect(hostBridge.openFullDiskAccess).toHaveBeenCalledTimes(1);
  });

  it('lists the floor only while Full access is in effect', async () => {
    const floor = [{ label: 'Boundary’s own data and the agent stack’s settings', paths: ['~/Library/Application Support/Boundary'] }];
    hostBridge.getHostAccess.mockImplementation(async () =>
      view({ level: 'full', effective: 'full', fullDiskAccess: 'granted', hidden: floor })
    );
    render(<HostAccessSection />);
    expect(await screen.findByText(/can’t see at Full access\./)).toBeTruthy();
    expect(screen.queryByText(/Full access starts once/)).toBeNull();
    expect(screen.queryByText('Keychains and credentials')).toBeNull();
    expect(screen.getByText(/can read what you can/)).toBeTruthy();
  });

  it('checks the grant again when the window regains focus', async () => {
    render(<HostAccessSection />);
    await screen.findByRole('radio', { name: 'Off' });
    expect(hostBridge.getHostAccess).toHaveBeenCalledTimes(1);
    hostBridge.getHostAccess.mockImplementation(async () => view({ level: 'full', effective: 'full', fullDiskAccess: 'granted' }));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(hostBridge.getHostAccess).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/can’t see at Full access\./)).toBeTruthy();
  });

  it('lists what the agent can’t see, read-only', async () => {
    render(<HostAccessSection />);
    expect(await screen.findByText('Keychains and credentials')).toBeTruthy();
    expect(screen.getByText('~/.ssh')).toBeTruthy();
    expect(screen.getByText('~/Library/Application Support/Boundary')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /remove/i })).toBeNull();
  });

  it('follows changes from main and shows why Standard can’t run', async () => {
    render(<HostAccessSection />);
    await screen.findByRole('radio', { name: 'Off' });
    act(() => pushChange?.(view({ level: 'standard', unavailableReason: 'host_run works only while the agent stack runs on this computer.' })));
    expect(screen.getByRole('radio', { name: 'Standard' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('status').textContent).toMatch(/agent stack runs on this computer/);
  });

  it('says when the change failed', async () => {
    hostBridge.setHostAccess.mockImplementation(async () => {
      throw new Error('store locked');
    });
    render(<HostAccessSection />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Standard' }));
    await act(async () => undefined);
    expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t change the access level: store locked');
  });
});
