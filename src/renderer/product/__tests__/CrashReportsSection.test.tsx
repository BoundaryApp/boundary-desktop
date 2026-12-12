import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { CrashReportsView } from '../../../shared/crashReports';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { CrashReportsSection } from '../CrashReportsSection';

const base: CrashReportsView = { available: true, on: false, fromEnv: false, active: false, restartNeeded: false };

interface Harness {
  api: { get: Mock; set: Mock; restart: Mock; onChanged: Mock };
  setView: (next: Partial<CrashReportsView>) => void;
  fireChanged: () => void;
}

function setup(view: Partial<CrashReportsView> = {}, restart: { success: boolean; error?: string } = { success: true }): Harness {
  let current: CrashReportsView = { ...base, ...view };
  let changed: () => void = () => undefined;
  const api = {
    get: vi.fn(async () => current),
    set: vi.fn(async (on: boolean) => {
      current = { ...current, on, restartNeeded: on !== base.on };
      return { success: true };
    }),
    restart: vi.fn(async () => restart),
    onChanged: vi.fn((callback: () => void): (() => void) => {
      changed = callback;
      return () => undefined;
    }),
  };
  stubElectronAPI({ crashReports: api });
  return {
    api,
    setView: (next: Partial<CrashReportsView>) => {
      current = { ...current, ...next };
    },
    fireChanged: () => changed(),
  };
}

async function renderSection() {
  await act(async () => {
    render(<CrashReportsSection />);
  });
}

afterEach(cleanup);

describe('CrashReportsSection', () => {
  it('renders nothing when the build has no DSN', async () => {
    setup({ available: false });
    await renderSection();
    expect(screen.queryByText('Crash reports')).toBeNull();
  });

  it('shows the switch off by default and turns it on', async () => {
    const { api } = setup();
    await renderSection();
    const toggle = screen.getByRole('switch', { name: 'Send crash reports' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(api.set).toHaveBeenCalledWith(true);
  });

  it('shows the restart line when a restart is needed', async () => {
    setup({ on: true, restartNeeded: true });
    await renderSection();
    expect(screen.getByText(/Takes effect when .* restarts\./)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
  });

  it('shows the refusal text when the restart is refused', async () => {
    const { api } = setup({ on: true, restartNeeded: true }, { success: false, error: 'End the call first, then restart.' });
    await renderSection();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    });
    expect(api.restart).toHaveBeenCalledTimes(1);
    expect(screen.getByText('End the call first, then restart.')).toBeTruthy();
  });

  it('disables the switch when the environment sets it', async () => {
    setup({ on: true, fromEnv: true });
    await renderSection();
    expect(screen.getByRole('switch', { name: 'Send crash reports' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/Set by BOUNDARY_CRASH_REPORTS/)).toBeTruthy();
  });

  it('reloads when the switch changes elsewhere', async () => {
    const { api, setView, fireChanged } = setup();
    await renderSection();
    setView({ on: true, restartNeeded: true });
    await act(async () => {
      fireChanged();
    });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('switch', { name: 'Send crash reports' }).getAttribute('aria-checked')).toBe('true');
  });
});
