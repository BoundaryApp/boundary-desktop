import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { ProductReadyShell } from '../ProductReadyShell';
import { openSettings } from '../settingsNavigation';
import { openAddonPage, openTwenty, resetAddonPageRequests } from '../addons/addonNavigation';
import { openInference } from '../inference/inferenceNavigation';

vi.mock('../desktopAgent/DesktopAgentHost', () => ({
  DesktopAgentHost: () => <div>desktop-agent-host</div>,
}));

vi.mock('../agentButton/AgentWindow', () => ({
  AgentWindow: () => <section role="dialog" aria-label="agent window" />,
}));
vi.mock('../chat/WorkbenchChatScreen', () => ({
  WorkbenchChatScreen: () => <div>chat-screen</div>,
}));

vi.mock('../AssistantServicesScreen', () => ({
  AssistantServicesScreen: () => <div>services-screen</div>,
}));

vi.mock('../ProductSettingsScreen', () => ({
  ProductSettingsScreen: ({ onBack, panelOpen }: { onBack: () => void; panelOpen: boolean }) => (
    <div>
      <span>{`settings-screen${panelOpen ? ' panel:open' : ''}`}</span>
      <button type="button" onClick={onBack}>
        back-to-chat
      </button>
    </div>
  ),
}));

vi.mock('../inference/InferenceScreen', () => ({
  InferenceScreen: ({ focusPerson }: { focusPerson?: { person?: string; tab?: string } }) => (
    <div>inference-screen:{focusPerson?.person ?? focusPerson?.tab ?? 'none'}</div>
  ),
}));

vi.mock('../ResourcesScreen', () => ({
  ResourcesScreen: () => <div>resources-screen</div>,
}));

vi.mock('../circles/CirclesScreen', () => ({
  CirclesScreen: () => <div>circles-screen</div>,
}));

vi.mock('../whatsNew/WhatsNewScreen', () => ({
  WhatsNewScreen: ({ scrollTo }: { scrollTo?: string }) => <div>whats-new-screen:{scrollTo ?? 'top'}</div>,
}));

vi.mock('../whatsNew/GuideScreen', () => ({
  GuideScreen: ({ guideId }: { guideId: string }) => <div>guide-screen:{guideId}</div>,
}));

vi.mock('../../experiments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../experiments')>()),
  rendererExperiments: [{ Overlay: () => <div>experiment-overlay</div> }],
}));

