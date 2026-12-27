import '../../__tests__/asMac';
import React, { useState } from 'react';
import { act, cleanup, configure, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge, fakeHermesChat, settle, withIdleMain, type FakeBridge } from '../../__tests__/fakeBridge';
import type { CodingAccessRequestEvent } from '../../../shared/types/codingFolders';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';

/**
 * A coding-access request as the user meets it: it arrives in the agent window, whose link opens
 * Chat, where the card is answered. The real shell, window, Chat and thread, fed by main's real
 * list of pending requests through a fake bridge.
 */

configure({ defaultHidden: true });

vi.mock('streamdown', () => import('../../__tests__/streamdownMock'));
vi.mock('../../experiments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../experiments')>()),
  rendererExperiments: [],
}));

const main = vi.hoisted(() => ({ send: (_channel: string, _payload: unknown): void => undefined }));
vi.mock('../../../main/services/windows', () => ({
  broadcast: (channel: string, payload: unknown) => main.send(channel, payload),
}));
vi.mock('../../../main/services/assistant/hermes/hermesSessionIds', () => ({
  sameChatId: (a: string, b: string) => a.replace('runtime', 'stored') === b.replace('runtime', 'stored'),
}));
vi.mock('../../../main/services/assistant/hermes/hermesProjectStore', () => ({
  getStoredHermesProject: (): null => null,
}));
vi.mock('../../../main/services/assistant/coding/codingMounts', () => ({ currentCodingRoots: (): string[] => [] }));

// The screen behind the window and the shell's own overlays are out of scope here.
vi.mock('../ProductIconRail', () => ({ ProductIconRail: (): null => null }));
vi.mock('../ResourcesScreen', () => ({ ResourcesScreen: () => <div>resources-screen</div> }));
vi.mock('../circles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../circles')>()),
  CircleOfferAlerts: (): null => null,
  PlacedCallBar: (): null => null,
  RingCards: (): null => null,
  useCallCheck: (): void => undefined,
  useCircleNotificationClicks: (): void => undefined,
}));
vi.mock('../addons/AddonStoppedAlert', () => ({
  AddonStoppedAlerts: (): null => null,
  AddonAttentionDot: (): null => null,
}));
// Its windows are the OS's; the panel draws in the page here.
vi.mock('../desktopAgent/DesktopAgentHost', async () => {
  const { useDesktopPanelOpen } = await import('../desktopAgent/desktopPanel');
  return {
    DesktopAgentHost: ({ panel }: { panel: React.ReactNode }) => (useDesktopPanelOpen() ? <aside>{panel}</aside> : null),
  };
});
vi.mock('../updates', () => ({ UpdateCard: (): null => null }));

import {
  holdCodingAccessRequest,
  listCodingAccessRequests,
  resetCodingAccessRequestsForTests,
  settleCodingAccessRequest,
} from '../../../main/services/assistant/coding/pendingCodingAccess';
import { ProductReadyShell } from '../ProductReadyShell';
import type { ProductDestination } from '../destinations';
import { resetIpcStoresForTests } from '../../lib/ipcStore';
import { resetDesktopPanelForTests, setDesktopPanelOpen } from '../desktopAgent/desktopPanel';
import { dispatchAppCommand } from '../useAppShortcuts';
import { resetPanelChatForTests } from '../agentPanel/agentPanelChat';
import { resetChatOpenRequestsForTests } from '../chat/chatOpenRequests';
import { clearChatScreenSnapshot } from '../chat/chatScreenCache';

