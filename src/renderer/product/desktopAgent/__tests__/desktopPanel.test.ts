import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { rereadDesktopPanel, resetDesktopPanelForTests, setDesktopPanelTab, setPanelCircle, useDesktopPanelTab, usePanelCircle } from '../desktopPanel';

afterEach(() => {
  window.localStorage.clear();
  resetDesktopPanelForTests();
});

describe('the panel tab (ADR 0058 §6)', () => {
  it('starts on Agent and remembers the last tab on this Mac', () => {
    const { result } = renderHook(() => useDesktopPanelTab());
    expect(result.current).toBe('agent');
    act(() => setDesktopPanelTab('circles'));
    expect(result.current).toBe('circles');
    expect(window.localStorage.getItem('boundary:agent-panel-tab')).toBe('"circles"');
    resetDesktopPanelForTests();
    const again = renderHook(() => useDesktopPanelTab());
    expect(again.result.current).toBe('circles');
  });

  it('ignores a stored tab it does not know', () => {
    window.localStorage.setItem('boundary:agent-panel-tab', '"spaces"');
    const { result } = renderHook(() => useDesktopPanelTab());
    expect(result.current).toBe('agent');
  });
});

describe('rereadDesktopPanel', () => {
  it('shows a tab and Circle put back in storage, and the defaults once they are gone', () => {
    const { result } = renderHook(() => ({ tab: useDesktopPanelTab(), circle: usePanelCircle() }));
    act(() => {
      setDesktopPanelTab('agent');
      setPanelCircle('one');
    });
    window.localStorage.setItem('boundary:agent-panel-tab', '"circles"');
    window.localStorage.setItem('boundary:agent-panel-circle', '"two"');
    act(() => rereadDesktopPanel());
    expect(result.current).toEqual({ tab: 'circles', circle: 'two' });

    window.localStorage.clear();
    act(() => rereadDesktopPanel());
    expect(result.current).toEqual({ tab: 'agent', circle: null });
    // Still absent, so the next launch starts from the defaults too.
    expect(window.localStorage.length).toBe(0);
  });
});
