import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  channelSlugFromTitle,
  type ChannelRecord,
} from '../../../../shared/types/hermesChannelTypes';
import { useNameSlug } from '../NameSlugFields';
import { ChannelRenameSheet } from '../ChannelSheets';

const room = (title: string, slug: string): ChannelRecord => ({
  id: 'c1',
  slug,
  title,
  sessionId: 's1',
  memberSlugs: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});

describe('useNameSlug', () => {
  it('makes the slug from the name until the slug is edited', () => {
    const { result } = renderHook(() => useNameSlug(channelSlugFromTitle));
    act(() => result.current.setTitle('Launch Prep'));
    expect(result.current.slug).toBe('launch-prep');

    act(() => result.current.setSlug('lp'));
    act(() => result.current.setTitle('Launch Prep Two'));
    expect(result.current.slug).toBe('lp');
  });

  it('shows the slug made from the name when the slug field is cleared', () => {
    const { result } = renderHook(() => useNameSlug(channelSlugFromTitle));
    act(() => result.current.setTitle('Research'));
    act(() => result.current.setSlug(''));
    expect(result.current.slug).toBe('research');
  });

  it('uses the slug function it is given for a name with no slug characters', () => {
    const { result } = renderHook(() => useNameSlug(channelSlugFromTitle));
    act(() => result.current.setTitle('!!'));
    expect(result.current.slug).toBe('channel');
  });

  it('starts over on reset, following the name again', () => {
    const { result } = renderHook(() => useNameSlug(channelSlugFromTitle));
    act(() => result.current.setSlug('custom'));
    act(() => result.current.reset());
    act(() => result.current.setTitle('Fresh'));
    expect(result.current).toMatchObject({ title: 'Fresh', slug: 'fresh' });
  });
});

describe('ChannelRenameSheet slug', () => {
  const rename = (channel: ChannelRecord) => {
    const onRename = vi.fn();
    render(<ChannelRenameSheet open channel={channel} onCancel={vi.fn()} onRename={onRename} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Market Notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    return onRename.mock.calls[0]?.[0];
  };

  it('keeps following the name when the slug was made from it', () => {
    expect(rename(room('Research', 'research'))).toEqual({
      title: 'Market Notes',
      slug: 'market-notes',
    });
  });

  it('keeps a slug that was chosen apart from the name', () => {
    expect(rename(room('Research', 'r-and-d'))).toEqual({ title: 'Market Notes', slug: 'r-and-d' });
  });
});
