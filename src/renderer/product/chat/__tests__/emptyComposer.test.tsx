import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';
import { useChatIds } from '../useChatIds';
import { setValue } from '../../../__tests__/formInput';

let bridge: FakeBridge;
let chat: FakeHermesChat;
let ids: ReturnType<typeof useChatIds>;
const noRename = (): void => undefined;

/**
 * The open chat as WorkbenchChatScreen keeps it. Switching to a scope with no last chat, creating
 * a project and deleting a failed first chat all reach the provider as the open id going to null.
 */
const Chat: React.FC = () => {
  ids = useChatIds(null);
  const { adoptResolvedId, activeThreadId: id, sameChat } = ids;
  const resolved = React.useCallback<
    NonNullable<React.ComponentProps<typeof HostedChatRuntime>['onSessionResolved']>
  >((next, storedId, elsewhere) => adoptResolvedId(next, noRename, storedId, elsewhere), [adoptResolvedId]);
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

async function send(text: string) {
  await act(async () => setValue(input(), text));
  await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
  await ipcCalls.settle();
}

describe('a new empty composer after a chat started from the last one', () => {
  beforeEach(async () => {
    ({ bridge, chat } = installChatBridge('first-rt'));
    render(<Chat />);
    await ipcCalls.settle();
    await send('the first chat');
    expect(ids.activeThreadId).toBe('first-rt');
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    expect(bridge.unfaked).toEqual([]);
  });

  it('keeps the message and the streaming reply when the first chat gets its id', async () => {
    await chat.stream('Here is the reply.');
    expect(screen.getByText('the first chat')).toBeTruthy();
    expect(screen.getByText('Here is the reply.')).toBeTruthy();
  });

  it('shows none of the first chat’s messages', async () => {
    await chat.stream('Here is the reply.');
    await chat.finish();
    await open(null);

    expect(input()).toBeTruthy();
    expect(screen.queryByText('the first chat')).toBeNull();
    expect(screen.queryByText('Here is the reply.')).toBeNull();
  });

  it('is empty while the first chat’s reply is still streaming', async () => {
    await chat.stream('Here is');
    await open(null);
    await chat.stream(' the reply.');

    expect(screen.queryByText('the first chat')).toBeNull();
    expect(screen.queryByText(/Here is/)).toBeNull();
  });

  it('sends only its own message', async () => {
    await chat.stream('Here is the reply.');
    await chat.finish();
    await open(null);
    await send('the second chat');

    expect(chat.startChat).toHaveBeenCalledTimes(2);
    const payload = chat.startChat.mock.calls[1][0];
    expect(payload.sessionId).toBeFalsy();
    expect(payload.messages).toEqual([{ role: 'user', content: 'the second chat' }]);
  });
});
