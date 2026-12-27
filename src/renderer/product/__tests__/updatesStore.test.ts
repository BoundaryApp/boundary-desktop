import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { UpdateSnapshot } from '../../../shared/types/updates';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { useUpdates } from '../updatesStore';

const snapshot = (version: string) => ({ version }) as unknown as UpdateSnapshot;

function mount() {
  let send!: (next: UpdateSnapshot) => void;
  let answer!: (first: UpdateSnapshot) => void;
  let fail!: (error: Error) => void;
  stubElectronAPI({
    updates: {
      onState: (listener: typeof send) => {
        send = listener;
        return (): void => undefined;
      },
      getState: () =>
        new Promise<UpdateSnapshot>((resolve, reject) => {
          answer = resolve;
          fail = reject;
        }),
    },
  });
  const { result } = renderHook(() => useUpdates());
  return {
    result,
    send: (next: UpdateSnapshot) => act(() => send(next)),
    answer: (first: UpdateSnapshot) => act(async () => answer(first)),
    fail: () => act(async () => fail(new Error('IPC closed'))),
  };
}

describe('useUpdates', () => {
  it('keeps a state main sends during the first read', async () => {
    const main = mount();
    main.send(snapshot('newer'));
    await main.answer(snapshot('older'));
    expect(main.result.current).toEqual(snapshot('newer'));
  });

  // A rejection left unhandled fails the Vitest run.
  it('follows main after a failed first read', async () => {
    const main = mount();
    await main.fail();
    expect(main.result.current).toBeNull();
    main.send(snapshot('newer'));
    expect(main.result.current).toEqual(snapshot('newer'));
  });
});
