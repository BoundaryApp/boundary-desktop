import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DirectMessage } from '../../../../../../packages/circles/src/shared/types';
import { ME, circleMember, circleSnapshot } from '../../../../__tests__/circleFixtures';
import { DirectThread } from '../DirectThread';
import { resetRememberedForTests } from '../threadParts';
import type { DirectChatView } from '../../useDirectChat';

const MAYA = 'bb'.repeat(32);
const circle = circleSnapshot({
  name: 'Book club',
  members: [circleMember({ identity: ME, name: 'Ada', isMe: true }), circleMember({ identity: MAYA, name: 'Maya' })],
});

const mine: DirectMessage = {
  id: '0000000000000001',
  author: ME,
  mine: true,
  text: 'Draft',
  at: Date.UTC(2026, 10, 3, 9, 12),
  reply: null,
  edited: false,
  deleted: false,
  delivery: null,
  neverSent: false,
};

function chatOf(extra: Partial<DirectChatView> = {}): DirectChatView {
  return {
    messages: [mine],
    loading: false,
    more: false,
    error: null,
    typing: false,
    loadOlder: vi.fn(async () => undefined),
    send: vi.fn(async () => null),
    edit: vi.fn(async () => null),
    remove: vi.fn(async () => ({ error: null, unsent: false })),
    notifyTyping: vi.fn(),
    markRead: vi.fn(),
    ...extra,
  };
}

afterEach(() => {
  cleanup();
  resetRememberedForTests();
});

describe('DirectThread', () => {
  it('shows a delete that throws and lets the dialog try again', async () => {
    const remove = vi
      .fn<DirectChatView['remove']>()
      .mockRejectedValueOnce(new Error('Circle is closed'))
      .mockResolvedValueOnce({ error: null, unsent: false });
    render(<DirectThread circle={circle} peer={MAYA} name="Maya" ended={false} chat={chatOf({ remove })} />);
    const line = screen.getByText('Draft').closest('.wb-circle-msg') as HTMLElement;
    fireEvent.click(within(line).getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(await within(dialog).findByText('Circle is closed')).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(remove).toHaveBeenCalledTimes(2);
  });
});
