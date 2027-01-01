import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type {
  HermesCancelledSend,
  HermesChatMessage,
  HermesChatPhaseEvent,
  HermesHeldTurn,
  HermesRunningTurn,
} from '../../../../shared/types/hermesChat';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

// A send to a local model that is already answering in another chat waits in Boundary
// (workload plan Phase 1a). Main is faked: it answers startChat, then reports the hold.

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { STOP_GUARD_MS, WorkbenchThread } from '../WorkbenchThread';
import { useInferenceSendHandlers } from '../HermesChatRuntimeProvider';
import { RunningTurnDot } from '../WorkingDot';
import { setRunningTurnsForTests } from '../runningTurns';
import { setValue } from '../../../__tests__/formInput';
import { clearRunQueuesForTests, enqueuePrompt, getRunQueue } from '../runQueue';
import { resetChatDraftsForTests } from '../chatDrafts';
import { resetRunInterruptsForTests } from '../runInterrupts';
import { resetHeldActionsForTests } from '../heldActions';
import { RailChatList } from '../RailChatList';
import type { WritingVoiceView } from '../../../../shared/types/writingVoices';

let bridge: FakeBridge;
let chat: FakeHermesChat;
let onListen: (() => void) | null = null;
let historyDown = false;
const runHeldTurnNow = vi.fn(async () => ({ success: true }));
const openTrip = vi.fn();
const cancelHeldSend = vi.fn(async (_payload: { requestId: string }): Promise<HermesCancelledSend | null> => null);

const NEWS: WritingVoiceView = {
  id: 'voice-news',
  name: 'Newsletter',
  status: 'ready' as const,
  createdAt: '',
  calibratedAt: null,
  sampleHash: '',
  style: null,
  samplesChanged: false,
  step: null,
  pieces: 0,
  words: 0,
};

const resolveChat = (id: string) => (id === 'chat-a' ? { label: 'Trip research', open: openTrip } : null);

const Chat: React.FC = () => (
  <HostedChatRuntime sessionId="chat-b">
    <WorkbenchThread {...threadProps({ sessionId: 'chat-b' })} resolveChat={resolveChat} />
  </HostedChatRuntime>
);

const input = () => screen.getByRole('textbox') as HTMLTextAreaElement;

async function sendPrompt(text: string) {
  await act(async () => setValue(input(), text));
  const listening = new Promise<void>((resolve) => {
    onListen = resolve;
  });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send message' })));
  await act(() => listening);
}

const held = (over: Partial<HermesHeldTurn> = {}): HermesHeldTurn => ({
  waitingFor: 'server',
  position: 1,
  ahead: 1,
  limit: 1,
  runningSessionIds: ['chat-a'],
  ...over,
});

const phase = (event: Omit<HermesChatPhaseEvent, 'requestId' | 'sessionId'>) =>
  bridge.emit('hermes-chat:phase', { requestId: chat.requestId(), sessionId: 'chat-b', ...event });

let now = 1_000_000;

