import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { rereadPanelChat, resetPanelChatForTests, setPanelChat, usePanelChat } from '../agentPanelChat';

const KEY = 'boundary:agent-panel-chat';

afterEach(() => {
  window.localStorage.clear();
  resetPanelChatForTests();
});

describe('rereadPanelChat', () => {
  it('shows the kept chat put back in storage, or none with the key removed', () => {
    const { result } = renderHook(() => usePanelChat());
    act(() => setPanelChat('chat-1'));
    const kept = window.localStorage.getItem(KEY) as string;
    act(() => setPanelChat('chat-2'));

    window.localStorage.setItem(KEY, kept);
    act(() => rereadPanelChat());
    expect(result.current).toBe('chat-1');

    window.localStorage.removeItem(KEY);
    act(() => rereadPanelChat());
    expect(result.current).toBeNull();
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });
});
