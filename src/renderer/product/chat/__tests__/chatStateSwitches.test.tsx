import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ElectronAPI } from '../../../../preload';
import type { FakeBridge } from '../../../__tests__/fakeBridge';
import type { HermesChatMessage, HermesRunningTurn } from '../../../../shared/types/hermesChat';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';
import { setRunningTurnsForTests } from '../runningTurns';

/**
 * How the provider moves between chats (nextChatState), mounted: the loading screen on a
 * switch, an in-place reload when a turn this screen did not stream ends, and a new chat
 * that starts empty.
 */

type HermesChatAPI = ElectronAPI['hermesChat'];
type HistoryResult = Awaited<ReturnType<HermesChatAPI['getHistory']>>;

let bridge: FakeBridge;
let getHistory: Mock<HermesChatAPI['getHistory']>;
/** What Hermes holds per chat. */
let histories: Record<string, HermesChatMessage[]>;
/** Chats whose next history load the test answers by hand. */
let heldLoads: Record<string, (result: HistoryResult) => void>;

const exchange = (prompt: string, reply: string): HermesChatMessage[] => [
  { role: 'user', content: prompt, rowId: 1 },
  { role: 'assistant', content: reply, rowId: 2 },
];

function holdNextLoad(chatId: string): (messages: HermesChatMessage[]) => void {
  let answer: ((result: HistoryResult) => void) | undefined;
  heldLoads[chatId] = (result) => answer?.(result);
  const pending = new Promise<HistoryResult>((resolve) => {
    answer = resolve;
  });
  getHistory.mockImplementationOnce(() => ipcCalls.hold(pending));
  return (messages) => heldLoads[chatId]({ success: true, sessionId: chatId, messages });
}

const Chat: React.FC<{ id: string | null }> = ({ id }) => (
  <HostedChatRuntime sessionId={id}>
    <WorkbenchThread {...threadProps({ sessionId: id })} />
  </HostedChatRuntime>
);

let rerender: (ui: React.ReactElement) => void;

async function open(id: string | null) {
  if (rerender) rerender(<Chat id={id} />);
  else ({ rerender } = render(<Chat id={id} />));
  await ipcCalls.settle();
}

const loading = () => screen.queryByText('Loading chat…');

beforeEach(() => {
  histories = {
    'chat-a': exchange('a question', 'the answer in A'),
    'chat-b': exchange('b question', 'the answer in B'),
  };
  heldLoads = {};
  getHistory = vi.fn<HermesChatAPI['getHistory']>(async ({ sessionId }) => ({
    success: true,
    sessionId,
    messages: histories[sessionId] ?? [],
  }));
  ({ bridge } = installChatBridge('chat-a', { hermesChat: { getHistory } }));
});

afterEach(async () => {
  await ipcCalls.settle();
  cleanup();
  rerender = undefined as unknown as typeof rerender;
  setRunningTurnsForTests([]);
  expect(bridge.unfaked).toEqual([]);
});

describe('switching chats', () => {
  it('loads A again when you go back to it before B has loaded, and ignores B’s late answer', async () => {
    await open('chat-a');
    expect(screen.getByText('the answer in A')).toBeTruthy();

    const answerB = holdNextLoad('chat-b');
    await open('chat-b');
    expect(loading()).toBeTruthy();
    expect(screen.queryByText('the answer in A')).toBeNull();

    await open('chat-a');
    expect(loading()).toBeNull();
    expect(screen.getByText('the answer in A')).toBeTruthy();
    expect(getHistory.mock.calls.map(([p]) => p.sessionId)).toEqual(['chat-a', 'chat-b', 'chat-a']);

    await act(async () => answerB(histories['chat-b']));
    await ipcCalls.settle();
    expect(screen.queryByText('the answer in B')).toBeNull();
    expect(screen.getByText('the answer in A')).toBeTruthy();
  });
});

describe('a turn this screen did not stream', () => {
  const away: HermesRunningTurn = {
    requestId: 'req-away',
    sessionIds: ['chat-a'],
    agentSlug: null,
    startedAt: '2026-11-22T09:00:00.000Z',
  };

  it('shows its reply in place, then a new chat opens empty', async () => {
    setRunningTurnsForTests([away]);
    await open('chat-a');
    expect(screen.getByText('the answer in A')).toBeTruthy();

    // The turn ends: its reply is in Hermes, and the open chat reloads without the
    // loading screen.
    histories['chat-a'] = [
      ...histories['chat-a'],
      ...exchange('a follow-up', 'the late reply').map((m, i) => ({ ...m, rowId: 3 + i })),
    ];
    const answerReload = holdNextLoad('chat-a');
    await act(async () => setRunningTurnsForTests([]));
    expect(loading()).toBeNull();
    expect(screen.getByText('the answer in A')).toBeTruthy();

    await act(async () => answerReload(histories['chat-a']));
    await ipcCalls.settle();
    expect(loading()).toBeNull();
    expect(screen.getByText('the late reply')).toBeTruthy();

    // A new chat must not pick up the reloaded messages.
    await open(null);
    expect(loading()).toBeNull();
    expect(screen.queryByText('the answer in A')).toBeNull();
    expect(screen.queryByText('the late reply')).toBeNull();
  });
});
