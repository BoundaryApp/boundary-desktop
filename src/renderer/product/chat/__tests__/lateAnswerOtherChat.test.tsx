import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import { goToPage } from './goToPage';
import { installChatBridge } from './threadHarness';

// Leaving the conversation pane unmounts the runtime provider, so its last callback answers for a
// chat that may no longer be the open one.

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));
vi.mock('../../circles/CirclesDock', () => ({ CirclesDock: (): null => null }));

import { WorkbenchChatScreen } from '../WorkbenchChatScreen';
import { ChatRuntimeHost } from '../chatRuntimeHost';
import { setValue } from '../../../__tests__/formInput';
import { clearChatScreenSnapshot } from '../chatScreenCache';
import { resetScopeMemoryForTests } from '../scopeMemory';
import { setRunningTurnsForTests } from '../runningTurns';
import { clearRunQueuesForTests } from '../runQueue';
import { resetChatDraftsForTests } from '../chatDrafts';

const none: never[] = [];
const thread = (id: string, title: string): HermesChatThreadSummary => ({
  id,
  title,
  agentSlug: 'assistant',
  kind: 'hermes',
  projectId: null,
});
const sentChat = thread('s1', 'Sent chat');
const chatA = thread('chat-a', 'Chat A');
const chatB = thread('chat-b', 'Chat B');

let bridge: FakeBridge;
let chat: FakeHermesChat;
let threads: HermesChatThreadSummary[];
let lastOpened: { kind: 'hermes'; id: string } | null;
/** Lets main answer the send that is waiting. */
let answerSend: () => void;

const input = () => screen.getByPlaceholderText(/Message|What |Ask /i) as HTMLTextAreaElement;
const transcript = () => [...document.querySelectorAll('.wb-msg')].map((el) => el.textContent).join('|');
const type = (text: string) => act(async () => setValue(input(), text));
const openChat = async (name: string) => {
  await act(async () => fireEvent.click(screen.getAllByRole('button', { name: new RegExp(name) })[0]));
  await ipcCalls.settle();
};
const goToAllChats = async () => {
  goToPage('All chats');
  await ipcCalls.settle();
};
const send = async (text: string) => {
  await type(text);
  await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
  await ipcCalls.settle();
};
const answer = async () => {
  await act(async () => answerSend());
  await ipcCalls.settle();
};

/** Main's chat list is now `next`, and the screen has read it. */
async function list(next: HermesChatThreadSummary[]) {
  threads = next;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await bridge.emit('hermes-chat:sessions-changed', undefined);
    // The refresh is debounced (SESSIONS_CHANGED_DEBOUNCE_MS, 400 ms).
    await act(() => vi.advanceTimersByTimeAsync(400));
  } finally {
    vi.useRealTimers();
  }
  await ipcCalls.settle();
}

const app = (shown: boolean) => <ChatRuntimeHost>{shown ? <WorkbenchChatScreen /> : null}</ChatRuntimeHost>;
let view: ReturnType<typeof render>;

async function start() {
  view = render(app(true));
  await ipcCalls.settle();
}

/** Settings and back: the screen comes back on the chat it had open. */
async function leaveAndReturn() {
  view.rerender(app(false));
  view.rerender(app(true));
  await ipcCalls.settle();
}

function expectOnlyChatB() {
  expect(transcript()).toContain('history of chat-b');
  expect(transcript()).not.toMatch(/first words|hello from A|Here is the reply/);
}

