import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantRuntimeProvider, useLocalRuntime, type ThreadRuntime } from '@assistant-ui/react';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { HermesChatBreakdownResult } from '../../../../shared/types/hermesChat';
import type {
  HermesSessionInferenceResult,
  SessionInferenceMark,
} from '../../../../shared/types/inference';

const noop = (): void => undefined;

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

const getSessionInference = vi.fn();
// Main's word that a turn's end was noted: its fallback mark and pool provider are written.
const noted = { emit: (_sessionIds: string[]): void => undefined };

stubElectronAPI({
  hermesChat: {
    listPendingApprovals: vi.fn(async () => []),
    listPendingCredentialRequests: vi.fn(async () => []),
    getContextBreakdown: async (): Promise<HermesChatBreakdownResult> => ({
      success: true,
      breakdown: {
        categories: [],
        contextUsed: 0,
        contextMax: 0,
        contextPercent: 0,
        contextEstimated: false,
      },
    }),
    getSessionInference: (...args: unknown[]) => getSessionInference(...args),
    onInferenceNoted: (cb: (event: { sessionIds: string[] }) => void) => {
      noted.emit = (sessionIds) => cb({ sessionIds });
      return noop;
    },
  },
  onboarding: {
    getStatus: vi.fn().mockResolvedValue({ configured: true, slots: {} }),
    probeSlotHealth: vi.fn().mockResolvedValue({ health: 'reachable' }),
    onStatus: () => noop,
  },
});

import { WorkbenchThread } from '../WorkbenchThread';

// Each turn stays running until the test ends it, so the screen sees it start and stop.
const turn = { finish: noop };
const adapter = {
  async *run() {
    await new Promise<void>((resolve) => (turn.finish = resolve));
    yield { content: [{ type: 'text' as const, text: 'ok' }] };
  },
};

const snapshot = (marks: SessionInferenceMark[]): HermesSessionInferenceResult => ({
  success: true,
  override: null,
  resolved: {
    slot: 'openrouter',
    modelId: 'x/primary',
    providerDisplayName: 'OpenRouter',
    provenance: 'app-default',
    configured: true,
    needsRestart: false,
    fallbacks: [{ slot: 'peer', modelId: 'qwen3:14b', peer: { circleId: 'c1', providerId: 'p1' } }],
  },
  marks,
  poolTurns: [],
  turnWindows: [],
});

const fellBack: SessionInferenceMark = {
  id: 'f1',
  at: new Date(Date.now() + 1_000).toISOString(),
  kind: 'fell-back',
  provider: 'peer',
  modelId: 'qwen3:14b',
  sharedBy: { person: 'Ada', circle: 'Friends' },
};
const recovered: SessionInferenceMark = {
  id: 'r1',
  at: new Date(Date.now() + 2_000).toISOString(),
  kind: 'recovered',
  provider: 'openrouter',
  modelId: 'x/primary',
};

const thread = { current: null as ThreadRuntime | null };

const Harness: React.FC = () => {
  const runtime = useLocalRuntime(adapter);
  thread.current = runtime.thread;
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s1"
        kind="hermes"
        threadTitle="Plan"
        activeProject={null}
        projects={[]}
        activeProjectId={null}
        projectMarks={[]}
        toolsEnabled
        onToolsEnabledChange={noop}
        onSelectProject={noop}
        onClearProject={noop}
        onNewProject={noop}
      />
    </AssistantRuntimeProvider>
  );
};

async function sendTurn(text: string) {
  await act(async () => {
    thread.current!.append(text);
  });
  await waitFor(() => expect(thread.current!.getState().isRunning).toBe(true));
  await act(async () => turn.finish());
  await waitFor(() => expect(thread.current!.getState().isRunning).toBe(false));
  await act(async () => noted.emit(['s1']));
}

describe('the chip across a run of turns', () => {
  beforeEach(() => {
    getSessionInference.mockReset();
  });
  afterEach(cleanup);

  it('follows the answering model, and the transcript says when it changed', async () => {
    getSessionInference.mockResolvedValue(snapshot([]));
    render(<Harness />);
    await screen.findByRole('button', { name: /Inference · x\/primary · OpenRouter/ });

    getSessionInference.mockResolvedValue(snapshot([fellBack]));
    await sendTurn('first');
    await screen.findByRole('button', { name: /Inference · qwen3:14b · A member · fallback for x\/primary/ });
    expect(await screen.findByText('Using qwen3:14b from here, shared by Ada in Friends, a fallback')).toBeTruthy();

    // A run on the same fallback adds no mark; the chip stays on it.
    await sendTurn('second');
    await screen.findByRole('button', { name: /Inference · qwen3:14b · A member/ });

    getSessionInference.mockResolvedValue(snapshot([fellBack, recovered]));
    await sendTurn('third');
    const chip = await screen.findByRole('button', { name: /Inference · x\/primary · OpenRouter/ });
    expect(chip.querySelector('b')?.textContent).toBe('x/primary');
    expect(await screen.findByText('Back on OpenRouter · primary')).toBeTruthy();
  });

  it('fetches the turn’s record when main says it is written, not when the reply ends', async () => {
    getSessionInference.mockResolvedValue(snapshot([]));
    render(<Harness />);
    await screen.findByRole('button', { name: /Inference · x\/primary · OpenRouter/ });
    const calls = getSessionInference.mock.calls.length;

    getSessionInference.mockResolvedValue(snapshot([fellBack]));
    await act(async () => {
      thread.current!.append('first');
    });
    await waitFor(() => expect(thread.current!.getState().isRunning).toBe(true));
    await act(async () => turn.finish());
    await waitFor(() => expect(thread.current!.getState().isRunning).toBe(false));
    // The reply has ended, but main hasn't noted the turn yet: nothing is fetched.
    expect(getSessionInference.mock.calls.length).toBe(calls);

    // Another chat's turn doesn't refresh this one.
    await act(async () => noted.emit(['other']));
    expect(getSessionInference.mock.calls.length).toBe(calls);

    await act(async () => noted.emit(['s1']));
    await screen.findByRole('button', { name: /Inference · qwen3:14b · A member · fallback for x\/primary/ });
  });

  it('shows the private stop once main notes a turn that found the pool below the project’s level', async () => {
    const privateChat = (refused: boolean): HermesSessionInferenceResult => {
      const base = snapshot([]);
      return {
        ...base,
        resolved: {
          ...base.resolved!,
          slot: 'confidential',
          modelId: 'glmflash',
          fallbacks: [],
          privacyLocked: true,
          privacyRefused: refused,
          projectFloor: 'A',
          ...(refused
            ? {
                poolStop: {
                  modelId: 'glmflash',
                  floor: 'A' as const,
                  lowestPrecision: 'fp8' as const,
                  providers: [
                    {
                      providerId: 'privatemode',
                      name: 'Privatemode',
                      level: 'B' as const,
                      precision: null,
                      reason: 'below-level' as const,
                      levelCapReason: 'unreviewed-release' as const,
                    },
                  ],
                },
              }
            : {}),
        },
      };
    };
    getSessionInference.mockResolvedValue(privateChat(false));
    render(<Harness />);
    await waitFor(() => expect(getSessionInference).toHaveBeenCalled());
    expect(screen.queryByText('No provider you’ve added meets this project’s level A.')).toBeNull();

    // The turn found Privatemode at level B and failed; main notes it, and the chat asks again.
    getSessionInference.mockResolvedValue(privateChat(true));
    await sendTurn('first');
    expect(await screen.findByText('No provider you’ve added meets this project’s level A.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('running an update Boundary hasn’t reviewed');
  });
});
