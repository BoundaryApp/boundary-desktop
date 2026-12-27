import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ElectronAPI } from '../../../../preload';
import type { FakeBridge } from '../../../__tests__/fakeBridge';
import type {
  HermesSessionInferenceResult,
  PoolServedTurn,
  SessionInferenceMark,
  TurnWindow,
} from '../../../../shared/types/inference';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { setValue } from '../../../__tests__/formInput';
import { useSessionInference } from '../useChatInference';
import { WorkbenchThread } from '../WorkbenchThread';

/** What the chip and its hook show between opening a chat and main's answer for it. */

type GetSessionInference = ElectronAPI['hermesChat']['getSessionInference'];

const at = '2026-12-01T09:00:00.000Z';
const mark: SessionInferenceMark = { id: 'm1', at, kind: 'switched', provider: 'openrouter', modelId: 'x/a' };
const poolTurn: PoolServedTurn = {
  at,
  windowStartedAt: at,
  modelId: 'qwen',
  providerId: 'near',
  providerName: 'NEAR AI Cloud',
  level: 'B',
  moved: null,
  mixedProviders: false,
};
const turnWindow: TurnWindow = { startedAt: at, endedAt: null };

const answer = (modelId: string): HermesSessionInferenceResult => ({
  success: true,
  override: null,
  resolved: {
    slot: 'openrouter',
    modelId,
    providerDisplayName: 'OpenRouter',
    provenance: 'app-default',
    configured: true,
    needsRestart: false,
    fallbacks: [],
  },
  marks: [mark],
  poolTurns: [poolTurn],
  turnWindows: [turnWindow],
});

let bridge: FakeBridge;
let getSessionInference: Mock<GetSessionInference>;

/** Holds main's next answer until the returned function is called. */
function holdNext(): (result: HermesSessionInferenceResult) => Promise<void> {
  let resolve!: (result: HermesSessionInferenceResult) => void;
  const pending = new Promise<HermesSessionInferenceResult>((r) => (resolve = r));
  getSessionInference.mockImplementationOnce(() => ipcCalls.hold(pending));
  return async (result) => {
    await act(async () => resolve(result));
    await ipcCalls.settle();
  };
}

beforeEach(() => {
  getSessionInference = vi.fn<GetSessionInference>(async () => answer('x/a'));
  // Each chat's history is empty, under the id it was asked for.
  const getHistory: ElectronAPI['hermesChat']['getHistory'] = async ({ sessionId }) => ({
    success: true,
    sessionId,
    messages: [],
  });
  ({ bridge } = installChatBridge('real-1', { hermesChat: { getSessionInference, getHistory } }));
});

afterEach(async () => {
  await ipcCalls.settle();
  cleanup();
  expect(bridge.unfaked).toEqual([]);
});

