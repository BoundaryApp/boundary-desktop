import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AppSwitchEvent } from '../../../shared/types/onboarding';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { beginAppSwitch, endAppSwitch, useAppSwitch } from '../appSwitch';

describe('useAppSwitch', () => {
  // A rejection left unhandled fails the Vitest run.
  it('follows main after a failed first read', async () => {
    let send!: (event: AppSwitchEvent) => void;
    stubElectronAPI({
      onboarding: {
        getAppSwitch: vi.fn().mockRejectedValue(new Error('IPC closed')),
        onAppSwitch: (listener: typeof send) => {
          send = listener;
          return (): void => undefined;
        },
      },
    });
    const { result } = renderHook(() => useAppSwitch());
    await act(async () => undefined);
    expect(result.current.appSwitch).toBeNull();
    const event: AppSwitchEvent = {
      appSwitch: { target: { slot: 'openrouter' }, previous: null, phase: 'switching', stage: 'restarting' },
    };
    act(() => send(event));
    expect(result.current).toEqual(event);
  });

  const switching: AppSwitchEvent = {
    appSwitch: { target: { slot: 'openrouter' }, previous: null, phase: 'switching', stage: 'restarting' },
  };

  function holdFirstRead() {
    let send!: (event: AppSwitchEvent) => void;
    let answer!: (event: AppSwitchEvent) => void;
    stubElectronAPI({
      onboarding: {
        getAppSwitch: () => new Promise<AppSwitchEvent>((resolve) => { answer = resolve; }),
        onAppSwitch: (listener: typeof send) => {
          send = listener;
          return (): void => undefined;
        },
      },
    });
    const { result } = renderHook(() => useAppSwitch());
    return { result, send, answer };
  }

  it('shows a switch that was already running', async () => {
    const { result, answer } = holdFirstRead();
    await act(async () => answer(switching));
    expect(result.current).toEqual(switching);
  });

  it('does not bring back a switch that ended during the first read', async () => {
    const { result, send, answer } = holdFirstRead();
    act(() => send({ appSwitch: null, error: 'Could not go back' }));
    await act(async () => answer(switching));
    expect(result.current).toEqual({ appSwitch: null, error: 'Could not go back' });
  });

  it('keeps a switch this window began, and its end, over the first read', async () => {
    const { result, answer } = holdFirstRead();
    act(() => beginAppSwitch({ slot: 'openrouter' }, null));
    expect(result.current.appSwitch?.stage).toBe('preparing');
    act(() => endAppSwitch());
    await act(async () => answer(switching));
    expect(result.current.appSwitch).toBeNull();
  });
});