describe('ProductReadyShell navigation', () => {
  it('reports the open screen and sheet to main', () => {
    const api = window.electronAPI as unknown as { hostBridge?: object };
    const hostBridge = api.hostBridge;
    const reportScreen = vi.fn(async () => undefined);
    api.hostBridge = { ...hostBridge, reportScreen };
    const onNavigate = vi.fn();
    const { rerender } = render(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    expect(reportScreen).toHaveBeenLastCalledWith({ view: 'chat', sheet: null });
    act(() => openSettings({ tab: 'passwords' }));
    expect(reportScreen).toHaveBeenLastCalledWith({ view: 'chat', sheet: 'passwords' });
    rerender(<ProductReadyShell view="services" onNavigate={onNavigate} />);
    expect(reportScreen).toHaveBeenLastCalledWith({ view: 'services', sheet: null });
    api.hostBridge = hostBridge;
  });

  it('opens a panel over Settings when Settings is the open screen', () => {
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="settings" onNavigate={onNavigate} />);
    act(() => openSettings({ tab: 'passwords', agentSlug: 'researcher' }));
    expect(screen.getByRole('dialog', { name: 'Passwords & Logins' })).toBeTruthy();
    expect(screen.getByText('settings-screen panel:open')).toBeTruthy();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('closes an open panel when the Settings page itself is asked for', () => {
    render(<ProductReadyShell view="settings" onNavigate={vi.fn()} />);
    act(() => openSettings({ tab: 'updates' }));
    expect(screen.getByRole('dialog', { name: 'Updates' })).toBeTruthy();
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => openSettings({ tab: 'updates' }));
    act(() => openSettings({ tab: 'general' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('goes to Services first for a panel asked for over it, and opens it there', () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<ProductReadyShell view="settings" onNavigate={onNavigate} />);
    act(() => openSettings({ tab: 'calendars', over: 'services' }));
    expect(onNavigate).toHaveBeenCalledWith('services');
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<ProductReadyShell view="services" onNavigate={onNavigate} />);
    expect(screen.getByRole('dialog', { name: 'Calendars' })).toBeTruthy();
    // Leaving closes it, and coming back doesn't bring it back.
    rerender(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    rerender(<ProductReadyShell view="services" onNavigate={onNavigate} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('moves to Services when a Circle links to Twenty’s page', () => {
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="circles" onNavigate={onNavigate} />);
    expect(onNavigate).not.toHaveBeenCalledWith('services');
    act(() => openTwenty({ row: 'twenty-offered-c1-ada-twenty.main' }));
    expect(onNavigate).toHaveBeenCalledWith('services');
    resetAddonPageRequests();
  });

  it('closes the sheet that asked for an add-on’s page, also when Services is already open', () => {
    render(<ProductReadyShell view="services" onNavigate={vi.fn()} />);
    act(() => openSettings({ tab: 'passwords' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => openAddonPage('n8n'));
    expect(screen.queryByRole('dialog')).toBeNull();
    resetAddonPageRequests();
  });

  it('doesn’t move to Services for a Twenty link made before it mounted', () => {
    openTwenty();
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="circles" onNavigate={onNavigate} />);
    expect(onNavigate).not.toHaveBeenCalledWith('services');
    resetAddonPageRequests();
  });

  it('opens the Settings screen for the page itself', () => {
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    act(() => openSettings({ tab: 'general' }));
    expect(onNavigate).toHaveBeenCalledWith('settings');
  });

  it('defaults to chat and switches Services / Settings via the rail', () => {
    const onNavigate = vi.fn();
    const { rerender } = render(
      <ProductReadyShell view="chat" onNavigate={onNavigate} />
    );
    expect(screen.getByText('chat-screen')).toBeTruthy();
    const chat = screen.getByLabelText('Chat');
    expect(chat.getAttribute('aria-current')).toBe('page');
    expect(chat.className).toContain('is-on');
    expect(chat.className).toContain('wb-icon-btn');
    expect(document.querySelector('.workbench')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Services'));
    expect(onNavigate).toHaveBeenCalledWith('services');

    rerender(<ProductReadyShell view="services" onNavigate={onNavigate} />);
    expect(screen.getByText('services-screen')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Resources'));
    expect(onNavigate).toHaveBeenCalledWith('resources');

    rerender(<ProductReadyShell view="resources" onNavigate={onNavigate} />);
    expect(screen.getByText('resources-screen')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Settings'));
    expect(onNavigate).toHaveBeenCalledWith('settings');

    rerender(<ProductReadyShell view="settings" onNavigate={onNavigate} />);
    expect(screen.getByText('settings-screen')).toBeTruthy();

    fireEvent.click(screen.getByText('back-to-chat'));
    expect(onNavigate).toHaveBeenCalledWith('chat');
  });

  it('switches destinations from keyboard shortcuts', () => {
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    expect(onNavigate).toHaveBeenLastCalledWith('circles');
    fireEvent.keyDown(window, { key: '3', ctrlKey: true });
    expect(onNavigate).toHaveBeenLastCalledWith('inference');
    fireEvent.keyDown(window, { key: '4', ctrlKey: true });
    expect(onNavigate).toHaveBeenLastCalledWith('services');
    fireEvent.keyDown(window, { key: '5', ctrlKey: true });
    expect(onNavigate).toHaveBeenLastCalledWith('resources');
    // Nothing is on ⌘6.
    onNavigate.mockClear();
    fireEvent.keyDown(window, { key: '6', ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(onNavigate).toHaveBeenLastCalledWith('settings');
  });

  it('renders each destination’s screen', () => {
    const { rerender } = render(<ProductReadyShell view="chat" onNavigate={vi.fn()} />);
    const screens: [Parameters<typeof ProductReadyShell>[0]['view'], string][] = [
      ['chat', 'chat-screen'],
      ['circles', 'circles-screen'],
      ['inference', 'inference-screen:none'],
      ['services', 'services-screen'],
      ['resources', 'resources-screen'],
      ['settings', 'settings-screen'],
      ['whats-new', 'whats-new-screen:top'],
    ];
    for (const [view, text] of screens) {
      rerender(<ProductReadyShell view={view} onNavigate={vi.fn()} />);
      expect(screen.getByText(text), view).toBeTruthy();
    }
    rerender(
      <ProductReadyShell view="whats-new" onNavigate={vi.fn()} whatsNewRequest={{ seq: 1, guide: 'g1' }} />
    );
    expect(screen.getByText('guide-screen:g1')).toBeTruthy();
    rerender(
      <ProductReadyShell view="whats-new" onNavigate={vi.fn()} whatsNewRequest={{ seq: 2, version: 'v2' }} />
    );
    expect(screen.getByText('whats-new-screen:v2')).toBeTruthy();
  });

  it('switches to Chat from ⌘1 on another destination', () => {
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="resources" onNavigate={onNavigate} />);
    fireEvent.keyDown(window, { key: '1', ctrlKey: true });
    expect(onNavigate).toHaveBeenLastCalledWith('chat');
  });

  it('opens Inference at a person from a link about their model', () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    act(() => openInference({ person: 'b'.repeat(64) }));
    expect(onNavigate).toHaveBeenLastCalledWith('inference');
    rerender(<ProductReadyShell view="inference" onNavigate={onNavigate} />);
    expect(screen.getByText(`inference-screen:${'b'.repeat(64)}`)).toBeTruthy();
  });

  it('forgets the person once Inference is left, so a later visit opens on Stack', () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    act(() => openInference({ person: 'b'.repeat(64) }));
    rerender(<ProductReadyShell view="inference" onNavigate={onNavigate} />);
    rerender(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    rerender(<ProductReadyShell view="inference" onNavigate={onNavigate} />);
    expect(screen.getByText('inference-screen:none')).toBeTruthy();
  });

  it('opens Inference on the tab a link names, and forgets it once left', () => {
    const { rerender } = render(<ProductReadyShell view="inference" onNavigate={vi.fn()} />);
    act(() => openInference({ tab: 'connections' }));
    expect(screen.getByText('inference-screen:connections')).toBeTruthy();
    rerender(<ProductReadyShell view="chat" onNavigate={vi.fn()} />);
    rerender(<ProductReadyShell view="inference" onNavigate={vi.fn()} />);
    expect(screen.getByText('inference-screen:none')).toBeTruthy();
  });

  it('opens Chat first when a chat command arrives on another destination', () => {
    const onNavigate = vi.fn();
    render(<ProductReadyShell view="resources" onNavigate={onNavigate} />);
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true });
    expect(onNavigate).toHaveBeenLastCalledWith('chat');
  });

  it('shows the agent button everywhere but Chat, and ⌘J opens the agent window from it', () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    expect(screen.queryByRole('button', { name: /^Ask / })).toBeNull();
    // ⌘J on Chat does nothing, and isn't sent on to Chat as a chat command.
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'agent window' })).toBeNull();

    rerender(<ProductReadyShell view="resources" onNavigate={onNavigate} />);
    const button = screen.getByRole('button', { name: /^Ask / });
    // At its default spot the content area keeps room for it.
    expect(button.parentElement?.className).toContain('wb-agent-room');
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    // The window sits beside the button in the content area, so a sheet's inert covers both.
    expect(screen.getByRole('dialog', { name: 'agent window' }).parentElement).toBe(button.parentElement);
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: 'agent window' })).toBeNull();

    // Going to Chat closes it; coming back leaves it closed.
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    rerender(<ProductReadyShell view="chat" onNavigate={onNavigate} />);
    rerender(<ProductReadyShell view="resources" onNavigate={onNavigate} />);
    expect(screen.queryByRole('dialog', { name: 'agent window' })).toBeNull();
  });

  it('with the desktop button on, mounts it and shows no in-window button on any screen (ADR 0058 §2)', async () => {
    stubElectronAPI({
      desktopAgent: { get: vi.fn().mockResolvedValue({ available: true, on: true, hidden: false, shortcut: null }) },
    });
    const { rerender } = render(<ProductReadyShell view="resources" onNavigate={vi.fn()} />);
    expect(await screen.findByText('desktop-agent-host')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Ask / })).toBeNull();
    expect(document.querySelector('.wb-agent-room')).toBeNull();
    rerender(<ProductReadyShell view="circles" onNavigate={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /^Ask / })).toBeNull();
  });

  it('with the desktop button off, keeps the in-window button and mounts no desktop one', async () => {
    stubElectronAPI({
      desktopAgent: { get: vi.fn().mockResolvedValue({ available: true, on: false, hidden: false, shortcut: null }) },
    });
    render(<ProductReadyShell view="resources" onNavigate={vi.fn()} />);
    await act(async () => undefined);
    expect(screen.getByRole('button', { name: /^Ask / })).toBeTruthy();
    expect(screen.queryByText('desktop-agent-host')).toBeNull();
  });
});

describe('experiment overlays', () => {
  it('draws an experiment overlay and makes it inert while a settings sheet is open', () => {
    render(<ProductReadyShell view="chat" onNavigate={vi.fn()} />);
    const overlay = screen.getByText('experiment-overlay');
    expect(overlay.closest('[inert]')).toBeNull();
    act(() => openSettings({ tab: 'passwords' }));
    expect(screen.getByText('experiment-overlay').closest('[inert]')).not.toBeNull();
  });
});
