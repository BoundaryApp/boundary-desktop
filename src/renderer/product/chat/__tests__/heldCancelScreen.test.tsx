import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type {
  HermesCancelledSend,
  HermesChatThreadSummary,
  HermesRunningTurn,
} from '../../../../shared/types/hermesChat';
import { installChatBridge } from './threadHarness';

// Cancel on a held new chat, from the screen down to the composer (workload plan Phase 1): the
// text outlives the chat, whichever composer is opened next.

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));
vi.mock('../../circles/CirclesDock', () => ({ CirclesDock: (): null => null }));

import { WorkbenchChatScreen } from '../WorkbenchChatScreen';
import { ChatRuntimeHost } from '../chatRuntimeHost';
import { setValue } from '../../../__tests__/formInput';
import { dispatchAppCommand } from '../../useAppShortcuts';
import { clearChatScreenSnapshot } from '../chatScreenCache';
import { resetScopeMemoryForTests } from '../scopeMemory';
import { setRunningTurnsForTests } from '../runningTurns';
import { clearRunQueuesForTests, enqueuePrompt } from '../runQueue';
import { resetChatDraftsForTests } from '../chatDrafts';
import { resetHeldActionsForTests, cancelHeldTurn } from '../heldActions';
import { resetNewChatDraftForTests } from '../newChatDraft';

const none: never[] = [];
let bridge: FakeBridge;
let chat: FakeHermesChat;
let onListen: (() => void) | null = null;
let threads: HermesChatThreadSummary[] = [];
const cancelHeldSend = vi.fn(async (): Promise<HermesCancelledSend | null> => ({ text: 'first words', newChat: true }));

const input = () => screen.getByPlaceholderText(/Message|What |Ask /i) as HTMLTextAreaElement;
const transcript = () => [...document.querySelectorAll('.wb-msg')].map((el) => el.textContent).join('|');
const running = (...turns: HermesRunningTurn[]) => bridge.emit('hermes-chat:running', turns);
const turnOf = (over: Partial<HermesRunningTurn> = {}): HermesRunningTurn => ({
  requestId: chat.requestId(),
  sessionIds: ['s1'],
  agentSlug: null,
  startedAt: '2026-12-30T10:00:00Z',
  admission: 'held',
  ...over,
});
const command = async (name: 'new-chat') => {
  await act(async () => dispatchAppCommand(name));
  await ipcCalls.settle();
};
const click = async (name: string | RegExp) => {
  await act(async () => fireEvent.click(screen.getAllByRole('button', { name })[0]));
  await ipcCalls.settle();
};

async function open() {
  render(
    <ChatRuntimeHost>
      <WorkbenchChatScreen />
    </ChatRuntimeHost>
  );
  await ipcCalls.settle();
}

/** Sends from the composer on screen; main makes the chat `s1` and holds the turn. */
async function sendHeld(text: string) {
  await act(async () => setValue(input(), text));
  const listening = new Promise<void>((resolve) => {
    onListen = resolve;
  });
  await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
  await act(() => listening);
  await ipcCalls.settle();
  await running(turnOf());
  await bridge.emit('hermes-chat:phase', { requestId: chat.requestId(), sessionId: 's1', phase: 'held' });
}

/** Main ends a cancelled turn the way it ends a stopped one, then unlists it. */
async function mainEnds() {
  await chat.finish({ finishReason: 'cancel' });
  await running();
  await ipcCalls.settle();
}

async function cancelOpen() {
  await click('Cancel');
  await mainEnds();
}

describe('Cancel on a held new chat', () => {
  beforeEach(() => {
    clearChatScreenSnapshot();
    resetScopeMemoryForTests();
    threads = [];
    ({ bridge, chat } = installChatBridge('s1', (_chat, fake) => ({
      hermesChat: {
        cancelHeldSend: ipcCalls.track(cancelHeldSend),
        getHistory: async ({ sessionId }) => ({ success: true, sessionId, messages: [] }),
        onChatChunk: (cb) => {
          const off = fake.listen('hermes-chat:chunk')(cb);
          onListen?.();
          return off;
        },
        listThreads: ipcCalls.track(async () => ({ success: true, threads })),
        createHermesChat: ipcCalls.track(async () => ({
          success: true,
          thread: { id: 't-new', title: 'New chat', agentSlug: 'assistant', kind: 'hermes' as const },
        })),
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
    onListen = null;
    cancelHeldSend.mockClear();
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    setRunningTurnsForTests([]);
    clearRunQueuesForTests();
    resetChatDraftsForTests();
    resetHeldActionsForTests();
    resetNewChatDraftForTests();
    expect(bridge.unfaked).toEqual([]);
  });

  it('takes the message off an empty composer’s screen and keeps its text through navigation', async () => {
    await open();
    await sendHeld('first words');
    await running(turnOf(), turnOf({ requestId: 'other', sessionIds: ['s-busy'], admission: 'running' }));
    act(() => void enqueuePrompt('s1', 'and then this'));
    await cancelOpen();

    expect(transcript()).not.toContain('first words');
    expect(input().value).toBe('first words');
    expect(screen.getByText('and then this')).toBeTruthy();

    // Another chat turns up, to go to and come back from.
    threads = [{ id: 't-old', title: 'Older plan', agentSlug: 'assistant', kind: 'hermes' }];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await bridge.emit('hermes-chat:sessions-changed', undefined);
      // The refresh is debounced (SESSIONS_CHANGED_DEBOUNCE_MS, 400 ms).
      await act(() => vi.advanceTimersByTimeAsync(400));
    } finally {
      vi.useRealTimers();
    }
    await ipcCalls.settle();
    await click(/Older plan/);
    expect(input().value).toBe('');
    await command('new-chat');
    expect(input().value).toBe('first words');
    expect(screen.getByText('and then this')).toBeTruthy();
    expect(chat.startChat).toHaveBeenCalledTimes(1);
  });

  it('carries the text into a ⌘N chat made straight from the empty composer', async () => {
    await open();
    await sendHeld('first words');
    await cancelOpen();
    await command('new-chat');
    expect(input().value).toBe('first words');
  });

  it('keeps a draft typed while it waited above the cancelled text', async () => {
    await open();
    await sendHeld('first words');
    await act(async () => setValue(input(), 'half typed'));
    await cancelOpen();
    expect(input().value).toBe('half typed\n\nfirst words');
  });

  it('does not leave another open chat, and says where the text went', async () => {
    threads = [{ id: 't-old', title: 'Older plan', agentSlug: 'assistant', kind: 'hermes' }];
    await open();
    await act(async () => setValue(input(), 'typing here'));
    await act(() => cancelHeldTurn('r-other', ['s-elsewhere']));
    await ipcCalls.settle();
    expect(input().value).toBe('typing here');
    expect(screen.getByText('Message cancelled. Its text is in your next new chat.')).toBeTruthy();

    await command('new-chat');
    expect(input().value).toBe('first words');
  });
});
