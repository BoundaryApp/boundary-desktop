import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { usePendingChanges } from '../useTwenty';

describe('usePendingChanges', () => {
  it('keeps the changes main sends during the first read, and reads the workspaces again', async () => {
    let send!: (next: string[]) => void;
    let answer!: (first: string[]) => void;
    const workspaces = vi.fn().mockResolvedValue([]);
    stubElectronAPI({
      addons: {
        onPendingChanged: (listener: typeof send) => {
          send = listener;
          return (): void => undefined;
        },
        pending: () => new Promise<string[]>((resolve) => (answer = resolve)),
        twenty: { workspaces },
      },
    });
    const { result } = renderHook(() => usePendingChanges());
    expect(workspaces).not.toHaveBeenCalled();
    await act(async () => send([]));
    expect(workspaces).toHaveBeenCalledTimes(1);
    await act(async () => answer(['Twenty: access changed']));
    expect(result.current).toEqual([]);
  });
});
