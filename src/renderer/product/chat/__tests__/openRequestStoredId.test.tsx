import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { resolveOpenRequest } from '../chatOpenRequests';
import { useChatIds } from '../useChatIds';

describe('opening a chat by its stored id', () => {
  it('keeps the open chat’s runtime id when the stored id names the same chat', () => {
    const { result } = renderHook(() => useChatIds(null));
    // Opened from the list under the stored id S, then resumed under runtime id R.
    act(() => result.current.setActiveThreadId('S'));
    act(() => result.current.adoptResolvedId('R', vi.fn(), 'S'));
    expect(result.current.activeThreadId).toBe('R');
    const open = (id: string): string =>
      resolveOpenRequest(id, result.current.activeThreadId, result.current.sameChat);
    // requestChatOpen('S') lands on R: no id change, so no reload or second resume.
    expect(open('S')).toBe('R');
    expect(open('R')).toBe('R');
  });

  it('opens a different chat by the id asked for', () => {
    const { result } = renderHook(() => useChatIds(null));
    act(() => result.current.setActiveThreadId('S'));
    act(() => result.current.adoptResolvedId('R', vi.fn(), 'S'));
    expect(resolveOpenRequest('T', result.current.activeThreadId, result.current.sameChat)).toBe('T');
    expect(resolveOpenRequest('S', null, result.current.sameChat)).toBe('S');
  });
});
