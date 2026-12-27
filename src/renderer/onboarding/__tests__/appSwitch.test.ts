import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AppSwitchEvent } from '../../../shared/types/onboarding';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { useAppSwitch } from '../appSwitch';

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
});
