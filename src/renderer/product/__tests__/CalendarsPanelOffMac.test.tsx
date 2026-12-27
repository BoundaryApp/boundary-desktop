import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadOn } from '../../__tests__/loadOn';
import { calendarsApi, stubCalendars } from './calendarsHarness';

/** The panel as a Windows window loads it, with the capability store that copy reads. */
async function openConnect(capabilities: { hostCallbacks?: boolean } = {}) {
  const { CalendarsPanel } = await loadOn('windows', async () => {
    const stack = await import('../stackCapabilities');
    stack.setStackCapabilitiesForTests(capabilities);
    return import('../CalendarsPanel');
  });
  render(<CalendarsPanel />);
  fireEvent.click(await screen.findByRole('button', { name: /Connect calendar/ }));
}

describe('CalendarsPanel off macOS', () => {
  beforeEach(stubCalendars);

  it('starts on iCloud and never offers the calendars on this Mac', async () => {
    await openConnect();
    expect((screen.getByRole('radio', { name: /^iCloud/ }) as HTMLInputElement).checked).toBe(true);
    expect(calendarsApi.prepare).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Needs an app-specific password')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Google Calendar|Outlook/ })).toBeNull();
    expect(screen.getByRole('dialog').textContent).not.toMatch(/\bMac\b/);
  });

  it('names this computer on the sign-in step and leaves the Mac out of the walkthrough', async () => {
    await openConnect();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('dialog').textContent).toContain('The password stays on this computer and goes only to iCloud.');
    expect(screen.getByRole('dialog').textContent).not.toMatch(/\bMac\b/);
    fireEvent.click(screen.getByRole('button', { name: 'Show me how' }));
    expect(screen.queryByRole('button', { name: /Rather not make a password/ })).toBeNull();
    expect(calendarsApi.macStatus).not.toHaveBeenCalled();
  });

  it('doesn’t explain a missing Mac source when the stack is on another computer', async () => {
    await openConnect({ hostCallbacks: false });
    expect(screen.queryByText(/Your agent runs on another computer/)).toBeNull();
  });
});