describe('opening another chat from All chats before the send is answered', () => {
  beforeEach(() => {
    clearChatScreenSnapshot();
    resetScopeMemoryForTests();
    threads = [];
    lastOpened = null;
    ({ bridge, chat } = installChatBridge('s1', (_chat, fake) => ({
      hermesChat: {
        getHistory: ipcCalls.track(async ({ sessionId }: { sessionId: string }) => ({
          success: true,
          sessionId,
          messages: [
            { role: 'user' as const, content: 'a question' },
            { role: 'assistant' as const, content: `history of ${sessionId}` },
          ],
        })),
        listThreads: ipcCalls.track(async () => ({ success: true, threads })),
        listProjectMarks: ipcCalls.track(async () => none),
        listMentions: ipcCalls.track(async () => ({ success: true, mentions: none })),
        onSessionsChanged: fake.listen('hermes-chat:sessions-changed'),
      },
      codingFolders: {
        onProgress: () => () => {},
        list: ipcCalls.track(async () => ({ success: true, managed: true, grants: none })),
        busy: ipcCalls.track(async () => ({ busy: false, sessions: none })),
      },
      projects: {
        list: ipcCalls.track(async () => ({ success: true, activeId: null as null, projects: none })),
        onCreateProgress: () => () => {},
        createRunning: async () => ({ success: true, running: null }),
      },
      circles: {
        onCall: () => () => {},
        onChatEvent: () => () => {},
        onChannelsChanged: () => () => {},
      },
      calls: { setLive: async () => {} },
      agents: {
        onChanged: fake.listen('hermes-agents:changed'),
        list: ipcCalls.track(async () => ({ success: true, agents: none, standingDmByAgent: {} as Record<string, string> })),
      },
      channels: {
        list: ipcCalls.track(async () => ({ success: true, channels: none, lastOpened })),
        setLastOpened: ipcCalls.track(async () => ({ success: true })),
      },
    })));
    const startChat = chat.startChat.getMockImplementation()!;
    chat.startChat.mockImplementationOnce((payload) => {
      const waiting = new Promise<void>((resolve) => (answerSend = resolve));
      return ipcCalls.hold(Promise.all([startChat(payload), waiting]).then(([result]) => result));
    });
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    setRunningTurnsForTests([]);
    clearRunQueuesForTests();
    resetChatDraftsForTests();
    expect(bridge.unfaked).toEqual([]);
  });

  describe('sent from an empty composer', () => {
    beforeEach(async () => {
      await start();
      await send('first words');
      await goToAllChats();
      await list([chatB]);
    });

    it('keeps the opened chat and its draft', async () => {
      await openChat('Chat B');
      await type('half typed');
      const before = input();
      await answer();
      expectOnlyChatB();
      expect(input().value).toBe('half typed');
      expect(input()).toBe(before);
    });

    it('keeps the two chats apart, each with its own row and messages', async () => {
      await openChat('Chat B');
      await answer();
      await chat.stream('Here is the reply.');
      expectOnlyChatB();

      await list([sentChat, chatB]);
      await openChat('Sent chat');
      expect(transcript()).toContain('first words');
      expect(transcript()).toContain('Here is the reply.');
      await openChat('Chat B');
      expectOnlyChatB();
    });

    it('opens the sent chat when no other chat was opened', async () => {
      await answer();
      await list([sentChat, chatB]);
      lastOpened = { kind: 'hermes', id: 'chat-b' };
      await leaveAndReturn();
      expect(transcript()).toContain('first words');
    });
  });

  describe('sent from a chat whose send gives it a new id', () => {
    beforeEach(async () => {
      threads = [chatA, chatB];
      lastOpened = { kind: 'hermes', id: 'chat-a' };
      await start();
      expect(transcript()).toContain('history of chat-a');
      await send('hello from A');
    });

    it('keeps the opened chat and gives the new id to the chat that sent', async () => {
      await goToAllChats();
      await openChat('Chat B');
      await type('half typed');
      await answer();
      expectOnlyChatB();
      expect(input().value).toBe('half typed');

      await openChat('Chat A');
      expect(transcript()).toContain('hello from A');
      await openChat('Chat B');
      expectOnlyChatB();
    });

    it('keeps the opened chat when the running turn moves to another session', async () => {
      await answer();
      await goToAllChats();
      await openChat('Chat B');
      await bridge.emit('hermes-chat:phase', { requestId: chat.requestId(), sessionId: 's2', phase: 'preparing' });
      await ipcCalls.settle();
      expectOnlyChatB();
    });

    it('takes the new id when the chat that sent is open again', async () => {
      await goToAllChats();
      await openChat('Chat B');
      await goToAllChats();
      await openChat('Chat A');
      await answer();
      await chat.finish();
      await ipcCalls.settle();
      await send('and again');
      expect(chat.startChat.mock.calls[1]?.[0].sessionId).toBe('s1');
    });
  });
});