describe('useSessionInference while a chat’s answer is on its way', () => {
  type Props = Parameters<typeof useSessionInference>[0];

  /** Mounts the hook on chat-a with main's answer in, recording what every render returned. */
  async function mountOnA(props: Partial<Props> = {}) {
    const renders: { sessionId: string | null; value: ReturnType<typeof useSessionInference> }[] = [];
    const hook = renderHook(
      (next: Props) => {
        const value = useSessionInference(next);
        renders.push({ sessionId: next.sessionId, value });
        return value;
      },
      { initialProps: { sessionId: 'chat-a', ...props } as Props }
    );
    await ipcCalls.settle();
    expect(hook.result.current.resolved?.modelId).toBe('x/a');
    return { ...hook, renders };
  }

  it('returns nothing of the previous chat in any render, the first included', async () => {
    const { rerender, result, renders } = await mountOnA();
    const answerB = holdNext();
    rerender({ sessionId: 'chat-b' });
    await ipcCalls.settle();

    const underB = renders.filter((r) => r.sessionId === 'chat-b');
    expect(underB.length).toBeGreaterThan(0);
    for (const { value } of underB) {
      expect(value).toMatchObject({ resolved: null, marks: [], poolTurns: [], turnWindows: [] });
      expect(value.pending).toBe(true);
    }

    await answerB(answer('x/b'));
    expect(result.current).toMatchObject({ resolved: { modelId: 'x/b' }, marks: [mark] });
    expect(result.current.pending).toBe(false);
  });

  it('keeps the chat’s values through a refresh and a project pin change', async () => {
    const { rerender, result, renders } = await mountOnA({ projectInferenceKey: 'p1:one' });
    const from = renders.length;

    const answerPin = holdNext();
    rerender({ sessionId: 'chat-a', projectInferenceKey: 'p1:two' });
    await answerPin(answer('x/a'));

    const answerRefresh = holdNext();
    await act(async () => void result.current.refresh());
    expect(getSessionInference).toHaveBeenCalledTimes(3);
    for (const { value } of renders.slice(from)) {
      expect(value).toMatchObject({ resolved: { modelId: 'x/a' }, marks: [mark], poolTurns: [poolTurn] });
    }

    await answerRefresh(answer('x/new'));
    expect(result.current.resolved?.modelId).toBe('x/new');
  });

  it('keeps them when the chat’s runtime id gives way to its stored id', async () => {
    const sameChat = (a: string, b: string) => a === b || [a, b].sort().join() === 'chat-a,stored-a';
    const { rerender, renders } = await mountOnA({ sameChat });
    const from = renders.length;
    const answerStored = holdNext();
    rerender({ sessionId: 'stored-a', sameChat });
    await ipcCalls.settle();
    for (const { value } of renders.slice(from)) {
      expect(value).toMatchObject({ resolved: { modelId: 'x/a' } });
    }
    await answerStored(answer('x/a'));
  });
});

describe('the chat screen’s model chip', () => {
  /** The open chat; a send's session id is adopted in place, as the screens do. */
  const Chat: React.FC<{ initialId: string | null; opener: { open: (id: string | null) => void } }> = ({
    initialId,
    opener,
  }) => {
    const [id, setId] = useState(initialId);
    opener.open = setId;
    return (
      <HostedChatRuntime sessionId={id} onSessionResolved={setId}>
        <WorkbenchThread {...threadProps({ sessionId: id })} />
      </HostedChatRuntime>
    );
  };

  async function mount(initialId: string | null) {
    const opener = { open: (_id: string | null): void => undefined };
    render(<Chat initialId={initialId} opener={opener} />);
    await ipcCalls.settle();
    return async (id: string | null) => {
      await act(async () => opener.open(id));
      await ipcCalls.settle();
    };
  }

  const openId = () => document.querySelector('[data-chat]')?.getAttribute('data-chat') ?? null;
  /** The chip as a reader finds it once it names a model (the test-run probes use this prefix). */
  const answeredChip = () => document.querySelector('[aria-label^="Inference · "]')?.getAttribute('aria-label') ?? null;

  it('names neither the previous chat’s model nor No provider until the opened chat’s answer', async () => {
    const open = await mount('chat-a');
    expect(answeredChip()).toBe('Inference · x/a · OpenRouter · from app default');

    const answerB = holdNext();
    await open('chat-b');
    expect(openId()).toBe('chat-b');
    expect(answeredChip()).toBeNull();
    expect(screen.queryByText('No provider')).toBeNull();
    const waiting = screen.getByRole('button', { name: 'Inference, loading' }) as HTMLButtonElement;
    expect(waiting.disabled).toBe(true);

    await answerB(answer('x/b'));
    expect(answeredChip()).toBe('Inference · x/b · OpenRouter · from app default');
    expect(screen.queryByRole('button', { name: 'Inference, loading' })).toBeNull();
  });

  it('keeps naming the model when a new chat’s first send gives it its id', async () => {
    await mount(null);
    expect(answeredChip()).toContain('x/a');

    const answerAdopted = holdNext();
    const input = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    await act(async () => setValue(input, 'Plan the week'));
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await ipcCalls.settle();
    expect(openId()).toBe('real-1');
    expect(getSessionInference).toHaveBeenLastCalledWith({ sessionId: 'real-1' });
    expect(answeredChip()).toContain('x/a');

    await answerAdopted(answer('x/b'));
    expect(answeredChip()).toContain('x/b');
  });
});
