// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DirectMessage } from '../../../../../packages/circles/src/shared/types';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { useDirectChat } from '../useDirectChat';

const KEY = 'cc'.repeat(32);
const MAYA = 'bb'.repeat(32);
const SAM = 'dd'.repeat(32);

const message = (id: string) => ({ id, author: MAYA, text: 'hello', at: 1_000, mine: false }) as DirectMessage;

it('drops an older page that arrives after leaving the conversation and coming back', async () => {
  const reads: ((page: object) => void)[] = [];
  stubElectronAPI({
    circles: {
      dmMessages: vi.fn(() => new Promise((resolve) => reads.push(resolve))),
      onDmEvent: (): (() => void) => () => undefined,
    },
  });
  const answer = (index: number, messages: DirectMessage[], more: boolean) =>
    act(async () => reads[index]({ success: true, messages, more }));
  const { result, rerender } = renderHook(({ peer }) => useDirectChat(KEY, peer), { initialProps: { peer: MAYA } });
  await answer(0, [message('0005')], true);
  act(() => void result.current.loadOlder());
  rerender({ peer: SAM });
  rerender({ peer: MAYA });
  // The conversation moved on meanwhile, so the old page no longer joins up with the new tail.
  await answer(3, [message('0007')], true);
  await answer(1, [message('0004')], false);
  expect(result.current.messages.map((item) => item.id)).toEqual(['0007']);
  expect(result.current.more).toBe(true);
});
