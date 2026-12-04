import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useChatIds } from '../useChatIds';

/** The main screen's id adoption: what WorkbenchChatScreen relies on. */
describe('useChatIds', () => {
  it('opens the runtime id, renames the row once, and keeps every id the chat ran under', () => {
    const { result } = renderHook(() => useChatIds(null));
    const rename = vi.fn();
    act(() => result.current.setActiveThreadId('s-1'));
    act(() => result.current.adoptResolvedId('rt-1', rename));
    expect(result.current.activeThreadId).toBe('rt-1');
    expect(result.current.activeThreadIdRef.current).toBe('rt-1');
    expect(rename).toHaveBeenCalledWith('s-1', 'rt-1');

    act(() => result.current.adoptResolvedId('rt-2', rename, 's-2'));
    expect(result.current.activeThreadId).toBe('rt-2');
    expect(rename).toHaveBeenLastCalledWith('rt-1', 'rt-2');
    expect(result.current.idAliases).toEqual({ 'rt-1': 's-1', 'rt-2': 's-1', 's-2': 's-1' });
    for (const id of ['s-1', 'rt-1', 's-2']) expect(result.current.sameChat(id, 'rt-2')).toBe(true);
    expect(result.current.sameChat('s-other', 'rt-2')).toBe(false);
  });

  it('does not rename when the chat already runs under the open id', () => {
    const { result } = renderHook(() => useChatIds(null));
    const rename = vi.fn();
    act(() => result.current.setActiveThreadId('s-1'));
    act(() => result.current.adoptResolvedId('s-1', rename));
    expect(rename).not.toHaveBeenCalled();
    expect(result.current.idAliases).toEqual({});
  });

  it('keeps Tools per chat across a new runtime id, and carries the empty composer’s setting to its first chat', () => {
    const { result } = renderHook(() => useChatIds(null));
    act(() => result.current.setToolsEnabled(false));
    expect(result.current.toolsEnabled).toBe(false);
    act(() => result.current.adoptResolvedId('rt-new', vi.fn()));
    expect(result.current.activeThreadId).toBe('rt-new');
    expect(result.current.toolsEnabled).toBe(false);

    act(() => result.current.setActiveThreadId('s-1'));
    expect(result.current.toolsEnabled).toBe(true);
    act(() => result.current.setToolsEnabled(false));
    act(() => result.current.adoptResolvedId('rt-1', vi.fn()));
    expect(result.current.toolsEnabled).toBe(false);
    act(() => result.current.setActiveThreadId('rt-new'));
    expect(result.current.toolsEnabled).toBe(false);
    act(() => result.current.setActiveThreadId(null));
    expect(result.current.toolsEnabled).toBe(true);
  });

  it('seeds the open chat and aliases from the screen snapshot', () => {
    const { result } = renderHook(() =>
      useChatIds({
        threads: [],
        activeThreadId: 'rt-1',
        idAliases: { 'rt-1': 's-1' },
        agents: [],
        standingDmByAgent: {},
        orchestratorSlug: null,
        channels: [],
        mentions: [],
        projects: [],
        activeProjectId: null,
      })
    );
    expect(result.current.activeThreadId).toBe('rt-1');
    expect(result.current.landed).toBe(true);
    expect(result.current.sameChat('s-1', 'rt-1')).toBe(true);
  });
});