describe('a turn held for the local model', () => {
  beforeEach(() => {
    ({ bridge, chat } = installChatBridge('chat-b', (fakeChat, fake) => ({
      writingVoices: { list: async () => ({ success: true, voices: [NEWS] }) },
      hermesChat: {
        runHeldTurnNow,
        cancelHeldSend,
        getHistory: async () => {
          if (historyDown) throw new Error('down');
          return { success: true, sessionId: 'chat-b', messages: fakeChat.history };
        },
        onChatChunk: (cb) => {
          const off = fake.listen('hermes-chat:chunk')(cb);
          onListen?.();
          return off;
        },
      },
    })));
    onListen = null;
    historyDown = false;
    runHeldTurnNow.mockClear();
    openTrip.mockClear();
    cancelHeldSend.mockReset();
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    setRunningTurnsForTests([]);
    clearRunQueuesForTests();
    resetRunInterruptsForTests();
    resetHeldActionsForTests();
    resetChatDraftsForTests();
    vi.restoreAllMocks();
    expect(bridge.unfaked).toEqual([]);
  });

  it('shows Stop and the waiting line naming the answering chat, then goes live when it ends', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('plan the trip');

    await phase({ phase: 'held', held: held() });
    expect(screen.getByRole('button', { name: 'Stop response' })).toBeTruthy();
    const line = document.querySelector('.wb-held-line') as HTMLElement;
    expect(line.textContent).toContain('Waiting for the local model · answering in Trip research');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Trip research' })));
    expect(openTrip).toHaveBeenCalled();

    // Chat A ends: main admits B, which runs as any turn does.
    await phase({ phase: 'preparing', elapsedSec: 0 });
    expect(screen.queryByText(/Waiting for the local model/)).toBeNull();
    await chat.stream('Here is a plan.');
    await chat.finish();
    await ipcCalls.settle();
    expect(screen.getByText('Here is a plan.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop response' })).toBeNull();
  });

  it('counts the turns ahead when more than one is', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('third in line');
    await phase({ phase: 'held', held: held({ position: 2, ahead: 2 }) });
    expect(screen.getByText(/Waiting for the local model · 2 ahead · answering in/)).toBeTruthy();
  });

  it('Run now asks main to start the held turn', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('now please');
    await phase({ phase: 'held', held: held() });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Run now' })));
    expect(runHeldTurnNow).toHaveBeenCalledWith({ requestId: chat.requestId() });
  });

  it('Stop on the held turn cancels only its own request', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('never mind');
    await phase({ phase: 'held', held: held() });
    now += STOP_GUARD_MS + 50;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop response' })));
    await ipcCalls.settle();
    expect(chat.cancelChat).toHaveBeenCalledWith(expect.objectContaining({ requestId: chat.requestId() }));
    expect(chat.cancelChat).toHaveBeenCalledTimes(1);
  });

  it('keeps the withdrawn message, with Retry on the stopped reply', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('never mind');
    await phase({ phase: 'held', held: held() });
    now += STOP_GUARD_MS + 50;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop response' })));
    // Main keeps the send as an unsent message (keepFailedSend), then ends the stream as cancelled.
    await phase({ phase: 'done' });
    await chat.finish({ finishReason: 'cancel' });
    await ipcCalls.settle();
    expect(screen.getByText('never mind')).toBeTruthy();
    const note = screen.getByText('Stopped before Hermes replied').closest('.wb-turn-note') as HTMLElement;
    expect(note.getAttribute('data-reason')).toBe('stopped');
    const reply = note.closest('.wb-msg') as HTMLElement;
    expect(reply.querySelector('button[aria-label="Retry"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop response' })).toBeNull();
  });

