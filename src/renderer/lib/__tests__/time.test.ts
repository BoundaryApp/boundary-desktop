import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatElapsed, useNowSeconds } from '../time';

afterEach(() => {
  vi.useRealTimers();
});

describe('formatElapsed', () => {
  it('stays compact', () => {
    expect([5, 75, 3600, 3900].map(formatElapsed)).toEqual(['5s', '1m', '1h', '1h 5m']);
  });

  it('reads negative and fractional seconds as whole seconds from zero', () => {
    expect(formatElapsed(-3)).toBe('0s');
    expect(formatElapsed(59.9)).toBe('59s');
  });
});

describe('useNowSeconds', () => {
  it('ticks at the given interval', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const start = Math.floor(Date.now() / 1000);
    const { result } = renderHook(() => useNowSeconds(5000));
    expect(result.current).toBe(start);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current).toBe(start + 5);
  });
});
