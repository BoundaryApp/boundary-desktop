import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type { HermesChatRespondResult } from '../../../../shared/types/hermesChat';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';
import { useChatIds } from '../useChatIds';
import { clearRunQueuesForTests } from '../runQueue';
import { setValue } from '../../../__tests__/formInput';

let bridge: FakeBridge;
let chat: FakeHermesChat;
/** Lets main answer the send that is waiting. */
let answerSend: () => void;
let ids: ReturnType<typeof useChatIds>;
const rename = vi.fn<(from: string, to: string) => void>();

/** The open chat as WorkbenchChatScreen keeps it: its ids and the provider's callback. */
const Chat: React.FC = () => {
  ids = useChatIds(null);
  const { adoptResolvedId, activeThreadId: id, sameChat } = ids;
  const resolved = React.useCallback<
    NonNullable<React.ComponentProps<typeof HostedChatRuntime>['onSessionResolved']>
  >((next, storedId, elsewhere) => adoptResolvedId(next, rename, storedId, elsewhere), [adoptResolvedId]);
  return (
    <HostedChatRuntime sessionId={id} onSessionResolved={resolved} sameChat={sameChat}>
      <WorkbenchThread {...threadProps({ sessionId: id, sameChat })} />
    </HostedChatRuntime>
  );
};

const input = () => screen.getByRole('textbox') as HTMLTextAreaElement;

async function open(id: string | null) {
  await act(async () => ids.setActiveThreadId(id));
  await ipcCalls.settle();
}

async function enter(text: string) {
  await act(async () => setValue(input(), text));
  await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
}

async function answer() {
  await act(async () => answerSend());
  await ipcCalls.settle();
}

describe('leaving a chat before its send is answered', () => {
  beforeEach(() => {
    rename.mockReset();
    ({ bridge, chat } = installChatBridge('sent-rt', {
      hermesChat: {
        getHistory: async ({ sessionId }) => ({
          success: true,
          sessionId,
          messages: [{ role: 'user', content: `history of ${sessionId}` }],
        }),
      },
    }));
    const start = chat.startChat.getMockImplementation()!;
    chat.startChat.mockImplementationOnce((payload) => {
      const waiting = new Promise<void>((resolve) => (answerSend = resolve));
      return ipcCalls.hold(Promise.all([start(payload), waiting]).then(([result]) => result));
    });
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    clearRunQueuesForTests();
    expect(bridge.unfaked).toEqual([]);
  });

  it('keeps the other chat open and gives the new id to the chat that sent', async () => {
    render(<Chat />);
    await open('chat-a');
    await enter('hello from A');
    await open('chat-b');
    await answer();

    expect(ids.activeThreadId).toBe('chat-b');
    expect(screen.getByText('history of chat-b')).toBeTruthy();
    expect(rename.mock.calls).toEqual([['chat-a', 'sent-rt']]);
    expect(ids.sameChat('chat-a', 'sent-rt')).toBe(true);
    expect(ids.sameChat('chat-b', 'sent-rt')).toBe(false);
  });

  it('adopts the id when the chat that sent is open again', async () => {
    render(<Chat />);
    await open('chat-a');
    await enter('hello from A');
    await open('chat-b');
    await open('chat-a');
    await answer();

    expect(ids.activeThreadId).toBe('sent-rt');
    expect(screen.getByText('hello from A')).toBeTruthy();
  });

  it('does not open a new chat over another empty composer', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await enter('a new chat');
    await open('chat-b');
    await open(null);
    await answer();

    expect(ids.activeThreadId).toBeNull();
    expect(rename).not.toHaveBeenCalled();
    expect(screen.queryByText('a new chat')).toBeNull();
  });

  it('shows the live reply when the new chat is opened from the list', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await enter('a new chat');
    await open('chat-b');
    await answer();
    await open('sent-rt');
    await chat.stream('Here is the reply.');

    expect(screen.getByText('Here is the reply.')).toBeTruthy();
  });

  it('sends a message queued behind a new chat’s first send in that chat only', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await enter('first');
    await enter('second');
    await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
    expect(screen.getByText('second')).toBeTruthy();

    await open('chat-b');
    await open(null);
    expect(screen.queryByText('second')).toBeNull();
    await answer();
    await chat.finish();
    await ipcCalls.settle();
    expect(chat.startChat).toHaveBeenCalledTimes(1);

    await open('sent-rt');
    expect(chat.startChat).toHaveBeenCalledTimes(2);
    expect(chat.startChat.mock.calls[1][0]).toMatchObject({ sessionId: 'sent-rt', via: 'queue-drain' });
    expect(chat.startChat.mock.calls[1][0].messages.at(-1)).toEqual({ role: 'user', content: 'second' });
  });
});

describe('leaving a chat while Connect runs on its sign-up card (BD-1047)', () => {
  const capture = {
    rpcRequestId: 'rpc-1',
    kind: 'vault.capture_secret' as const,
    origin: 'https://huggingface.co',
    site: 'huggingface.co',
    name: 'HF_TOKEN',
    destination: 'viewer' as const,
    last4: 'a1b2',
    replaces: false,
    signup: { catalogId: 'huggingface' as const, displayName: 'Hugging Face', replaces: false },
  };
  const FAILURE = 'Hermes no longer has the key.';
  const failed: HermesChatRespondResult = {
    success: true,
    signupConnect: { ok: false, catalogId: 'huggingface', displayName: 'Hugging Face', error: FAILURE },
  };
  let finishConnect: (result: HermesChatRespondResult) => void;

  beforeEach(() => {
    rename.mockReset();
    ({ bridge, chat } = installChatBridge('sent-rt', {
      hermesChat: {
        getHistory: async ({ sessionId }) => ({ success: true, sessionId, messages: [] }),
        respondCredentialRequest: () =>
          ipcCalls.hold(new Promise<HermesChatRespondResult>((resolve) => (finishConnect = resolve))),
      },
    }));
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    clearRunQueuesForTests();
    expect(bridge.unfaked).toEqual([]);
  });

  async function connect(sessionId: string) {
    await bridge.emit('hermes-chat:credential-request', { ...capture, sessionId });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Connect/ })));
  }
  async function connectFails() {
    await act(async () => finishConnect(failed));
    await ipcCalls.settle();
  }

  it('reports the failure in the chat it was pressed in, and only there, until dismissed', async () => {
    render(<Chat />);
    await open('chat-a');
    await connect('chat-a');
    await open('chat-b');
    await connectFails();
    expect(screen.queryByText(FAILURE)).toBeNull();

    await open('chat-a');
    expect(screen.getByText(FAILURE)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })));
    await open('chat-b');
    await open('chat-a');
    expect(screen.queryByText(FAILURE)).toBeNull();
  });

  it('follows the chat to the id its send gave it', async () => {
    render(<Chat />);
    await open('chat-a');
    await connect('chat-a');
    await connectFails();
    expect(screen.getByText(FAILURE)).toBeTruthy();
    await enter('hello from A');
    await ipcCalls.settle();
    expect(ids.activeThreadId).toBe('sent-rt');
    await open('chat-b');
    await open('sent-rt');
    expect(screen.getByText(FAILURE)).toBeTruthy();
  });

  it('follows a new chat, which had no id when Connect was pressed', async () => {
    render(<Chat />);
    await ipcCalls.settle();
    await connect('sent-rt');
    await open('chat-b');
    await connectFails();
    expect(screen.queryByText(FAILURE)).toBeNull();
    await open('sent-rt');
    expect(screen.getByText(FAILURE)).toBeTruthy();
  });
});
