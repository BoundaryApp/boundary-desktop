import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExperimentSettingsTab } from '../../experiments';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { ProductSettingsScreen } from '../ProductSettingsScreen';

const tabs = vi.hoisted(() => ({ list: [] as ExperimentSettingsTab[] }));

vi.mock('../../experiments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../experiments')>()),
  experimentSettingsTabs: () => tabs.list,
}));

const Panel: React.FC = () => <p>Panel from an experiment</p>;

describe('ProductSettingsScreen experiment tabs', () => {
  beforeEach(() => {
    stubElectronAPI({ onboarding: { getStatus: vi.fn().mockResolvedValue({ configured: false, encryptionAvailable: true, appDefault: null, slots: {} }) } });
  });

  it('shows an experiment’s tab after the app’s own and renders its panel', async () => {
    tabs.list = [{ id: 'flags', label: 'Flags', Panel }];
    render(<ProductSettingsScreen onBack={() => undefined} />);
    const names = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(names.at(-1)).toBe('Flags');
    expect(screen.queryByText('Panel from an experiment')).toBeNull();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Flags' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Flags' }));
    expect(await screen.findByText('Panel from an experiment')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open Inference' })).toBeNull();
  });

  it('opens on an experiment’s tab when asked to, and on General for an unknown one', async () => {
    tabs.list = [{ id: 'flags', label: 'Flags', Panel }];
    const { unmount } = render(<ProductSettingsScreen onBack={() => undefined} request={{ tab: 'experiment:flags' }} />);
    expect(await screen.findByText('Panel from an experiment')).toBeTruthy();
    unmount();
    render(<ProductSettingsScreen onBack={() => undefined} request={{ tab: 'experiment:missing' }} />);
    expect(screen.queryByText('Panel from an experiment')).toBeNull();
    expect(screen.getByRole('tab', { name: 'General' }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows no extra tab when no experiment adds one', () => {
    tabs.list = [];
    render(<ProductSettingsScreen onBack={() => undefined} />);
    expect(screen.queryByRole('tab', { name: 'Flags' })).toBeNull();
  });
});
