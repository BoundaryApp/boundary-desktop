import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { startActualRemoteInstall, startAddonInstall, useAnyAddonInstall } from '../useAddons';
import { listing, stubAddons } from './addonFixtures';

const stepIds = (current: ReturnType<typeof useAnyAddonInstall>) => current?.steps.map((s) => s.id);

describe('startAddonInstall', () => {
  // Main begins each run with the same steps (installStepIds), so the bar doesn't jump when
  // its first snapshot replaces this one.
  it('shows each add-on’s own steps before main’s first snapshot', () => {
    const addons = stubAddons([listing()]);
    addons.install.mockReturnValue(new Promise(() => undefined));
    const { result } = renderHook(() => useAnyAddonInstall());
    act(() => startAddonInstall('twenty'));
    expect(stepIds(result.current)).toEqual(['check', 'download', 'start', 'answer', 'setup', 'restart']);
    act(() => startAddonInstall('actual'));
    expect(stepIds(result.current)).toEqual(['check', 'download', 'start', 'setup', 'connect']);
    const remote = { server: 'https://budget.example.com', slug: 'home', syncId: 'b1', access: 'read', replace: false } as const;
    act(() => startActualRemoteInstall(remote));
    expect(stepIds(result.current)).toEqual(['check', 'download', 'start', 'connect']);
    for (const id of ['vikunja', 'bitwarden', 'n8n', 'lightrag'] as const) {
      act(() => startAddonInstall(id));
      expect(stepIds(result.current)).toEqual(['check', 'start', 'setup']);
    }
  });

  it('shows a refused install as a failed check with main’s reason', async () => {
    const addons = stubAddons([listing()]);
    addons.install.mockResolvedValue({ success: false, error: 'Another add-on is installing.' });
    const { result } = renderHook(() => useAnyAddonInstall());
    act(() => startAddonInstall('vikunja'));
    await waitFor(() =>
      expect(result.current?.error).toEqual({ step: 'check', message: 'Another add-on is installing.', logTail: [] })
    );
    expect(result.current?.steps.map((s) => s.status)).toEqual(['error', 'pending', 'pending']);
    expect(result.current?.done).toBe(false);
  });

  it('shows a rejected install call the same way', async () => {
    const addons = stubAddons([listing()]);
    addons.install.mockRejectedValue(new Error('IPC closed'));
    const { result } = renderHook(() => useAnyAddonInstall());
    act(() => startAddonInstall('twenty'));
    await waitFor(() => expect(result.current?.error?.message).toBe('IPC closed'));
    expect(result.current?.steps[0]).toEqual({ id: 'check', status: 'error' });
  });
});
