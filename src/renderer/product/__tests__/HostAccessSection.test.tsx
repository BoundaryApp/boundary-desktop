import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import type { HostAccessLevel, HostAccessView } from '../../../shared/types/hostBridge';
import { HostAccessSection } from '../HostAccessSection';

function view(overrides: Partial<HostAccessView> = {}): HostAccessView {
  return {
    available: true,
    level: 'off',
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
    expect(screen.queryByRole('radio', { name: /Full access/ })).toBeNull();
    fireEvent.click(standard);
    await act(async () => undefined);
    expect(hostBridge.setHostAccess).toHaveBeenCalledWith('standard');
    expect(standard.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/runs commands without asking. Changes to files keep the originals for 7 days/)).toBeTruthy();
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
