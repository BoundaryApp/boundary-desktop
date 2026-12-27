import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { circleChannel, openCircle, rememberChannel, rereadCirclesOpen, resetCirclesOpenForTests, useCirclesOpen } from '../circlesNavigation';

const commands = vi.hoisted(() => ({ dispatchAppCommand: vi.fn() }));
vi.mock('../../useAppShortcuts', () => commands);

afterEach(() => {
  window.localStorage.clear();
  resetCirclesOpenForTests();
  commands.dispatchAppCommand.mockReset();
});

describe('rememberChannel (ADR 0058 §13)', () => {
  it('records the channel last open in a Circle without moving the Circles screen or going there', () => {
    openCircle('k1');
    commands.dispatchAppCommand.mockReset();
    const { result } = renderHook(() => useCirclesOpen());
    act(() => rememberChannel('k2', 'garden'));
    expect(result.current.open).toEqual({ kind: 'circle', key: 'k1' });
    expect(circleChannel(result.current, 'k2')).toBe('garden');
    expect(commands.dispatchAppCommand).not.toHaveBeenCalled();
    resetCirclesOpenForTests();
    const again = renderHook(() => useCirclesOpen());
    expect(circleChannel(again.result.current, 'k2')).toBe('garden');
  });
});

describe('rereadCirclesOpen', () => {
  it('reads the kept place and last channels again without going anywhere', () => {
    const { result } = renderHook(() => useCirclesOpen());
    act(() => openCircle('k1', 'garden'));
    const kept = window.localStorage.getItem('boundary:chat-place') as string;
    act(() => openCircle('k2', 'shed'));
    commands.dispatchAppCommand.mockReset();

    window.localStorage.setItem('boundary:chat-place', kept);
    act(() => rereadCirclesOpen());
    expect(result.current).toEqual({ open: { kind: 'circle', key: 'k1' }, lastChannel: { k1: 'garden' } });

    window.localStorage.removeItem('boundary:chat-place');
    act(() => rereadCirclesOpen());
    expect(result.current).toEqual({ open: null, lastChannel: {} });
    expect(window.localStorage.getItem('boundary:chat-place')).toBeNull();
    expect(commands.dispatchAppCommand).not.toHaveBeenCalled();
  });
});
