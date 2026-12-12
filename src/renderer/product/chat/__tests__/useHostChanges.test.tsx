import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { HostTurnChanges } from '../../../../shared/types/hostBridge';
import { useHostChanges } from '../useHostChanges';

const turnOf = (sessionId: string): HostTurnChanges => ({
  sessionId,
  turnKey: 'r1',
  endedAt: '2026-12-07T10:00:00.000Z',
  fileCount: 1,
  undoneAt: null as string | null,
  undoneCount: null as number | null,
  running: false,
});

describe('useHostChanges', () => {
  it('drops the previous chat’s turns while the next chat loads, and logs a failed load', async () => {
    let finish: (value: unknown) => void = () => undefined;
    const listChanges = vi.fn((id: string) =>
      id === 'a'
        ? Promise.resolve({ entries: [], turns: [turnOf('a')], copiedBytes: 0, capBytes: 10 * 1024 ** 3 })
        : new Promise((resolve) => (finish = resolve))
    );
    stubElectronAPI({ hostBridge: { listChanges, onChanges: () => (): void => undefined } });
    const { result, rerender } = renderHook(({ id }) => useHostChanges(id), { initialProps: { id: 'a' } });
    await waitFor(() => expect(result.current.turns).toHaveLength(1));
    rerender({ id: 'b' });
    expect(result.current.turns).toHaveLength(0);
    finish({ entries: [], turns: [], copiedBytes: 0, capBytes: 10 * 1024 ** 3 });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubElectronAPI({
      hostBridge: { listChanges: vi.fn(() => Promise.reject(new Error('boom'))), onChanges: () => (): void => undefined },
    });
    rerender({ id: 'c' });
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(result.current.turns).toHaveLength(0);
    warn.mockRestore();
  });

  it('reloads when the host access level changes, so the Undo line goes when access is turned off', async () => {
    let accessChanged: () => void = () => undefined;
    const listChanges = vi
      .fn()
      .mockResolvedValueOnce({ entries: [], turns: [turnOf('a')], copiedBytes: 0, capBytes: 1 })
      .mockResolvedValueOnce({ entries: [], turns: [], copiedBytes: 0, capBytes: 1 });
    stubElectronAPI({
      hostBridge: {
        listChanges,
        onChanges: () => (): void => undefined,
        onHostAccess: (fn: () => void) => {
          accessChanged = fn;
          return (): void => undefined;
        },
      },
    });
    const { result } = renderHook(() => useHostChanges('a'));
    await waitFor(() => expect(result.current.turns).toHaveLength(1));
    accessChanged();
    await waitFor(() => expect(result.current.turns).toHaveLength(0));
  });
});
