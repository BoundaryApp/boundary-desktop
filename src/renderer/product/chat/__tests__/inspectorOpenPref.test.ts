import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INSPECTOR_OPEN_STORAGE_KEY,
  resetInspectorOpenPrefForTests,
  useInspectorOpenPref,
} from '../inspectorOpenPref';

afterEach(() => {
  window.localStorage.removeItem(INSPECTOR_OPEN_STORAGE_KEY);
  resetInspectorOpenPrefForTests();
});

describe('inspectorOpenPref (ADR 0069 §2)', () => {
  it('starts closed with nothing stored', () => {
    expect(renderHook(() => useInspectorOpenPref()).result.current[0]).toBe(false);
  });

  it('reads the unquoted strings stored before it used lib/valueStore', () => {
    window.localStorage.setItem(INSPECTOR_OPEN_STORAGE_KEY, 'open');
    expect(renderHook(() => useInspectorOpenPref()).result.current[0]).toBe(true);

    resetInspectorOpenPrefForTests();
    window.localStorage.setItem(INSPECTOR_OPEN_STORAGE_KEY, 'closed');
    expect(renderHook(() => useInspectorOpenPref()).result.current[0]).toBe(false);

    resetInspectorOpenPrefForTests();
    window.localStorage.setItem(INSPECTOR_OPEN_STORAGE_KEY, 'junk');
    expect(renderHook(() => useInspectorOpenPref()).result.current[0]).toBe(false);
  });

  it('stores open and closed and updates every mounted reader', () => {
    const toggle = renderHook(() => useInspectorOpenPref());
    const dot = renderHook(() => useInspectorOpenPref());

    act(() => toggle.result.current[1](true));
    expect(dot.result.current[0]).toBe(true);
    expect(window.localStorage.getItem(INSPECTOR_OPEN_STORAGE_KEY)).toBe('open');

    act(() => toggle.result.current[1](false));
    expect(dot.result.current[0]).toBe(false);
    expect(window.localStorage.getItem(INSPECTOR_OPEN_STORAGE_KEY)).toBe('closed');
  });
});
