import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import type { IntegrationKeySummary } from '../../../shared/types/integrationKeys';
import { IntegrationKeysSection } from '../IntegrationKeysSection';

let keys: IntegrationKeySummary[];
let integrationKeys: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  keys = [
    { name: 'EXAMPLE_KEY', host: 'api.example.com', placement: { kind: 'bearer' }, agent: 'Researcher', savedAt: '2026-12-10T10:00:00Z' },
  ];
  integrationKeys = {
    list: vi.fn(async () => keys),
    remove: vi.fn(async (name: string) => {
      keys = keys.filter((k) => k.name !== name);
      return { removed: true };
    }),
  };
  stubElectronAPI({ integrationKeys });
});
afterEach(() => cleanup());

describe('IntegrationKeysSection', () => {
  it('lists name, host, agent and saved date', async () => {
    render(<IntegrationKeysSection />);
    expect(await screen.findByText('EXAMPLE_KEY')).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Integration keys/ })).toBeTruthy();
    expect(screen.getByText(/api\.example\.com/)).toBeTruthy();
    expect(screen.getByText(/Researcher/)).toBeTruthy();
    expect(screen.getByText(new RegExp(new Date('2026-12-10T10:00:00Z').toLocaleDateString().replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')))).toBeTruthy();
  });

  it('shows the empty state', async () => {
    keys = [];
    render(<IntegrationKeysSection />);
    expect(await screen.findByText('No integration keys. When an agent asks for one, it appears here.')).toBeTruthy();
  });

  it('Remove asks first, then removes', async () => {
    render(<IntegrationKeysSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove: EXAMPLE_KEY' }));
    expect(integrationKeys.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove EXAMPLE_KEY' }));
    expect(await screen.findByText('No integration keys. When an agent asks for one, it appears here.')).toBeTruthy();
    expect(integrationKeys.remove).toHaveBeenCalledWith('EXAMPLE_KEY');
  });

  it('Cancel keeps the key', async () => {
    render(<IntegrationKeysSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove: EXAMPLE_KEY' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(integrationKeys.remove).not.toHaveBeenCalled();
    expect(screen.getByText('EXAMPLE_KEY')).toBeTruthy();
  });
});
