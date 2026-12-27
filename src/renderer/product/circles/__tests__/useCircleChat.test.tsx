// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CircleChatUpdate, CircleMessage } from '../../../../../packages/circles/src/shared/types';
import { useReadWhileFocused } from '../chat/threadParts';
import { useCircleChat } from '../useCircleChat';

const KEY = 'cc'.repeat(32);
const ME = 'aa'.repeat(32);
const MAYA = 'bb'.repeat(32);

const message = (id: string, extra: Partial<CircleMessage> = {}): CircleMessage => ({
  circleKey: KEY,
  channel: 'general',
  author: ME,
  id,
  name: 'Ada',
  agent: null,
  text: 'hello',
  at: 1_000,
  confirmed: true,
  edited: false,
  deleted: null,
  shared: null,
  call: null,
  mentions: null,
  reply: null,
  reactions: [],
  mine: true,
  ...extra,
});

const reaction = (identity: string, at: number): CircleMessage['reactions'] => [
  { emoji: '👍', count: 1, mine: identity === ME, people: [{ identity, name: 'Maya', left: false, at }] },
];

describe('useCircleChat', () => {
  let emit: (update: CircleChatUpdate) => void = () => undefined;
  const circles = {
    chatMessages: vi.fn(),
    chatPost: vi.fn(async (): Promise<{ success: boolean; id?: string }> => ({ success: true, id: '0009' })),
    chatReact: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
    chatRead: vi.fn(async () => ({ success: true })),
    onChatEvent: vi.fn((listener: (update: CircleChatUpdate) => void): (() => void) => {
      emit = listener;
      return () => undefined;
    }),
    onChatPresence: vi.fn((): (() => void) => () => undefined),
  };
  const update = (changed: CircleMessage[]): CircleChatUpdate => ({ circleKey: KEY, channel: 'general', added: [], changed, gone: [] });

  beforeEach(() => {
    circles.chatMessages.mockResolvedValue({ success: true, messages: [message('0001'), message('0002', { author: MAYA, mine: false })], more: false });
    (window as unknown as { electronAPI: unknown }).electronAPI = { circles };
  });
  afterEach(() => vi.clearAllMocks());

  it('react calls chatReact with the message and emoji', async () => {
    const { result } = renderHook(() => useCircleChat(KEY, 'general'));
    expect(await result.current.react({ author: ME, id: '0001' }, '👍', true)).toBeNull();
    expect(circles.chatReact).toHaveBeenLastCalledWith({ key: KEY, channel: 'general', author: ME, id: '0001', emoji: '👍', on: true });
    circles.chatReact.mockResolvedValueOnce({ success: false, error: 'Not a member' });
    expect(await result.current.react({ author: ME, id: '0001' }, '👍', false)).toBe('Not a member');
  });

  it('send passes a reply to chatPost and leaves it out when absent', async () => {
    const { result } = renderHook(() => useCircleChat(KEY, 'general'));
    const ref = { author: MAYA, id: '0002' };
    expect(await result.current.send('hi', [], false, ref)).toBeNull();
    expect(circles.chatPost).toHaveBeenLastCalledWith({ key: KEY, channel: 'general', text: 'hi', picked: [], mentionChannel: false, reply: ref });
    await result.current.send('again');
    expect(circles.chatPost).toHaveBeenLastCalledWith({ key: KEY, channel: 'general', text: 'again' });
  });

  it('a new reaction on my message re-marks the open channel read, once per change', async () => {
    const { result } = renderHook(() => useCircleChat(KEY, 'general'));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    const newest = () => result.current.messages.at(-1) as CircleMessage;
    act(() => result.current.markRead(newest()));
    act(() => result.current.markRead(newest()));
    expect(circles.chatRead).toHaveBeenCalledTimes(1);

    const reacted = message('0001', { reactions: reaction(MAYA, 5_000) });
    act(() => emit(update([reacted])));
    expect(result.current.seen).toBe(5_000);
    act(() => result.current.markRead(newest()));
    expect(circles.chatRead).toHaveBeenCalledTimes(2);

    act(() => emit(update([reacted])));
    act(() => result.current.markRead(newest()));
    expect(circles.chatRead).toHaveBeenCalledTimes(2);
  });

  it('takes seen from a reacted message a chat event reports, even when it isn’t loaded, until the channel changes', async () => {
    const { result, rerender } = renderHook(({ channel }) => useCircleChat(KEY, channel), { initialProps: { channel: 'general' } });
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    act(() => emit(update([message('00aa', { reactions: reaction(MAYA, 7_000) })])));
    expect(result.current.seen).toBe(7_000);
    expect(result.current.messages.some((m) => m.id === '00aa')).toBe(false);
    rerender({ channel: 'garden' });
    expect(result.current.seen).toBe(0);
  });

  it('my own reaction, or one on someone else’s message, does not change seen', async () => {
    const { result } = renderHook(() => useCircleChat(KEY, 'general'));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    act(() => emit(update([message('0001', { reactions: reaction(ME, 9_000) })])));
    act(() => emit(update([message('0002', { author: MAYA, mine: false, reactions: reaction(MAYA, 9_000) })])));
    expect(result.current.seen).toBe(0);
  });

  const added = (...items: CircleMessage[]): CircleChatUpdate => ({ circleKey: KEY, channel: 'general', added: items, changed: [], gone: [] });
  const ids = (messages: CircleMessage[]) => messages.map((item) => item.id);
  type Page = { success: true; messages: CircleMessage[]; more: boolean } | { success: false; error: string };
  /** Every read waits until the test answers it, in the order they were asked. */
  const holdReads = () => {
    const reads: ((page: Page) => void)[] = [];
    circles.chatMessages.mockImplementation(() => new Promise<Page>((resolve) => reads.push(resolve)));
    return (index: number, page: Page) => act(async () => reads[index](page));
  };

  describe('switching channels', () => {
    const garden = (id: string) => message(id, { channel: 'garden' });

    it('drops an older page that arrives after the switch', async () => {
      const answer = holdReads();
      const { result, rerender } = renderHook(({ channel }) => useCircleChat(KEY, channel), { initialProps: { channel: 'general' } });
      await answer(0, { success: true, messages: [message('0005')], more: true });
      act(() => void result.current.loadOlder());
      rerender({ channel: 'garden' });
      await answer(2, { success: true, messages: [garden('0001')], more: false });
      await answer(1, { success: true, messages: [message('0004')], more: true });
      expect(ids(result.current.messages)).toEqual(['0001']);
      expect(result.current.more).toBe(false);
    });

    it('drops an older page that arrives after leaving the channel and coming back', async () => {
      const answer = holdReads();
      const { result, rerender } = renderHook(({ channel }) => useCircleChat(KEY, channel), { initialProps: { channel: 'general' } });
      await answer(0, { success: true, messages: [message('0005')], more: true });
      act(() => void result.current.loadOlder());
      rerender({ channel: 'garden' });
      rerender({ channel: 'general' });
      // The channel moved on meanwhile, so the old page no longer joins up with the new tail.
      await answer(3, { success: true, messages: [message('0007')], more: true });
      await answer(1, { success: true, messages: [message('0004')], more: false });
      expect(ids(result.current.messages)).toEqual(['0007']);
      expect(result.current.more).toBe(true);
    });

    it('shows nothing of the old channel in the first render, its error included', async () => {
      const answer = holdReads();
      const renders: { channel: string; messages: number; loading: boolean; more: boolean; error: string | null; gone: number }[] = [];
      const { result, rerender } = renderHook(
        ({ channel }) => {
          const chat = useCircleChat(KEY, channel);
          renders.push({ channel, messages: chat.messages.length, loading: chat.loading, more: chat.more, error: chat.error, gone: chat.goneCount });
          return chat;
        },
        { initialProps: { channel: 'general' } }
      );
      await answer(0, { success: true, messages: [message('0005')], more: true });
      act(() => emit({ circleKey: KEY, channel: 'general', added: [], changed: [], gone: [{ author: ME, id: '0004' }] }));
      await answer(1, { success: false, error: 'Offline.' });
      expect(result.current.error).toBe('Offline.');
      rerender({ channel: 'garden' });
      const shown = renders.filter((item) => item.channel === 'garden');
      expect(shown.length).toBeGreaterThan(0);
      for (const item of shown) expect(item).toEqual({ channel: 'garden', messages: 0, loading: true, more: false, error: null, gone: 0 });
    });

    it('never marks the new channel read at the old channel’s newest message', async () => {
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      const answer = holdReads();
      const { rerender } = renderHook(
        ({ channel }) => {
          const chat = useCircleChat(KEY, channel);
          useReadWhileFocused(chat.messages.at(-1), chat.markRead, chat.seen);
        },
        { initialProps: { channel: 'general' } }
      );
      // Loaded but not marked read: the window had no focus.
      await answer(0, { success: true, messages: [message('0005')], more: false });
      expect(circles.chatRead).not.toHaveBeenCalled();
      focus.mockReturnValue(true);
      rerender({ channel: 'garden' });
      expect(circles.chatRead).not.toHaveBeenCalled();
      await answer(1, { success: true, messages: [garden('0001')], more: false });
      expect(circles.chatRead).toHaveBeenCalledExactlyOnceWith({ key: KEY, channel: 'garden', position: { author: ME, id: '0001', at: 1_000 } });
      focus.mockRestore();
    });
  });

  it('applies events that arrive before the next render one after another', async () => {
    const { result } = renderHook(() => useCircleChat(KEY, 'general'));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    act(() => {
      emit(added(message('0003')));
      emit(added(message('0004')));
      emit(update([message('0003', { text: 'edited' })]));
    });
    expect(result.current.messages.map((item) => `${item.id} ${item.text}`)).toEqual(['0001 hello', '0002 hello', '0003 edited', '0004 hello']);
    // Everything was placed, so nothing had to be read again.
    expect(circles.chatMessages).toHaveBeenCalledTimes(1);
  });

  it('keeps what a read brought when an event follows it before the next render', async () => {
    let answer: (page: Page) => void = () => undefined;
    circles.chatMessages.mockImplementation(() => new Promise<Page>((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useCircleChat(KEY, 'general'));
    await act(async () => {
      answer({ success: true, messages: [message('0001')], more: false });
      for (let i = 0; i < 5; i++) await Promise.resolve();
      emit(added(message('0002')));
    });
    expect(ids(result.current.messages)).toEqual(['0001', '0002']);
  });

  describe('events during the first read', () => {
    it('keeps a message the read was too early for, and still offers older ones', async () => {
      const answer = holdReads();
      const { result } = renderHook(() => useCircleChat(KEY, 'general'));
      act(() => emit(added(message('0009'))));
      await answer(0, { success: true, messages: [message('0007'), message('0008')], more: true });
      expect(ids(result.current.messages)).toEqual(['0007', '0008', '0009']);
      expect(result.current.more).toBe(true);
    });

    it('does not repeat a message the read already has', async () => {
      const answer = holdReads();
      const { result } = renderHook(() => useCircleChat(KEY, 'general'));
      act(() => emit(added(message('0009'))));
      await answer(0, { success: true, messages: [message('0008'), message('0009')], more: false });
      expect(ids(result.current.messages)).toEqual(['0008', '0009']);
    });

    it('takes more from the read that succeeds when the first one failed', async () => {
      const answer = holdReads();
      const { result } = renderHook(() => useCircleChat(KEY, 'general'));
      act(() => emit(added(message('0009'))));
      await answer(0, { success: false, error: 'Offline.' });
      expect(result.current.more).toBe(false);
      act(() => emit(update([message('0003')])));
      await answer(1, { success: true, messages: [message('0008'), message('0009')], more: true });
      expect(result.current.more).toBe(true);
      expect(result.current.error).toBeNull();
    });

    it('keeps a message that arrives after a change started a second read', async () => {
      const answer = holdReads();
      const { result } = renderHook(() => useCircleChat(KEY, 'general'));
      act(() => emit(update([message('0008', { text: 'edited' })])));
      act(() => emit(added(message('0009'))));
      await answer(0, { success: true, messages: [message('0008')], more: true });
      await answer(1, { success: true, messages: [message('0008', { text: 'edited' })], more: false });
      expect(result.current.messages.map((item) => item.text)).toEqual(['edited', 'hello']);
      // Only the first successful read says whether older messages exist.
      expect(result.current.more).toBe(true);
    });

    it('does not bring back a message that arrived and disappeared during the read', async () => {
      const answer = holdReads();
      const { result } = renderHook(() => useCircleChat(KEY, 'general'));
      act(() => emit(added(message('0009'))));
      act(() => emit({ circleKey: KEY, channel: 'general', added: [], changed: [], gone: [{ author: ME, id: '0009' }] }));
      await answer(0, { success: true, messages: [message('0008')], more: false });
      await answer(1, { success: true, messages: [message('0008')], more: false });
      expect(ids(result.current.messages)).toEqual(['0008']);
    });
  });
});
