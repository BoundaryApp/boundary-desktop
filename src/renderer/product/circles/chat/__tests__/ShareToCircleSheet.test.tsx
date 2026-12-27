import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../../__tests__/electronApiFake';
import type { CircleChannel, CircleSnapshot } from '../../../../../../packages/circles/src/shared/types';
import { ShareToCircleSheet, type CircleShareDraft } from '../ShareToCircleSheet';

const circle: CircleSnapshot = {
  key: 'aa'.repeat(32),
  name: 'Book club',
  myRole: 'member',
  members: [],
  invites: [],
  offers: [],
  needsUpdate: false,
  writable: true,
  format: 2,
};

function renderSheet(onShared = vi.fn()) {
  render(
    <ShareToCircleSheet
      draft={{ text: 'Plan my week', role: 'user' }}
      circles={[circle]}
      channels={{}}
      onClose={() => undefined}
      onShared={onShared}
    />
  );
  return onShared;
}

const shareButton = () => screen.getByRole('button', { name: /^(Share|Sharing…)$/ });

describe('ShareToCircleSheet', () => {
  afterEach(cleanup);

  it('shows the error and can share again when the post call rejects', async () => {
    const chatPost = vi
      .fn()
      .mockRejectedValueOnce(new Error('Circles stopped'))
      .mockResolvedValueOnce({ success: true });
    stubElectronAPI({ circles: { chatPost } });
    const onShared = renderSheet();

    await act(async () => fireEvent.click(shareButton()));
    expect(screen.getByText('Circles stopped')).toBeTruthy();
    expect(shareButton().textContent).toBe('Share');
    expect(onShared).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(shareButton()));
    expect(chatPost).toHaveBeenCalledTimes(2);
    expect(onShared).toHaveBeenCalledWith(expect.objectContaining({ circleKey: circle.key, channel: 'general' }));
  });

  it('shows main’s error when the post is refused', async () => {
    stubElectronAPI({ circles: { chatPost: vi.fn(async () => ({ success: false, error: 'Not a member.' })) } });
    const onShared = renderSheet();
    await act(async () => fireEvent.click(shareButton()));
    expect(screen.getByText('Not a member.')).toBeTruthy();
    expect(onShared).not.toHaveBeenCalled();
  });

  describe('where a share goes', () => {
    const choir: CircleSnapshot = { ...circle, key: 'bb'.repeat(32), name: 'Choir' };
    const channel = (id: string, name: string): CircleChannel => ({ id, name, unread: 0, mentioned: false });
    const loaded = {
      [circle.key]: [channel('general', 'General'), channel('garden', 'Garden')],
      [choir.key]: [channel('general', 'General'), channel('altos', 'Altos')],
    };
    const draft: CircleShareDraft = { text: 'Plan my week', role: 'user' };
    const chatPost = vi.fn();

    beforeEach(() => {
      window.localStorage.clear();
      chatPost.mockReset().mockResolvedValue({ success: true });
      stubElectronAPI({ circles: { chatPost } });
    });

    const sheet = (props: Partial<React.ComponentProps<typeof ShareToCircleSheet>> = {}) => (
      <ShareToCircleSheet
        draft={draft}
        circles={[circle, choir]}
        channels={loaded}
        onClose={() => undefined}
        onShared={() => undefined}
        {...props}
      />
    );
    const select = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement;
    const shown = (name: string) => select(name).selectedOptions[0]?.textContent;
    const pick = (name: string, value: string) => fireEvent.change(select(name), { target: { value } });
    const box = () => screen.getByRole('textbox', { name: 'Text to share' }) as HTMLTextAreaElement;
    const share = () => act(async () => fireEvent.click(shareButton()));
    const rememberGarden = () =>
      window.localStorage.setItem('boundary:circle-share-last', JSON.stringify({ key: circle.key, channel: 'garden' }));

    it('keeps the chosen Circle, channel and edited text when Circles refresh', async () => {
      const { rerender } = render(sheet());
      pick('Circle', choir.key);
      pick('Channel', 'altos');
      fireEvent.change(box(), { target: { value: 'Only this part' } });

      rerender(sheet({ circles: [{ ...circle }, { ...choir }] }));
      expect(shown('Circle')).toBe('Choir');
      expect(shown('Channel')).toBe('Altos');
      expect(box().value).toBe('Only this part');
      await share();
      expect(chatPost).toHaveBeenCalledWith(
        expect.objectContaining({ key: choir.key, channel: 'altos', text: 'Only this part' })
      );
    });

    it('starts again from the message and the last place for each opened draft', () => {
      rememberGarden();
      const { rerender } = render(sheet());
      pick('Circle', choir.key);
      fireEvent.change(box(), { target: { value: 'Only this part' } });
      rerender(sheet({ draft: null }));
      rerender(sheet({ draft: { text: 'Another message', role: 'user' } }));
      expect(shown('Circle')).toBe('Book club');
      expect(shown('Channel')).toBe('Garden');
      expect(box().value).toBe('Another message');
    });

    it('picks the last place once Circles load after the dialog opens', () => {
      rememberGarden();
      const { rerender } = render(sheet({ circles: [] }));
      expect(shareButton()).toHaveProperty('disabled', true);
      rerender(sheet({ circles: [choir, circle] }));
      expect(shown('Circle')).toBe('Book club');
      expect(shown('Channel')).toBe('Garden');
      expect(box().value).toBe('Plan my week');
    });

    it('asks for a Circle when the chosen one stops taking messages, and keeps the text', async () => {
      const { rerender } = render(sheet());
      pick('Circle', choir.key);
      pick('Channel', 'altos');
      fireEvent.change(box(), { target: { value: 'Only this part' } });

      rerender(sheet({ circles: [circle, { ...choir, writable: false }] }));
      expect(shown('Circle')).toBe('Choose a Circle');
      expect(select('Channel').disabled).toBe(true);
      expect(shareButton()).toHaveProperty('disabled', true);
      expect(box().value).toBe('Only this part');

      pick('Circle', circle.key);
      expect(shown('Channel')).toBe('General');
      await share();
      expect(chatPost).toHaveBeenCalledWith(expect.objectContaining({ key: circle.key, channel: 'general' }));
    });

    it('keeps the choices when every Circle goes and comes back', () => {
      const { rerender } = render(sheet());
      pick('Circle', choir.key);
      pick('Channel', 'altos');
      fireEvent.change(box(), { target: { value: 'Only this part' } });
      rerender(sheet({ circles: [] }));
      rerender(sheet());
      expect(shown('Circle')).toBe('Choir');
      expect(shown('Channel')).toBe('Altos');
      expect(box().value).toBe('Only this part');
    });

    it('waits for the channel list instead of sharing the last channel’s message to General', async () => {
      rememberGarden();
      const { rerender } = render(sheet({ channels: {} }));
      expect(shown('Channel')).toBe('Loading channels…');
      expect(shareButton()).toHaveProperty('disabled', true);
      rerender(sheet());
      expect(shown('Channel')).toBe('Garden');
      await share();
      expect(chatPost).toHaveBeenCalledWith(expect.objectContaining({ channel: 'garden' }));
    });

    it('asks for a channel when the chosen one is removed', async () => {
      const { rerender } = render(sheet());
      pick('Channel', 'garden');
      rerender(sheet({ channels: { ...loaded, [circle.key]: [channel('general', 'General')] } }));
      expect(shown('Channel')).toBe('Choose a channel');
      expect(shareButton()).toHaveProperty('disabled', true);
      pick('Channel', 'general');
      await share();
      expect(chatPost).toHaveBeenCalledWith(expect.objectContaining({ channel: 'general' }));
    });
  });
});
