import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installElectronAPI, stubElectronAPI } from '../../__tests__/electronApiFake';
import { ProductReadyShell } from '../ProductReadyShell';
import { noteDesktopAgentDocument, resetDesktopPanelForTests, setDesktopPanelOpen } from '../desktopAgent/desktopPanel';
import { openSettings } from '../settingsNavigation';
import { openInference } from '../inference/inferenceNavigation';
import { openAddonPage, resetAddonPageRequests } from '../addons/addonNavigation';

vi.mock('../desktopAgent/DesktopAgentHost', async () => {
  const { useDesktopPanelOpen } = await import('../desktopAgent/desktopPanel');
  return { DesktopAgentHost: () => <div>{useDesktopPanelOpen() ? 'panel-open' : 'panel-closed'}</div> };
});
vi.mock('../chat/WorkbenchChatScreen', () => ({ WorkbenchChatScreen: () => <div>chat-screen</div> }));
vi.mock('../ProductSettingsScreen', () => ({ ProductSettingsScreen: () => <div>settings-screen</div> }));

describe('a link in the desktop panel to a screen only the app window has (ADR 0058 §14, BD-1045)', () => {
  const links: [string, () => void][] = [
    ['Settings', () => openSettings({ tab: 'access' })],
    ['Inference', () => openInference()],
    ['an add-on’s page', () => openAddonPage('twenty')],
  ];
  const showWindow = vi.fn(async () => undefined);
  let forget = (): void => undefined;

  beforeEach(() => {
    installElectronAPI();
    resetDesktopPanelForTests();
    showWindow.mockClear();
    stubElectronAPI({
      desktopAgent: {
        get: vi.fn().mockResolvedValue({ available: true, on: true, hidden: false, shortcut: null }),
        showWindow,
      },
    });
  });
  afterEach(() => {
    forget();
    resetAddonPageRequests();
  });

  async function openPanel(focused: boolean) {
    const panel = document.implementation.createHTMLDocument('panel');
    vi.spyOn(panel, 'hasFocus').mockReturnValue(focused);
    render(<ProductReadyShell view="chat" onNavigate={vi.fn()} />);
    await screen.findByText('panel-closed');
    forget = noteDesktopAgentDocument('panel', panel);
    act(() => setDesktopPanelOpen(true));
    expect(screen.getByText('panel-open')).toBeTruthy();
  }

  it.each(links)('pressed in the panel, brings the window forward and closes the panel: %s', async (_name, follow) => {
    await openPanel(true);
    act(follow);
    expect(showWindow).toHaveBeenCalledOnce();
    expect(screen.getByText('panel-closed')).toBeTruthy();
  });

  it.each(links)('pressed in the app window, leaves the panel open: %s', async (_name, follow) => {
    await openPanel(false);
    act(follow);
    expect(showWindow).not.toHaveBeenCalled();
    expect(screen.getByText('panel-open')).toBeTruthy();
  });
});
