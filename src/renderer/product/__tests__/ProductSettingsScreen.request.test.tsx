import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { ProductSettingsScreen } from '../ProductSettingsScreen';

vi.mock('../CalendarsPanel', () => ({
  CalendarsPanel: ({ connectFromChat }: { connectFromChat?: boolean }) => (
    <p>{`calendars connect:${connectFromChat ? 'yes' : 'no'}`}</p>
  ),
}));
vi.mock('../writingVoices/WritingVoicesPanel', () => ({
  WritingVoicesPanel: ({ startCreating }: { startCreating?: boolean }) => (
    <p>{`voices creating:${startCreating ? 'yes' : 'no'}`}</p>
  ),
}));

function stub(): void {
  stubElectronAPI({
    onboarding: {
      getStatus: vi.fn().mockResolvedValue({ configured: false, encryptionAvailable: true, appDefault: null, slots: {} }),
    },
  });
}

describe('ProductSettingsScreen request', () => {
  it('hands the connect step to Calendars', () => {
    stub();
    render(<ProductSettingsScreen onBack={() => undefined} request={{ tab: 'calendars', connectFromChat: true }} />);
    expect(screen.getByText('calendars connect:yes')).toBeTruthy();
  });

  it('hands the create step to Writing voices', () => {
    stub();
    render(<ProductSettingsScreen onBack={() => undefined} request={{ tab: 'writing-voices', newWritingVoice: true }} />);
    expect(screen.getByText('voices creating:yes')).toBeTruthy();
  });

  it('keeps the request to the tab it named', () => {
    stub();
    render(<ProductSettingsScreen onBack={() => undefined} request={{ tab: 'writing-voices', connectFromChat: true }} />);
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Calendars' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Calendars' }));
    expect(screen.getByText('calendars connect:no')).toBeTruthy();
  });
});
