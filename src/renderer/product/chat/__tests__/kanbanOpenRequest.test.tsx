import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { KanbanSnapshot } from '../../../../shared/types/hermesKanban';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';

stubElectronAPI({
  kanban: {
    snapshot: () => Promise.resolve({ available: false, tasks: [], checkedAt: 0 }),
  },
});

import {
  clearTaskOpenRequest,
  requestTaskOpenForTests,
  useKanbanSnapshot,
  useTaskOpenRequest,
} from '../kanbanActivity';

describe('task open requests (notification clicks)', () => {
  it('holds the clicked task until the chat screen takes it, and counts a repeat click', () => {
    const { result } = renderHook(() => useTaskOpenRequest());
    expect(result.current).toBeNull();
    act(() => requestTaskOpenForTests('t_1'));
    const first = result.current;
    expect(first?.taskId).toBe('t_1');

    act(() => clearTaskOpenRequest(first!.seq));
    expect(result.current).toBeNull();

    act(() => requestTaskOpenForTests('t_1'));
    expect(result.current?.seq).toBeGreaterThan(first!.seq);
    // A stale clear (an older click) leaves the newer request alone.
    act(() => clearTaskOpenRequest(first!.seq));
    expect(result.current?.taskId).toBe('t_1');
  });
});

describe('the board snapshot', () => {
  const board = (checkedAt: number): KanbanSnapshot => ({ available: true, tasks: [], checkedAt });

  it('keeps a board main sends during the first read, and takes notification clicks', async () => {
    let send!: (next: KanbanSnapshot) => void;
    let click!: (taskId: string) => void;
    let answer!: (first: KanbanSnapshot) => void;
    stubElectronAPI({
      kanban: {
        onSnapshot: (listener: typeof send) => {
          send = listener;
          return (): void => undefined;
        },
        onOpenTask: (listener: typeof click) => {
          click = listener;
          return (): void => undefined;
        },
        snapshot: () => new Promise<KanbanSnapshot>((resolve) => (answer = resolve)),
      },
    });
    const { result } = renderHook(() => useKanbanSnapshot());
    act(() => click('t_2'));
    act(() => send(board(2)));
    await act(async () => answer(board(1)));
    expect(result.current.checkedAt).toBe(2);
    // The click came before anything read the requests; the board's reader kept it.
    expect(renderHook(() => useTaskOpenRequest()).result.current?.taskId).toBe('t_2');
  });
});
