import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { HermesRunningTurn } from '../../../../shared/types/hermesChat';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { useRunningTurns } from '../runningTurns';

const turn = { requestId: 'r1', sessionIds: ['s1'] } as HermesRunningTurn;

function mount() {
  let send!: (next: HermesRunningTurn[]) => void;
  let answer!: (first: HermesRunningTurn[]) => void;
  stubElectronAPI({
    hermesChat: {
      onRunningTurns: (listener: typeof send) => {
        send = listener;
        return (): void => undefined;
      },
      listRunningTurns: () => new Promise<HermesRunningTurn[]>((resolve) => (answer = resolve)),
    },
  });
  const { result } = renderHook(() => useRunningTurns());
  return {
    result,
    send: (next: HermesRunningTurn[]) => act(() => send(next)),
    answer: (first: HermesRunningTurn[]) => act(async () => answer(first)),
  };
}

describe('useRunningTurns', () => {
  it('does not bring back a turn that ended during the first read', async () => {
    const main = mount();
    main.send([]);
    await main.answer([turn]);
    expect(main.result.current).toEqual([]);
  });

  it('reads as the same empty array whenever nothing runs', async () => {
    const main = mount();
    const empty = main.result.current;
    await main.answer([]);
    expect(main.result.current).toBe(empty);
    main.send([turn]);
    expect(main.result.current).toEqual([turn]);
    main.send([]);
    expect(main.result.current).toBe(empty);
  });
});
