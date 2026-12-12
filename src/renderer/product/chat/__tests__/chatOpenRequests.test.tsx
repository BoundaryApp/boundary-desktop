import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  requestChatOpen,
  requestChatSend,
  requestNewChat,
  resetChatOpenRequestsForTests,
  useChatOpenRequests,
  useChatSendRequests,
} from '../chatOpenRequests';

const commands = vi.hoisted(() => ({ dispatchAppCommand: vi.fn() }));
vi.mock('../../useAppShortcuts', () => commands);

afterEach(() => {
  resetChatOpenRequestsForTests();
  commands.dispatchAppCommand.mockReset();
});

describe('chat open requests (ADR 0058 §10)', () => {
  it('goes to Chat and hands the chat to the screen once it is there', () => {
    requestChatOpen('s-1');
    expect(commands.dispatchAppCommand).toHaveBeenCalledWith('go-chat');
    const handler = vi.fn();
    const { rerender } = renderHook(() => useChatOpenRequests(handler));
    expect(handler).toHaveBeenCalledWith('s-1');
    rerender();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('hands over a request made while the screen is open, and the same chat asked twice', () => {
    const handler = vi.fn();
    renderHook(() => useChatOpenRequests(handler));
    act(() => requestChatOpen('s-1'));
    act(() => requestChatOpen('s-1'));
    expect(handler.mock.calls).toEqual([['s-1'], ['s-1']]);
  });

  it('only goes to Chat when no chat is named', () => {
    const handler = vi.fn();
    renderHook(() => useChatOpenRequests(handler));
    act(() => requestChatOpen(null));
    expect(commands.dispatchAppCommand).toHaveBeenCalledWith('go-chat');
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('chat send requests', () => {
  const handlers = () => ({
    newChat: vi.fn(async (_projectId: string | null, _text: string): Promise<string | null> => 'c-1'),
    sendIn: vi.fn(async (_chatId: string, _text: string): Promise<void> => undefined),
  });

  it('starts a new chat in the asked project and resolves with its id', async () => {
    const h = handlers();
    renderHook(() => useChatSendRequests(h));
    let result: unknown;
    await act(async () => {
      result = await requestNewChat({ projectId: 'p-1', text: 'hello' });
    });
    expect(commands.dispatchAppCommand).toHaveBeenCalledWith('go-chat');
    expect(h.newChat).toHaveBeenCalledWith('p-1', 'hello');
    expect(result).toEqual({ chatId: 'c-1' });
  });

  it('takes a request made before the screen mounted', async () => {
    const pending = requestNewChat({ projectId: null, text: 'hi' });
    const h = handlers();
    renderHook(() => useChatSendRequests(h));
    await act(async () => {
      await expect(pending).resolves.toEqual({ chatId: 'c-1' });
    });
    expect(h.newChat).toHaveBeenCalledWith(null, 'hi');
  });

  it('says why when the chat could not be started', async () => {
    const h = handlers();
    h.newChat.mockResolvedValue(null);
    renderHook(() => useChatSendRequests(h));
    await act(async () => {
      await expect(requestNewChat({ projectId: null, text: 'hi' })).resolves.toEqual({ error: 'The chat couldn’t be started.' });
    });
  });

  it('refuses a second request while one is pending', async () => {
    const first = requestNewChat({ projectId: null, text: 'one' });
    await expect(requestChatSend({ chatId: 'c-1', text: 'two' })).resolves.toEqual({ error: 'Chat is still taking an earlier request.' });
    const h = handlers();
    renderHook(() => useChatSendRequests(h));
    await act(async () => {
      await first;
    });
  });

  it('sends in an open chat', async () => {
    const h = handlers();
    renderHook(() => useChatSendRequests(h));
    await act(async () => {
      await expect(requestChatSend({ chatId: 'c-1', text: 'again' })).resolves.toEqual({ ok: true });
    });
    expect(h.sendIn).toHaveBeenCalledWith('c-1', 'again');
  });

  it('drops a request Chat doesn’t take within its deadline, then takes the next one', async () => {
    vi.useFakeTimers();
    try {
      const late = requestNewChat({ projectId: null, text: 'one', withinMs: 1_000 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      await expect(late).resolves.toEqual({ error: 'Chat didn’t take the request in time.' });
      const h = handlers();
      renderHook(() => useChatSendRequests(h));
      expect(h.newChat).not.toHaveBeenCalled();
      await act(async () => {
        await expect(requestChatSend({ chatId: 'c-1', text: 'two', withinMs: 1_000 })).resolves.toEqual({ ok: true });
      });
      expect(h.sendIn).toHaveBeenCalledWith('c-1', 'two');
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a request Chat took in time even when the answer comes after the deadline', async () => {
    vi.useFakeTimers();
    try {
      const h = handlers();
      let finish: (id: string) => void = () => undefined;
      h.newChat.mockImplementation(() => new Promise<string | null>((resolve) => (finish = resolve)));
      renderHook(() => useChatSendRequests(h));
      let result: unknown;
      await act(async () => {
        void requestNewChat({ projectId: null, text: 'one', withinMs: 1_000 }).then((r) => (result = r));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
        finish('c-9');
      });
      expect(result).toEqual({ chatId: 'c-9' });
    } finally {
      vi.useRealTimers();
    }
  });
});
