import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import type { ProjectPickerProps } from '../ProjectPicker';
import { goToPage } from './goToPage';
import { installChatBridge } from './threadHarness';

// Opening another empty composer before main answers the first send from this one: the open id is
// null before and after, so only the screen can say that the composer is another one.

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({
  ProjectPicker: ({ variant, onSelectProject, onClearProject, onNewEmptyProject }: ProjectPickerProps) =>
    variant === 'scope' ? (
      <>
        <button onClick={() => onSelectProject('p1')}>to project</button>
        <button onClick={onClearProject}>to Home</button>
        <button onClick={onNewEmptyProject}>new empty project</button>
      </>
    ) : null,
}));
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
const project = (id: string, name: string): HermesProjectRecord => ({
  id,
  name,
  slug: id,
  kind: 'host-folder',
  hostPath: `/example/${id}`,
  containerPath: `/workspace/${id}`,
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
});
const garden = project('p1', 'Garden');
const trip = project('p2', 'Trip');
const sentChat: HermesChatThreadSummary = {
  id: 's1',
  title: 'Sent chat',
  agentSlug: 'assistant',
  kind: 'hermes',
  projectId: null,
};

let bridge: FakeBridge;
let chat: FakeHermesChat;
let threads: HermesChatThreadSummary[];
/** Lets main answer the send that is waiting. */
let answerSend: () => void;

const input = () => screen.getByPlaceholderText(/Message|What |Ask /i) as HTMLTextAreaElement;
const transcript = () => [...document.querySelectorAll('.wb-msg')].map((el) => el.textContent).join('|');
const click = async (name: string | RegExp) => {
  await act(async () => fireEvent.click(screen.getAllByRole('button', { name })[0]));
  await ipcCalls.settle();
};
const type = (text: string) => act(async () => setValue(input(), text));
const send = async (text: string) => {
  await type(text);
  await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
  await ipcCalls.settle();
};

/** Main answers: the chat is `s1`, and the lists have it from then on. */
async function answer() {
  threads = [sentChat];
  await act(async () => answerSend());
  await ipcCalls.settle();
}

async function openSentChat() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await bridge.emit('hermes-chat:sessions-changed', undefined);
    // The refresh is debounced (SESSIONS_CHANGED_DEBOUNCE_MS, 400 ms).
    await act(() => vi.advanceTimersByTimeAsync(400));
  } finally {
    vi.useRealTimers();
  }
  await ipcCalls.settle();
  await click('to Home');
  await click(/Sent chat/);
}

describe('opening another empty composer before the first send is answered', () => {
  beforeEach(async () => {
    clearChatScreenSnapshot();
    resetScopeMemoryForTests();
    threads = [];
    ({ bridge, chat } = installChatBridge('s1', (_chat, fake) => ({
      hermesChat: {
        getHistory: async ({ sessionId }) => ({ success: true, sessionId, messages: [] }),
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
        list: ipcCalls.track(async () => ({ success: true, activeId: null as null, projects: [garden] })),
        select: ipcCalls.track(async () => ({ success: true, projects: [garden] })),
        createEmpty: ipcCalls.track(async () => ({
          success: true,
          project: trip,
          activeId: 'p2',
          projects: [garden, trip],
        })),
        onCreateProgress: () => () => {},
        createRunning: async () => ({ success: true, running: null }),
        inspectSources: ipcCalls.track(async () => ({ success: true })),
        countSources: ipcCalls.track(async () => 0),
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
        list: ipcCalls.track(async () => ({ success: true, channels: none, lastOpened: null as null })),
        setLastOpened: ipcCalls.track(async () => ({ success: true })),
      },
    })));
    const start = chat.startChat.getMockImplementation()!;
    chat.startChat.mockImplementationOnce((payload) => {
      const waiting = new Promise<void>((resolve) => (answerSend = resolve));
      return ipcCalls.hold(Promise.all([start(payload), waiting]).then(([result]) => result));
    });
    render(
      <ChatRuntimeHost>
        <WorkbenchChatScreen />
      </ChatRuntimeHost>
    );
    await ipcCalls.settle();
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    setRunningTurnsForTests([]);
    clearRunQueuesForTests();
    resetChatDraftsForTests();
    expect(bridge.unfaked).toEqual([]);
  });

  it('shows an empty composer in the other scope', async () => {
    await send('first words');
    expect(transcript()).toContain('first words');
    await click('to project');
    expect(transcript()).toBe('');
    expect(input().value).toBe('');
  });

  it('leaves the open composer alone when the answer comes, and the sent chat has its message', async () => {
    await send('first words');
    await click('to project');
    await type('for the garden');
    await answer();
    await chat.stream('Here is the reply.');
    expect(transcript()).toBe('');
    expect(input().value).toBe('for the garden');

    await openSentChat();
    expect(transcript()).toContain('first words');
    expect(transcript()).toContain('Here is the reply.');
  });

  it('starts a chat of its own from the new composer', async () => {
    await send('first words');
    await click('to project');
    await send('for the garden');
    const payload = chat.startChat.mock.calls[1][0];
    expect(payload.sessionId).toBeFalsy();
    expect(payload.messages).toEqual([{ role: 'user', content: 'for the garden' }]);
  });

  it('shows an empty composer for a project created meanwhile', async () => {
    await send('first words');
    await click('new empty project');
    await act(async () => fireEvent.change(screen.getByPlaceholderText('Trip planning'), { target: { value: 'Trip' } }));
    await click('Create project');
    expect(transcript()).toBe('');
    await answer();
    expect(transcript()).toBe('');
  });

  it('keeps what was typed after the send, and what was queued, with the chat that sent', async () => {
    await send('first words');
    await send('and then this');
    await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
    expect(input().value).toBe('');
    expect(screen.getByText('and then this')).toBeTruthy();
    await type('half typed');
    await click('to project');
    expect(input().value).toBe('');
    expect(screen.queryByText('and then this')).toBeNull();

    await answer();
    await openSentChat();
    expect(input().value).toBe('half typed');
    expect(screen.getByText('and then this')).toBeTruthy();
  });

  it('keeps an unsent draft, in the same composer', async () => {
    await type('half typed');
    const before = input();
    await click('to project');
    expect(input().value).toBe('half typed');
    expect(input()).toBe(before);
    await click('to Home');
    expect(input()).toBe(before);
  });

  it('keeps an unsent draft in the second composer too', async () => {
    await send('first words');
    await click('to project');
    await type('for the garden');
    const before = input();
    await click('to Home');
    expect(input().value).toBe('for the garden');
    expect(input()).toBe(before);
  });

  it('shows an empty composer when the switch is made from All chats', async () => {
    await send('first words');
    goToPage('All chats');
    await ipcCalls.settle();
    await click('to project');
    await type('for the garden');
    await answer();
    expect(transcript()).toBe('');
    expect(input().value).toBe('for the garden');
  });
});