const hob: AgentProfile = {
  slug: 'hermes',
  displayName: 'Hermes',
  handle: 'Hermes',
  role: 'Assistant',
  builtIn: true,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const thread: HermesChatThreadSummary = {
  id: 's-stored',
  title: 'Plan the launch',
  updatedAt: '2026-11-12T09:00:00.000Z',
  kind: 'hermes',
  agentSlug: 'hermes',
  projectId: null,
};

/** Hermes runs the chat under this id, and names it in the request. */
const RUNTIME_ID = 's-runtime';

function request(partial: Partial<CodingAccessRequestEvent> = {}): CodingAccessRequestEvent {
  return {
    id: 'a1',
    sessionId: RUNTIME_ID,
    requestId: 'r1',
    hostPath: '/Users/ada/Code/contact-api',
    name: 'contact-api',
    exists: true,
    isGit: true,
    projectId: null,
    projectFolderId: null,
    projectFolderName: null,
    refuseMessage: null,
    ...partial,
  };
}

let bridge: FakeBridge;
/** **Keep the agent button on the desktop**. */
let desktopOn: boolean;

function Shell() {
  const [view, setView] = useState<ProductDestination>('resources');
  return <ProductReadyShell view={view} onNavigate={setView} />;
}

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  resetPanelChatForTests();
  resetChatOpenRequestsForTests();
  clearChatScreenSnapshot();
  resetCodingAccessRequestsForTests();
  resetIpcStoresForTests();
  resetDesktopPanelForTests();
  desktopOn = false;
  bridge = createFakeBridge();
  main.send = bridge.main.send;
  const chat = fakeHermesChat(bridge, RUNTIME_ID);
  bridge.install(
    withIdleMain(bridge, {
      hermesChat: {
        ...chat.leaves,
        listThreads: async () => ({ success: true, threads: [thread] }),
        listMentions: async () => ({ success: true, mentions: [] }),
        listProjectMarks: async () => [],
      },
      agents: {
        list: async () => ({ success: true, agents: [hob], standingDmByAgent: {} }),
        onChanged: bridge.listen('hermes-agents:changed'),
      },
      projects: {
        list: async () => ({ success: true, projects: [], activeId: null }),
        createRunning: async () => ({ success: true, running: null }),
        onCreateProgress: bridge.listen('hermes-projects:create-progress'),
      },
      codingFolders: {
        list: async () => ({ success: true, managed: true, grants: [] }),
        busy: async () => ({ busy: false, sessions: [] }),
        onProgress: bridge.listen('coding-folders:progress'),
        listAccessRequests: async (sessionId) => listCodingAccessRequests(sessionId),
        settleAccessRequest: async ({ id }) => settleCodingAccessRequest(id),
      },
      circles: { onChannelsChanged: bridge.listen('circles:chat-channels'), onChatEvent: bridge.listen('circles:chat-event') },
      channels: {
        list: async () => ({ success: true, channels: [], lastOpened: null }),
        setLastOpened: async () => ({ success: true }),
      },
      desktopAgent: {
        showWindow: async () => undefined,
        get: async () => ({ available: desktopOn, on: desktopOn, hidden: false, shortcut: null }),
        onChanged: bridge.listen('desktop-agent:changed'),
        onHiddenChanged: bridge.listen('desktop-agent:hidden'),
      },
      updates: { onOpen: bridge.listen('updates:open') },
    })
  );
});

afterEach(async () => {
  await settle();
  cleanup();
  vi.useRealTimers();
  expect(bridge.unfaked).toEqual([]);
});

const press = async (name: string) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })));
  await settle();
};

/** Main raises a request, as `askForCodingAccess` does. */
const ask = async (event: CodingAccessRequestEvent) => {
  if (holdCodingAccessRequest(event)) await bridge.emit('coding-folders:access-request', event);
};

const agentWindow = () => screen.queryByRole('dialog', { name: 'Hermes, only you see this' });
const card = () => screen.queryByRole('heading', { name: 'Let the coding agent work in contact-api?' });

describe('a coding-access request across views', () => {
  it('shows the full card in Chat after Answer in Chat', async () => {
    render(<Shell />);
    await settle();
    await press('Ask Hermes');
    await ask(request());
    expect(card()).toBeNull();
    await press('Answer in Chat');

    expect(agentWindow()).toBeNull();
    expect(card()).toBeTruthy();
  });

  it('is gone from the agent window once answered in Chat, and not asked again that turn', async () => {
    render(<Shell />);
    await settle();
    await press('Ask Hermes');
    await ask(request());
    await press('Answer in Chat');
    await press('Not now');
    expect(card()).toBeNull();
    await ask(request({ id: 'a2' }));
    expect(card()).toBeNull();

    act(() => dispatchAppCommand('go-resources'));
    await settle();
    await press('Ask Hermes');
    expect(agentWindow()).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Answer in Chat' })).toBeNull();
  });

  it('shows the full card in Chat from the desktop panel’s link, and an answer clears the panel', async () => {
    desktopOn = true;
    render(<Shell />);
    await settle();
    act(() => setDesktopPanelOpen(true));
    await settle();
    await ask(request());
    expect(card()).toBeNull();
    await press('Answer in Boundary’s window');
    expect(card()).toBeTruthy();

    act(() => setDesktopPanelOpen(true));
    await settle();
    expect(screen.getByRole('button', { name: 'Answer in Boundary’s window' })).toBeTruthy();
    await press('Not now');
    expect(card()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Answer in Boundary’s window' })).toBeNull();
  });
});
