import '../../../__tests__/asMac';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CircleChatUpdate, CircleMessage } from '../../../../../packages/circles/src/shared/types';
import { CIRCLE_KEY as KEY, ME, circleMember, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { resetRememberedForTests } from '../chat/threadParts';
import { CirclesScreen } from '../CirclesScreen';
import { openCircle, resetCirclesOpenForTests } from '../circlesNavigation';

vi.mock('../../chat/HermesChatRuntimeProvider', () => ({
  HermesChatRuntimeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const running = runningCircles({
  circles: [circleSnapshot({ name: 'Book club', members: [circleMember({ identity: ME, name: 'Ada', isMe: true })] })],
});

const mine = (channel: string): CircleMessage => ({
  circleKey: KEY,
  channel,
  author: ME,
  id: '0001',
  name: 'Ada',
  agent: null,
  text: `Mine in ${channel}`,
  at: Date.UTC(2026, 10, 12, 9, 12),
  confirmed: true,
  edited: false,
  deleted: null,
  shared: null,
  call: null,
  mentions: null,
  reply: null,
  reactions: [],
  mine: true,
});

const chatPost = vi.fn();
const chatDelete = vi.fn();
const listeners = new Set<(update: CircleChatUpdate) => void>();

const main = () => screen.getByRole('main');
const box = () => within(main()).getByRole('textbox', { name: 'Message Book club' }) as HTMLTextAreaElement;
const write = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.keyDown(box(), { key: 'Enter' });
};
/** Opens a channel from outside the thread, as a clicked notification does. */
const go = async (channel: string) => {
  act(() => openCircle(KEY, channel));
  await waitFor(() => expect(within(main()).getByText(`Mine in ${channel}`)).toBeTruthy());
};

describe('switching between a Circle’s channels', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    resetCirclesOpenForTests();
    resetRememberedForTests();
    chatPost.mockReset().mockResolvedValue({ success: true, state: running, id: '0009' });
    chatDelete.mockReset().mockResolvedValue({ success: true, state: running });
    stubElectronAPI({
      circles: {
        getState: vi.fn(async () => running),
        chatChannels: vi.fn(async () => ({
          success: true,
          state: running,
          channels: ['general', 'garden'].map((id) => ({ id, name: id, unread: 0, mentioned: false })),
        })),
        chatMessages: vi.fn(async ({ channel }: { channel: string }) => ({ success: true, state: running, messages: [mine(channel)], more: false })),
        chatRead: vi.fn(async () => ({ success: true, state: running })),
        chatPost,
        chatDelete,
        notifyPrefs: vi.fn(() => new Promise(() => undefined)),
        dmList: vi.fn(async () => ({ success: true, state: running, conversations: [] })),
        onChatEvent: (listener: (update: CircleChatUpdate) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    openCircle(KEY, 'general');
    render(<CirclesScreen />);
    await waitFor(() => expect(within(main()).getByText('Mine in general')).toBeTruthy());
  });
  afterEach(() => {
    cleanup();
    listeners.clear();
  });

  it('leaves a failed send’s error behind and keeps its draft', async () => {
    chatPost.mockResolvedValueOnce({ success: false, state: running, error: 'Offline.' });
    write('Half a thought');
    expect(await within(main()).findByText('Offline.')).toBeTruthy();
    await go('garden');
    expect(within(main()).queryByText('Offline.')).toBeNull();
    expect(box().value).toBe('');
    await go('general');
    expect(box().value).toBe('Half a thought');
  });

  it('lets the next channel send while the last one’s send is out, and clears only that draft', async () => {
    let answer: (result: object) => void = () => undefined;
    chatPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    write('Slow');
    await go('garden');
    write('Quick');
    expect(chatPost).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'garden', text: 'Quick' }));
    await waitFor(() => expect(box().value).toBe(''));
    fireEvent.change(box(), { target: { value: 'Next' } });
    await act(async () => answer({ success: true, state: running, id: '0009' }));
    expect(box().value).toBe('Next');
    await go('general');
    expect(box().value).toBe('');
  });

  it('leaves the notice about a dropped message behind', async () => {
    act(() => {
      for (const listener of [...listeners]) {
        listener({ circleKey: KEY, channel: 'general', added: [], changed: [], gone: [{ author: ME, id: '0003' }] });
      }
    });
    expect(await within(main()).findByText(/was dropped when the order settled/)).toBeTruthy();
    await go('garden');
    expect(within(main()).queryByText(/was dropped when the order settled/)).toBeNull();
  });

  it('closes an open delete dialog, so it can’t delete in the wrong channel', async () => {
    fireEvent.click(within(main()).getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    await go('garden');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(chatDelete).not.toHaveBeenCalled();
  });
});