const turnOf = (over: Partial<HermesRunningTurn> = {}): HermesRunningTurn => ({
  requestId: 'stored-1',
  sessionIds: ['chat-b'],
  agentSlug: null,
  startedAt: '2026-12-30T10:00:00Z',
  ...over,
});
const running = (...turns: HermesRunningTurn[]) => bridge.emit('hermes-chat:running', turns);
const transcript = () => [...document.querySelectorAll('.wb-msg')].map((el) => el.textContent).join('|');
const click = (name: string) => act(async () => fireEvent.click(screen.getByRole('button', { name })));

  describe('Cancel', () => {
    /** Main ends a cancelled turn the way it ends a stopped one, then unlists it. */
    const mainEnds = async () => {
      await phase({ phase: 'done' });
      await chat.finish({ finishReason: 'cancel' });
      await running();
      await ipcCalls.settle();
    };

    it('puts the text and voice chip back below the draft, and leaves no message', async () => {
      cancelHeldSend.mockResolvedValue({ text: 'plan the trip', writingVoiceId: 'voice-news' });
      render(<Chat />);
      await ipcCalls.settle();
      await sendPrompt('plan the trip');
      await running(turnOf({ requestId: chat.requestId(), admission: 'held', held: held() }));
      await phase({ phase: 'held', held: held() });
      await act(async () => setValue(input(), 'half typed'));
      act(() => void enqueuePrompt('chat-b', 'and then this'));

      await click('Cancel');
      expect(cancelHeldSend).toHaveBeenCalledWith({ requestId: chat.requestId() });
      await mainEnds();
      // A follow-up queued behind the cancelled message isn't sent without it.
      expect(chat.startChat).toHaveBeenCalledTimes(1);
      expect(getRunQueue('chat-b').paused).toBe(true);

      expect(input().value).toBe('half typed\n\nplan the trip');
      expect(screen.getByText('✎ Newsletter')).toBeTruthy();
      expect(transcript()).not.toContain('plan the trip');
      expect(screen.queryByText(/No reply|Waiting for/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Stop response' })).toBeNull();
    });

    it('says when it is too late, and changes nothing', async () => {
      render(<Chat />);
      await ipcCalls.settle();
      await sendPrompt('gone already');
      await running(turnOf({ requestId: chat.requestId(), admission: 'held', held: held() }));
      await act(async () => setValue(input(), 'half typed'));
      act(() => void enqueuePrompt('chat-b', 'and then this'));
      await click('Cancel');
      await ipcCalls.settle();
      expect(getRunQueue('chat-b').paused).toBe(false);
      expect(screen.getByText('Too late to cancel. Your message is already on its way.')).toBeTruthy();
      expect(input().value).toBe('half typed');
      expect(transcript()).toContain('gone already');
    });

    it('from the rail keeps the text for a chat that isn’t open', async () => {
      cancelHeldSend.mockResolvedValue({ text: 'from the rail', writingVoiceId: 'voice-news' });
      const rail = render(
        <RailChatList
          chats={[{ id: 'chat-b', title: 'Trip budget', kind: 'hermes', source: 'boundary' }]}
          agents={[]}
          openChatId={null}
          sameChat={(x, y) => x === y}
          scopeName={null}
          onOpenThread={vi.fn()}
          onOpenAllChats={vi.fn()}
        />
      );
      await ipcCalls.settle();
      await running(turnOf({ admission: 'held', held: held() }));
      await act(async () => fireEvent.contextMenu(screen.getByRole('button', { name: /Trip budget/ })));
      await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Cancel' })));
      await running();
      await ipcCalls.settle();
      expect(cancelHeldSend).toHaveBeenCalledWith({ requestId: 'stored-1' });
      rail.unmount();

      render(<Chat />);
      await ipcCalls.settle();
      expect(input().value).toBe('from the rail');
      expect(screen.getByText('✎ Newsletter')).toBeTruthy();
    });
  });

  describe('Cancel on a message sent again', () => {
    beforeEach(() => {
      chat.history = [
        { role: 'user', content: 'first', rowId: 10, timestamp: 1767225600 },
        { role: 'assistant', content: 'reply one', rowId: 11, timestamp: 1767225610 },
      ];
    });

    const messages = () => [...document.querySelectorAll('.wb-msg')].map((el) => el.textContent ?? '');
    const count = (text: string) => messages().filter((m) => m.includes(text)).length;
    const holdAndCancel = async () => {
      await running(turnOf({ requestId: chat.requestId(), admission: 'held', held: held() }));
      await phase({ phase: 'held', held: held() });
      await click('Cancel');
      await phase({ phase: 'done' });
      await chat.finish({ finishReason: 'cancel' });
      await running();
      await ipcCalls.settle();
    };
    const edit = async (text: string) => {
      await click('Edit');
      const editor = screen.getByLabelText('Edit message') as HTMLTextAreaElement;
      await act(async () => setValue(editor, text));
      const listening = new Promise<void>((resolve) => {
        onListen = resolve;
      });
      const form = editor.closest('.wb-editor') as HTMLElement;
      await act(async () => fireEvent.click(within(form).getByRole('button', { name: /Send/ })));
      await act(() => listening);
    };

    it('leaves the old message as it was on Retry, and returns the text once', async () => {
      cancelHeldSend.mockResolvedValue({ text: 'first', resent: true });
      render(<Chat />);
      await ipcCalls.settle();
      const listening = new Promise<void>((resolve) => {
        onListen = resolve;
      });
      await click('Retry');
      await act(() => listening);
      await holdAndCancel();
      expect(count('first')).toBe(1);
      expect(screen.getByText('reply one')).toBeTruthy();
      expect(input().value).toBe('first');
    });

    it('goes back to the old message on Edit, and returns the new text once', async () => {
      cancelHeldSend.mockResolvedValue({ text: 'first, sharper' });
      render(<Chat />);
      await ipcCalls.settle();
      await edit('first, sharper');
      await holdAndCancel();
      expect(count('first, sharper')).toBe(0);
      expect(count('first')).toBe(1);
      expect(screen.getByText('reply one')).toBeTruthy();
      expect(input().value).toBe('first, sharper');
    });
  });

  it('leaves the last exchange on screen when a Continue is cancelled and history can’t be read', async () => {
    cancelHeldSend.mockResolvedValue({ text: '', resent: true });
    chat.history = [
      { role: 'user', content: 'from yesterday', rowId: 8 },
      { role: 'assistant', content: 'Half a rep', rowId: 9 },
    ];
    render(<Chat />);
    await ipcCalls.settle();
    await running(turnOf({ admission: 'held' }));
    historyDown = true;
    await click('Cancel');
    await running();
    await ipcCalls.settle();
    expect(screen.getByText('from yesterday')).toBeTruthy();
    expect(screen.getByText('Half a rep')).toBeTruthy();
    expect(input().value).toBe('');
  });

  it('takes the cancelled message off the screen when history can’t be read', async () => {
    cancelHeldSend.mockResolvedValue({ text: 'from yesterday' });
    chat.history = [
      { role: 'assistant', content: 'Morning.', rowId: 9 },
      { role: 'user', content: 'from yesterday', localOnly: true },
    ];
    render(<Chat />);
    await ipcCalls.settle();
    await running(turnOf({ admission: 'held' }));
    historyDown = true;
    await click('Cancel');
    await running();
    await ipcCalls.settle();
    expect(transcript()).not.toContain('from yesterday');
    expect(screen.getByText('Morning.')).toBeTruthy();
    expect(input().value).toBe('from yesterday');
  });

  describe('a message held before a restart', () => {
    const stored: HermesChatMessage = { role: 'user', content: 'from yesterday', localOnly: true };

    it('reads as held before it resumes, and Cancel removes it', async () => {
      cancelHeldSend.mockResolvedValue({ text: 'from yesterday' });
      chat.history = [stored];
      render(<Chat />);
      await ipcCalls.settle();
      await running(turnOf({ admission: 'held' }));
      expect(screen.getByText('from yesterday')).toBeTruthy();
      expect(screen.getByText('Waiting for the model')).toBeTruthy();
      expect(screen.queryByText(/No reply|still working/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();

      chat.history = [];
      await click('Cancel');
      await running();
      await ipcCalls.settle();
      expect(transcript()).not.toContain('from yesterday');
      expect(input().value).toBe('from yesterday');
    });

    it('shows its place, then as working, then its reply, under an id this screen never made', async () => {
      chat.history = [stored];
      render(<Chat />);
      await ipcCalls.settle();
      await running(turnOf({ admission: 'held', held: held() }));
      expect(screen.getByText(/Waiting for the local model · answering in/)).toBeTruthy();
      await click('Run now');
      expect(runHeldTurnNow).toHaveBeenCalledWith({ requestId: 'stored-1' });

      await running(turnOf({ admission: 'running' }));
      expect(screen.queryByText(/Waiting for/)).toBeNull();
      expect(screen.getByText(/still working/)).toBeTruthy();

      chat.history = [{ role: 'user', content: 'from yesterday' }, { role: 'assistant', content: 'Done now.' }];
      await running();
      await ipcCalls.settle();
      expect(screen.getByText('Done now.')).toBeTruthy();
    });
  });

  it('counts the replies a model switch waits for, with no Run now', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('use the big one');
    await phase({ phase: 'held', held: held({ waitingFor: 'switch', model: 'big-model', ahead: 2 }) });
    expect(screen.getByText('Waiting to switch to big-model · 2 replies to finish')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    await phase({ phase: 'held', held: held({ waitingFor: 'switch', model: 'big-model', ahead: 1 }) });
    expect(screen.getByText('Waiting to switch to big-model · 1 reply to finish')).toBeTruthy();
  });

  it('says a message waits for the plan’s step, with no Run now', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('and another thing');
    await phase({ phase: 'held', held: held({ waitingFor: 'step', runningSessionIds: ['chat-b'] }) });
    expect(screen.getByText('Waiting for the plan’s step to finish')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('adopts the session a held turn restarts in', async () => {
    const resolved = vi.fn();
    render(
      <HostedChatRuntime sessionId="chat-b" onSessionResolved={resolved}>
        <WorkbenchThread {...threadProps({ sessionId: 'chat-b' })} />
      </HostedChatRuntime>
    );
    await ipcCalls.settle();
    await sendPrompt('restart under a new id');
    resolved.mockClear();
    await bridge.emit('hermes-chat:phase', { requestId: chat.requestId(), sessionId: 'chat-b2', phase: 'preparing' });
    expect(resolved).toHaveBeenCalledWith('chat-b2', undefined);
  });

  it('offers no Cancel for a held post its channel already shows', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await running(turnOf({ admission: 'held', held: held(), posted: true }));
    expect(screen.getByRole('button', { name: 'Run now' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  // A send that waited in line is refused after the chat was told it started.
  it('raises the shared-model offline card for a late refusal, as for an immediate one', async () => {
    const onLocalUnreachable = vi.fn();
    const Handlers: React.FC = () => {
      useInferenceSendHandlers({
        onLocalUnreachable,
        onPrivateRefused: vi.fn(),
        takeNewChatInference: () => null,
        takeNewChatWritingVoice: () => null,
      });
      return null;
    };
    render(
      <HostedChatRuntime sessionId="chat-b">
        <WorkbenchThread {...threadProps({ sessionId: 'chat-b' })} />
        <Handlers />
      </HostedChatRuntime>
    );
    await ipcCalls.settle();
    await sendPrompt('on the shared one');
    await phase({ phase: 'held', held: held() });
    await bridge.emit('hermes-chat:error', {
      requestId: chat.requestId(),
      error: 'Ana’s model is offline.',
      errorCode: 'local-unreachable',
      sharedUnavailable: true,
      provider: 'ana-identity',
    });
    await ipcCalls.settle();
    expect(onLocalUnreachable).toHaveBeenCalled();
    expect(screen.getByText(/Ana’s model is offline/)).toBeTruthy();
  });

  it('says a running turn waits at the gate, and goes back when granted, keeping its tool cards', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await sendPrompt('look it up');
    const mine = () => turnOf({ requestId: chat.requestId() });
    await running(mine());
    await chat.tool({ toolId: 't1', name: 'web_search', status: 'running' });
    await phase({ phase: 'tool', toolName: 'web_search' });
    const cards = () => document.querySelectorAll('.wb-tool').length;
    expect(cards()).toBe(1);

    await running({ ...mine(), atGate: true });
    // In the transcript, and in the composer's phase slot with it.
    expect(screen.getAllByText('Waiting for the model')).toHaveLength(2);
    expect(document.querySelector('.wb-phase-slot')?.textContent).toBe('Waiting for the model');
    expect(cards()).toBe(1);

    await running(mine());
    expect(screen.queryByText('Waiting for the model')).toBeNull();
    expect(cards()).toBe(1);

    await running(mine(), turnOf({ requestId: 'other', sessionIds: ['chat-z'], atGate: true }));
    expect(screen.queryByText('Waiting for the model')).toBeNull();
    await chat.finish();
    await running();
  });
});

describe('RunningTurnDot', () => {
  afterEach(cleanup);
  const turn: HermesRunningTurn = { requestId: 'r', sessionIds: ['s'], agentSlug: null, startedAt: '2026-11-12T10:00:00Z' };

  it('is hollow while the turn waits for the local model', () => {
    render(<RunningTurnDot turn={{ ...turn, admission: 'held' }} label="Marlow is working" />);
    const dot = screen.getByRole('img', { name: 'Waiting for the local model' });
    expect(dot.className).toContain('is-held');
  });

  it('is the working dot once the turn runs', () => {
    render(<RunningTurnDot turn={{ ...turn, admission: 'running' }} label="Marlow is working" />);
    expect(screen.getByRole('img', { name: 'Marlow is working' }).className).not.toContain('is-held');
  });
});
