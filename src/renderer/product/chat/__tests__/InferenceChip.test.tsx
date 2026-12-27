import '../../../__tests__/asMac';
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type {
  HermesSessionInferenceResult,
  InferenceProvenance,
  PoolServedTurn,
  ResolvedSessionInference,
  SessionInferenceMark,
  TurnWindow,
} from '../../../../shared/types/inference';
import type { InferenceChainEntry } from '../../../../shared/types/inferenceChain';
import { InferenceChip as Chip } from '../InferenceChip';
import { projectInferenceKey } from '../projectInferenceKey';
import { useSessionInference } from '../useChatInference';
import { EMPTY_RANKING, QWEN_RANKING, poolBridge, poolState } from '../../../__tests__/confidentialFixtures';
import { BO, CIRCLE_KEY, circleOffer, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';

const getStatus = vi.fn();
const probeSlotHealth = vi.fn();
const getSessionInference = vi.fn();
const setSessionInference = vi.fn();
const clearSessionInference = vi.fn();
// The status main pushes when a slot's health changes.
const pushStatus = vi.hoisted(() => ({ current: null as ((status: unknown) => void) | null }));

stubElectronAPI({
  onboarding: {
    getStatus: (...args: unknown[]) => getStatus(...args),
    probeSlotHealth: (...args: unknown[]) => probeSlotHealth(...args),
    onStatus: (cb: (status: unknown) => void) => {
      pushStatus.current = cb;
      return (): void => undefined;
    },
  },
  hermesChat: {
    getSessionInference: (...args: unknown[]) => getSessionInference(...args),
    setSessionInference: (...args: unknown[]) => setSessionInference(...args),
    clearSessionInference: (...args: unknown[]) => clearSessionInference(...args),
  },
});

const bothConfigured = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'local' as const,
  slots: {
    local: {
      configured: true,
      modelId: 'qwen3:14b',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      health: 'reachable' as const,
    },
    openrouter: {
      configured: true,
      modelId: 'anthropic/claude-sonnet-4',
      health: 'reachable' as const,
    },
  },
};

/** The chip as the thread mounts it, fed by what main resolves for the chat. */
const InferenceChip: React.FC<{
  sessionId: string | null;
  projectInferenceKey?: string | null;
  applying?: boolean;
}> = ({ sessionId, projectInferenceKey: key = null, applying }) => {
  const inference = useSessionInference({ sessionId, projectInferenceKey: key });
  return (
    <Chip
      sessionId={sessionId}
      projectInferenceKey={key}
      applying={applying}
      resolved={inference.resolved}
      marks={inference.marks}
      poolTurns={inference.poolTurns}
      refresh={inference.refresh}
    />
  );
};

/** The menu's "This chat tries, in order" rows, first to last. */
const order = () => within(screen.getByRole('list', { name: 'This chat tries, in order' })).getAllByRole('listitem');

describe('InferenceChip', () => {
  afterEach(() => {
    cleanup();
  });

  it('in a private project, disables the cloud and says why a cloud chat can’t send', async () => {
    getSessionInference.mockResolvedValue({
      success: true,
      override: { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4' },
      resolved: {
        slot: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        providerDisplayName: 'OpenRouter',
        provenance: 'chat-override',
        configured: true,
        needsRestart: false,
        privacyLocked: true,
        privacyRefused: true,
      },
      marks: [],
    });
    render(<InferenceChip sessionId="s1" />);
    const trigger = await screen.findByRole('button', { name: /not private, can’t send/ });
    fireEvent.click(trigger);
    expect(order()[0].textContent).toMatch(/anthropic\/claude-sonnet-4.*not private, can’t send.*OpenRouter/);
    // The chat's own stack can't start on the cloud here: main refuses it (ADR 0033 §4).
    fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
    expect(await screen.findByText('This project is private, so the first model must be Local.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Add model' }) as HTMLButtonElement).disabled).toBe(true);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getStatus.mockResolvedValue(bothConfigured);
    probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
    getSessionInference.mockResolvedValue({
      success: true,
      override: null,
      resolved: {
        slot: 'local',
        modelId: 'qwen3:14b',
        providerDisplayName: 'Local',
        provenance: 'app-default',
        configured: true,
        health: 'reachable',
        needsRestart: false,
      },
      marks: [],
    });
    setSessionInference.mockImplementation(async (payload: { provider: string; modelId: string }) => ({
      success: true,
      override: { provider: payload.provider, modelId: payload.modelId },
      resolved: {
        slot: payload.provider,
        modelId: payload.modelId,
        providerDisplayName: payload.provider === 'local' ? 'Local' : 'OpenRouter',
        provenance: 'chat-override',
        configured: true,
        needsRestart: true,
      },
      marks: [
        {
          id: 'm1',
          at: '2026-09-28T00:00:00.000Z',
          kind: 'switched',
          provider: payload.provider,
          modelId: payload.modelId,
        },
      ],
    }));
    clearSessionInference.mockResolvedValue({
      success: true,
      override: null,
      resolved: {
        slot: 'local',
        modelId: 'qwen3:14b',
        providerDisplayName: 'Local',
        provenance: 'app-default',
        configured: true,
        needsRestart: false,
      },
      marks: [],
    });
  });

  it('names a shared model rather than a provider, and marks it in the menu (ADR 0036)', async () => {
    getStatus.mockResolvedValue({ configured: true, encryptionAvailable: true, appDefault: null, slots: {} });
    getSessionInference.mockResolvedValue({
      success: true,
      override: null,
      resolved: {
        slot: 'peer',
        modelId: 'qwen3-8b',
        providerDisplayName: "Bo's qwen3-8b",
        provenance: 'app-default',
        configured: true,
        needsRestart: false,
      },
      marks: [],
    });
    render(<InferenceChip sessionId="s1" />);
    // Main's answer carries no Circle here, so the pill can't name the member.
    const chip = await screen.findByRole('button', { name: /Inference · qwen3-8b · A member/ });
    expect(chip.querySelector('.wb-inf-pill')?.textContent).toBe('A member');
    expect(probeSlotHealth).not.toHaveBeenCalled();
    fireEvent.click(chip);
    await screen.findByText('This chat tries, in order');
    expect(order()[0].textContent).toMatch(/^1qwen3-8b.*A member$/);
  });

  describe('with a confidential pool (ADR 0047 §8)', () => {
    const pool: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };
    const poolFirst = (fallbacks: InferenceChainEntry[] = []): HermesSessionInferenceResult => ({
      success: true,
      override: null,
      resolved: {
        slot: 'confidential',
        modelId: 'qwen',
        providerDisplayName: 'Confidential',
        provenance: 'app-default',
        configured: true,
        needsRestart: false,
        fallbacks,
      },
      marks: [],
      poolTurns: [],
      turnWindows: [],
    });
    const nearTurn: PoolServedTurn = {
      at: new Date(1_000).toISOString(),
      windowStartedAt: new Date(900).toISOString(),
      modelId: 'qwen',
      providerId: 'near',
      providerName: 'NEAR AI Cloud',
      level: 'B',
      moved: 'new-session',
      mixedProviders: false,
    };

    afterEach(() => {
      stubElectronAPI({ confidential: { getState: vi.fn(() => new Promise<never>(() => undefined)) } });
      resetIpcStoresForTests();
    });

    it('lists a chat stack that starts with a pool from the app, without probing it', async () => {
      resetIpcStoresForTests();
      stubElectronAPI({ confidential: poolBridge() });
      getSessionInference.mockResolvedValue(poolFirst([{ slot: 'local' }]));
      render(<InferenceChip sessionId="s1" />);
      // Before a turn is served the chip names the pool by its model, as the rung does.
      fireEvent.click(await screen.findByRole('button', { name: /Inference · Qwen 3\.8 27B · Confidential/ }));
      await screen.findByText('This chat tries, in order');
      expect(order().map((row) => row.textContent)).toEqual([
        expect.stringMatching(/^1Qwen 3\.8 27B.*Confidential · /),
        expect.stringMatching(/^2qwen3:14bFreeOn this Mac$/),
      ]);
      expect(probeSlotHealth).not.toHaveBeenCalled();
    });

    it('names a pool the catalog doesn’t list by its id', async () => {
      resetIpcStoresForTests();
      stubElectronAPI({ confidential: poolBridge() });
      const listed = poolFirst();
      getSessionInference.mockResolvedValue({ ...listed, resolved: { ...listed.resolved!, modelId: 'unlisted' } });
      render(<InferenceChip sessionId="s1" />);
      expect(await screen.findByRole('button', { name: /Inference · unlisted · Confidential/ })).toBeTruthy();
    });

    it('names the provider that answered the newest pool turn, with its level badge', async () => {
      resetIpcStoresForTests();
      stubElectronAPI({ confidential: poolBridge() });
      const older: PoolServedTurn = { ...nearTurn, providerId: 'prem', providerName: 'Prem', level: 'A' };
      getSessionInference.mockResolvedValue({ ...poolFirst(), poolTurns: [older, nearTurn] });
      render(<InferenceChip sessionId="s1" />);
      const chip = await screen.findByRole('button', { name: /Inference · Qwen 3\.8 27B · NEAR AI Cloud/ });
      expect(chip.querySelector('b')?.textContent).toBe('Qwen 3.8 27B · NEAR AI Cloud');
      const badge = chip.querySelector('.wb-conf-level');
      expect(badge?.textContent).toBe('B');
      expect(badge?.getAttribute('title')).toBe('Level B: Checked hardware');
    });

    it('draws the pool’s pill at the zone of the provider that answered, as the zone line does', async () => {
      resetIpcStoresForTests();
      const state = poolState();
      const premAtA = state.enabled
        ? state.providers.map((provider) => (provider.id === 'prem' ? { ...provider, level: 'A' as const } : provider))
        : [];
      stubElectronAPI({ confidential: poolBridge(poolState(premAtA)) });
      getSessionInference.mockResolvedValue(poolFirst([{ slot: 'local' }]));
      const { unmount } = render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · Qwen 3\.8 27B · Confidential · 2 providers/ }));
      await screen.findByText('This chat tries, in order');
      // Before a turn, NEAR AI at level B may serve it, so the ring is at the edge.
      const ring = () => order()[0].querySelector('.wb-inf-pill .wb-zone-ring');
      await waitFor(() => expect(ring()?.classList.contains('is-edge')).toBe(true));
      unmount();

      const premTurn: PoolServedTurn = { ...nearTurn, providerId: 'prem', providerName: 'Prem', level: 'A' };
      getSessionInference.mockResolvedValue({ ...poolFirst([{ slot: 'local' }]), poolTurns: [premTurn] });
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · Qwen 3\.8 27B · Prem/ }));
      await screen.findByText('This chat tries, in order');
      await waitFor(() => expect(ring()?.classList.contains('is-inside')).toBe(true));
      expect(order()[1].querySelector('.wb-inf-pill')?.textContent).toBe('On this Mac');
    });

    it('adds to a chat’s stack by route, with the most inward usable route chosen', async () => {
      resetIpcStoresForTests();
      stubElectronAPI({ confidential: poolBridge() });
      // A local model whose id is the catalog's makes one model with two routes.
      getStatus.mockResolvedValue({
        ...bothConfigured,
        slots: { ...bothConfigured.slots, local: { ...bothConfigured.slots.local, modelId: 'qwen' } },
      });
      getSessionInference.mockResolvedValue({
        success: true,
        override: null,
        resolved: {
          slot: 'openrouter',
          modelId: 'anthropic/claude-sonnet-4',
          providerDisplayName: 'OpenRouter',
          provenance: 'app-default',
          configured: true,
          needsRestart: false,
        },
        marks: [],
      });
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · anthropic\/claude-sonnet-4 · OpenRouter/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
      const sheet = await screen.findByRole('dialog', { name: 'Stack for this chat' });
      fireEvent.click(within(sheet).getByRole('button', { name: 'Add model' }));
      fireEvent.click(await within(sheet).findByRole('button', { name: /^Qwen 3\.8 27B/ }));
      const radios = within(await within(sheet).findByRole('radiogroup', { name: 'Route' })).getAllByRole('radio');
      expect(radios).toHaveLength(2);
      const chosen = radios.find((radio) => (radio as HTMLInputElement).checked);
      const chosenRow = chosen?.closest('label, .wb-choice-row, [class*="choice"]') ?? null;
      expect(chosenRow?.textContent).toMatch(/On this Mac.*Most private you can use/);
      fireEvent.click(within(sheet).getByRole('button', { name: 'Add to stack' }));
      await waitFor(() => {
        expect(setSessionInference).toHaveBeenCalledWith({
          sessionId: 's1',
          provider: 'openrouter',
          modelId: 'anthropic/claude-sonnet-4',
          fallbacks: [{ slot: 'local' }],
        });
      });
    });

    it('keeps the pool’s own name when the chat starts with another model', async () => {
      getSessionInference.mockResolvedValue({ ...resolvedLocal('app-default', [pool]), poolTurns: [nearTurn] });
      render(<InferenceChip sessionId="s1" />);
      const chip = await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ });
      expect(chip.querySelector('.wb-conf-level')).toBeNull();
    });

    /** Pools ranked for a private project serve only when `levelA`; ordinary chats always find a provider. */
    const privateBridge = (levelA: boolean) => ({
      ...poolBridge(),
      rank: vi.fn(({ privateProject }: { privateProject: boolean }) =>
        Promise.resolve(privateProject && !levelA ? EMPTY_RANKING : QWEN_RANKING)
      ),
    });
    const lockedWithPool = (): HermesSessionInferenceResult => ({
      ...resolvedLocal('project-default', [pool]),
      resolved: { ...resolvedLocal('project-default', [pool]).resolved!, privacyLocked: true },
    });

    it('in a private project, uses a pool a level A provider serves, as main does', async () => {
      resetIpcStoresForTests();
      const bridge = privateBridge(true);
      stubElectronAPI({ confidential: bridge });
      getSessionInference.mockResolvedValue(lockedWithPool());
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      await waitFor(() => expect(order()[1].textContent).toMatch(/Qwen 3\.8 27B.*Confidential · /));
      expect(order()[1].textContent).not.toMatch(/this project is private/);
      // Ranked as main plans a locked chat: at Pool settings' private minimum.
      expect(bridge.rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'A' });
    });

    it('in a private project that allows level B, ranks pools at the floor main plans with', async () => {
      resetIpcStoresForTests();
      const bridge = {
        ...poolBridge(),
        rank: vi.fn(({ privateProject, projectFloor }: { privateProject: boolean; projectFloor?: string }) =>
          Promise.resolve(privateProject && projectFloor !== 'B' ? EMPTY_RANKING : QWEN_RANKING)
        ),
      };
      stubElectronAPI({ confidential: bridge });
      const locked = lockedWithPool();
      getSessionInference.mockResolvedValue({ ...locked, resolved: { ...locked.resolved!, projectFloor: 'B' } });
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      await waitFor(() => expect(order()[1].textContent).toMatch(/Qwen 3\.8 27B.*Confidential · /));
      expect(order()[1].textContent).not.toMatch(/this project is private/);
      expect(bridge.rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'B' });
    });

    it('asks main again after Don’t allow, so the chip stops using a level B-only pool', async () => {
      resetIpcStoresForTests();
      const bridge = {
        ...poolBridge(),
        rank: vi.fn(({ privateProject, projectFloor }: { privateProject: boolean; projectFloor?: string }) =>
          Promise.resolve(privateProject && projectFloor !== 'B' ? EMPTY_RANKING : QWEN_RANKING)
        ),
      };
      stubElectronAPI({ confidential: bridge });
      const locked = lockedWithPool();
      const project = {
        id: 'p1',
        name: 'Job Search',
        hostPath: '/tmp/job',
        containerPath: '/opt/projects/job',
        slug: 'job',
        kind: 'host-folder' as const,
        inference: { mode: 'inherit' as const, privacyLocalOnly: true, allowConfidentialLevelB: true },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      getSessionInference.mockResolvedValue({ ...locked, resolved: { ...locked.resolved!, projectFloor: 'B' } });
      const { rerender } = render(<InferenceChip sessionId="s1" projectInferenceKey={projectInferenceKey(project)} />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      await waitFor(() => expect(order()[1].textContent).toMatch(/Qwen 3\.8 27B.*Confidential · /));
      expect(order()[1].textContent).not.toMatch(/this project is private/);

      // Don’t allow patches only the field: main now plans at A.
      getSessionInference.mockResolvedValue({ ...locked, resolved: { ...locked.resolved!, projectFloor: 'A' } });
      const asked = getSessionInference.mock.calls.length;
      rerender(
        <InferenceChip
          sessionId="s1"
          projectInferenceKey={projectInferenceKey({
            ...project,
            inference: { ...project.inference, allowConfidentialLevelB: false },
          })}
        />
      );
      await waitFor(() => expect(getSessionInference.mock.calls.length).toBeGreaterThan(asked));
      await waitFor(() => expect(order()[1].textContent).toMatch(/not used · this project is private/));
      expect(bridge.rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'A' });
    });

    it('in a private project, puts a pool only level B providers serve past the private cut', async () => {
      resetIpcStoresForTests();
      stubElectronAPI({ confidential: privateBridge(false) });
      getSessionInference.mockResolvedValue(lockedWithPool());
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      await waitFor(() => expect(order()[1].textContent).toMatch(/Qwen 3\.8 27B.*Confidential · /));
      expect(order()[1].textContent).toMatch(/not used · this project is private/);
    });

    it('says a pool fallback is skipped only when no provider can serve it', async () => {
      getSessionInference.mockResolvedValue(resolvedLocal('app-default', [pool]));
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      // Pools are off here, so nobody serves it.
      await waitFor(() => expect(order()[1].textContent).toMatch(/qwen.*No added provider serves this model now, skipped/));
      cleanup();

      resetIpcStoresForTests();
      stubElectronAPI({ confidential: poolBridge() });
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      await waitFor(() => expect(order()[1].textContent).toMatch(/Qwen 3\.8 27B.*Confidential · /));
      expect(order()[1].textContent).not.toMatch(/skipped/);
      cleanup();

      resetIpcStoresForTests();
      stubElectronAPI({ confidential: poolBridge(poolState([])) });
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      await waitFor(() => expect(order()[1].textContent).toMatch(/No confidential providers added yet, skipped/));
    });
  });

  describe('when a fallback answered', () => {
    const peer = { circleId: 'c1', providerId: 'p1' };
    const sharedMark: SessionInferenceMark = {
      id: 'f1',
      at: '2026-10-31T10:00:00.000Z',
      kind: 'fell-back',
      provider: 'peer',
      modelId: 'qwen3-8b',
      sharedBy: { person: 'Bo', circle: 'Friends' },
    };
    const onOpenRouter = (
      marks: SessionInferenceMark[],
      extra: Partial<ResolvedSessionInference> = {}
    ): HermesSessionInferenceResult => ({
      success: true,
      override: null,
      resolved: {
        slot: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        providerDisplayName: 'OpenRouter',
        provenance: 'app-default',
        configured: true,
        needsRestart: false,
        fallbacks: [{ slot: 'peer', modelId: 'qwen3-8b', peer }],
        ...extra,
      },
      marks,
      poolTurns: [],
      turnWindows: [],
    });

    it('names the shared model with a marker and keeps the primary in the menu', async () => {
      getSessionInference.mockResolvedValue(onOpenRouter([sharedMark]));
      render(<InferenceChip sessionId="s1" />);
      const chip = await screen.findByRole('button', {
        name: 'Inference · qwen3-8b · A member · fallback for anthropic/claude-sonnet-4',
      });
      expect(chip.querySelector('b')?.textContent).toBe('qwen3-8b');
      expect(chip.querySelector('.wb-inf-pill-label')?.textContent).toBe('A member');
      expect(chip.querySelector('.wb-chip-note')?.textContent).toBe('fallback');
      fireEvent.click(chip);
      expect(await screen.findByText('Answering now')).toBeTruthy();
      expect(order().map((row) => row.textContent)).toEqual([
        expect.stringMatching(/^1anthropic\/claude-sonnet-4.*OpenRouter$/),
        expect.stringMatching(/^2qwen3-8b.*A member$/),
      ]);
    });

    it('returns to the primary when a refresh finds it answered again', async () => {
      getSessionInference.mockResolvedValue(onOpenRouter([sharedMark]));
      render(<InferenceChip sessionId="s1" />);
      const before = await screen.findByRole('button', { name: /qwen3-8b · A member · fallback/ });
      getSessionInference.mockResolvedValue(
        onOpenRouter([
          sharedMark,
          { ...sharedMark, id: 'r1', kind: 'recovered', provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4' },
        ])
      );
      // Opening the menu asks main again.
      fireEvent.click(before);
      const chip = await screen.findByRole('button', { name: /Inference · anthropic\/claude-sonnet-4 · OpenRouter/ });
      expect(chip.textContent).toBe('anthropic/claude-sonnet-4OpenRouter');
    });

    it('shows a provider fallback under a shared model that is the app default', async () => {
      getSessionInference.mockResolvedValue({
        success: true,
        override: null,
        resolved: {
          slot: 'peer',
          peer,
          modelId: 'qwen3-8b',
          providerDisplayName: "Bo's qwen3-8b",
          provenance: 'app-default',
          configured: true,
          needsRestart: false,
          fallbacks: [{ slot: 'openrouter' }],
        },
        marks: [{ ...sharedMark, provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', sharedBy: undefined }],
      });
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(
        await screen.findByRole('button', { name: /anthropic\/claude-sonnet-4 · OpenRouter · fallback for qwen3-8b/ })
      );
      await screen.findByText('This chat tries, in order');
      expect(order()[0].textContent).toMatch(/^1qwen3-8b.*A member$/);
      expect(order()[1].textContent).toMatch(/^2anthropic\/claude-sonnet-4.*OpenRouter$/);
    });

    it('keeps a private fallback in a private project, and never names a cloud one there', async () => {
      const locked: Partial<ResolvedSessionInference> = { privacyLocked: true, slot: 'local', modelId: 'qwen3:14b', providerDisplayName: 'Local', health: 'reachable' };
      getSessionInference.mockResolvedValue(onOpenRouter([sharedMark], locked));
      const { unmount } = render(<InferenceChip sessionId="s1" />);
      await screen.findByRole('button', { name: /qwen3-8b · A member · fallback for qwen3:14b/ });
      unmount();
      getSessionInference.mockResolvedValue(
        onOpenRouter([{ ...sharedMark, provider: 'openrouter', modelId: 'x/y', sharedBy: undefined }], {
          ...locked,
          fallbacks: [{ slot: 'openrouter' }],
        })
      );
      render(<InferenceChip sessionId="s1" />);
      expect(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ })).toBeTruthy();
    });

    it('ignores a mark for a model the chain no longer lists, or that is now the primary', async () => {
      getSessionInference.mockResolvedValue(onOpenRouter([sharedMark], { fallbacks: [] }));
      const { unmount } = render(<InferenceChip sessionId="s1" />);
      await screen.findByRole('button', { name: /Inference · anthropic\/claude-sonnet-4 · OpenRouter/ });
      unmount();
      getSessionInference.mockResolvedValue(
        onOpenRouter([sharedMark], { slot: 'peer', peer, modelId: 'qwen3-8b', providerDisplayName: "Bo's qwen3-8b" })
      );
      render(<InferenceChip sessionId="s1" />);
      const chip = await screen.findByRole('button', { name: /Inference · qwen3-8b · A member/ });
      expect(chip.querySelector('b')?.textContent).toBe('qwen3-8b');
      expect(chip.querySelector('.wb-chip-note')).toBeNull();
    });

    it('lets a restart say so instead of the last fallback', async () => {
      getSessionInference.mockResolvedValue(onOpenRouter([sharedMark]));
      render(<InferenceChip sessionId="s1" applying />);
      expect(await screen.findByRole('button', { name: /anthropic\/claude-sonnet-4 · OpenRouter · applying…/ })).toBeTruthy();
    });
  });

  it('says OpenRouter is unreachable before a send, from the slot health main pushes', async () => {
    getSessionInference.mockResolvedValue({
      success: true,
      override: null,
      resolved: {
        slot: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        providerDisplayName: 'OpenRouter',
        provenance: 'app-default',
        configured: true,
        needsRestart: false,
      },
      marks: [],
    });
    render(<InferenceChip sessionId="s1" />);
    const chip = await screen.findByRole('button', { name: /anthropic\/claude-sonnet-4 · OpenRouter/ });
    expect(chip.textContent).not.toContain('unreachable');
    await act(async () =>
      pushStatus.current?.({
        ...bothConfigured,
        slots: { ...bothConfigured.slots, openrouter: { ...bothConfigured.slots.openrouter, health: 'unreachable' } },
      })
    );
    expect(chip.textContent).toContain('unreachable');
    fireEvent.click(chip);
    await screen.findByText('This chat tries, in order');
    expect(order()[0].textContent).toMatch(/anthropic\/claude-sonnet-4.*unreachable.*OpenRouter/);
    await act(async () => pushStatus.current?.(bothConfigured));
  });

  it('leaves the app default unlabelled and lists the stack it inherits', async () => {
    render(<InferenceChip sessionId="s1" />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Inference · qwen3:14b · On this Mac/ })).toBeTruthy();
    });
    expect(screen.queryByText('from app default')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    expect(order().map((row) => row.textContent)).toEqual(['1qwen3:14bFreeOn this Mac']);
    expect(screen.getByText('From the Chat stack')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit stack' })).toBeTruthy();
    // Only a chat with its own stack can go back to the one it inherits.
    expect(screen.queryByRole('button', { name: /^Back to/ })).toBeNull();
  });

  function resolvedLocal(
    provenance: InferenceProvenance,
    fallbacks: InferenceChainEntry[]
  ): HermesSessionInferenceResult {
    return {
      success: true,
      override: provenance === 'chat-override' ? { provider: 'local', modelId: 'qwen3:14b', fallbacks } : null,
      resolved: {
        slot: 'local',
        modelId: 'qwen3:14b',
        providerDisplayName: 'Local',
        provenance,
        configured: true,
        health: 'reachable',
        needsRestart: false,
        fallbacks,
      },
      marks: [],
      poolTurns: [],
      turnWindows: [],
    };
  }

  it("lists the supplying level's fallbacks in order, and says where the stack comes from", async () => {
    getSessionInference.mockResolvedValue(resolvedLocal('project-default', [{ slot: 'openrouter' }]));
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    expect(order().map((row) => row.textContent)).toEqual([
      '1qwen3:14bFreeOn this Mac',
      '2anthropic/claude-sonnet-4Context not knownOpenRouter',
    ]);
    expect(screen.getByText('From this project’s stack')).toBeTruthy();
  });

  it('says a fallback that is no longer connected is skipped', async () => {
    getStatus.mockResolvedValue({
      ...bothConfigured,
      slots: { ...bothConfigured.slots, openrouter: { configured: false } },
    });
    getSessionInference.mockResolvedValue(resolvedLocal('chat-override', [{ slot: 'openrouter' }]));
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    await waitFor(() => expect(order()[1].textContent).toMatch(/Not connected, skipped.*OpenRouter$/));
    expect(screen.getByText('This chat’s own stack')).toBeTruthy();
  });

  it.each([
    ['unreachable', 'Not answering, skipped'],
    ['unauthorized', 'Needs signing in again, skipped'],
  ])('says why a fallback whose provider is %s is skipped', async (health, reason) => {
    getStatus.mockResolvedValue({
      ...bothConfigured,
      slots: { ...bothConfigured.slots, openrouter: { ...bothConfigured.slots.openrouter, health } },
    });
    getSessionInference.mockResolvedValue(resolvedLocal('app-default', [{ slot: 'openrouter' }]));
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    await waitFor(() => expect(order()[1].textContent).toContain(reason));
  });

  it.each([
    ['is offline', { offer: { online: false }, trusted: true }, 'Bo is offline, skipped'],
    ['stopped sharing', { offer: { available: false }, trusted: true }, 'Bo isn’t sharing now, skipped'],
    ['no longer shares the model', { offer: { models: [] }, trusted: true }, 'Bo no longer shares it, skipped'],
    ['isn’t trusted', { offer: {}, trusted: false }, 'You haven’t trusted Bo, skipped'],
    ['is in a Circle the user left', { offer: null, trusted: true }, 'You left that Circle, skipped'],
  ])('names the member when the one sharing a fallback %s', async (_case, { offer, trusted }, reason) => {
    const circles = offer
      ? [circleSnapshot({ offers: [circleOffer({ models: [{ id: 'qwen3-8b', tools: true }], ...offer })] })]
      : [];
    const state = runningCircles({ circles, providers: { [BO]: { private: false, trusted } } });
    stubElectronAPI({ circles: { getState: vi.fn().mockResolvedValue(state), onState: () => () => {} } });
    const shared: InferenceChainEntry = {
      slot: 'peer',
      modelId: 'qwen3-8b',
      peer: { circleId: CIRCLE_KEY, providerId: BO },
    };
    getSessionInference.mockResolvedValue(resolvedLocal('app-default', [shared]));
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    await waitFor(() => expect(order()[1].textContent).toContain(reason));
  });

  it.each(['starting', 'stopped', 'failed'] as const)(
    'says Circles aren’t connected, not that the user left, while Circles is %s',
    async (status) => {
      const state = runningCircles({ status, circles: [] });
      stubElectronAPI({ circles: { getState: vi.fn().mockResolvedValue(state), onState: () => () => {} } });
      const shared: InferenceChainEntry = {
        slot: 'peer',
        modelId: 'qwen3-8b',
        peer: { circleId: CIRCLE_KEY, providerId: BO },
      };
      getSessionInference.mockResolvedValue(resolvedLocal('app-default', [shared]));
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      await waitFor(() => expect(order()[1].textContent).toContain('Circles aren’t connected, skipped'));
      expect(order()[1].textContent).not.toContain('You left that Circle');
    }
  );

  it("Edit stack saves this chat's own stack with the current model first (ADR 0033 §1)", async () => {
    getSessionInference.mockResolvedValue(resolvedLocal('app-default', []));
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stack for this chat' });
    // Adding picks a model, then its route, as the Models tab does (inference stack spec decision 14).
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add model' }));
    fireEvent.click(within(sheet).getByRole('button', { name: /^anthropic\/claude-sonnet-4/ }));
    expect(within(sheet).getByText('Available through')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add to stack' }));
    await waitFor(() => {
      expect(setSessionInference).toHaveBeenCalledWith({
        sessionId: 's1',
        provider: 'local',
        modelId: 'qwen3:14b',
        fallbacks: [{ slot: 'openrouter' }],
      });
    });
    expect(await within(sheet).findByText('Saved. It applies to your next message.')).toBeTruthy();

    // Moving the cloud up makes it first: the chat switches provider and keeps Local after it.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Move anthropic/claude-sonnet-4 up' }));
    await waitFor(() => {
      expect(setSessionInference).toHaveBeenLastCalledWith({
        sessionId: 's1',
        provider: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        fallbacks: [{ slot: 'local', modelId: 'qwen3:14b' }],
      });
    });
  });

  describe('a catalog provider (ADR 0074)', () => {
    const withCatalog = (health: 'reachable' | 'unreachable' = 'reachable') => ({
      ...bothConfigured,
      slots: {
        ...bothConfigured.slots,
        'provider:huggingface': { configured: true, modelId: 'Qwen/Qwen3-8B', health },
      },
    });
    const catalogResolved: HermesSessionInferenceResult = {
      success: true,
      override: null,
      resolved: {
        slot: 'provider:huggingface',
        modelId: 'Qwen/Qwen3-8B',
        providerDisplayName: 'Hugging Face',
        provenance: 'app-default',
        configured: true,
        needsRestart: false,
      },
      marks: [],
      poolTurns: [],
      turnWindows: [],
    };

    it('reads the chip’s health from that slot’s status', async () => {
      getStatus.mockResolvedValue(withCatalog());
      getSessionInference.mockResolvedValue(catalogResolved);
      render(<InferenceChip sessionId="s1" />);
      const chip = await screen.findByRole('button', { name: /Qwen\/Qwen3-8B · Hugging Face/ });
      expect(chip.textContent).not.toContain('unreachable');
      await act(async () => pushStatus.current?.(withCatalog('unreachable')));
      expect(chip.textContent).toContain('unreachable');
      await act(async () => pushStatus.current?.(bothConfigured));
    });

    it('saves a chat stack that starts with it', async () => {
      getStatus.mockResolvedValue(withCatalog());
      getSessionInference.mockResolvedValue(resolvedLocal('chat-override', [{ slot: 'provider:huggingface' }]));
      render(<InferenceChip sessionId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
      const sheet = await screen.findByRole('dialog', { name: 'Stack for this chat' });
      fireEvent.click(await within(sheet).findByRole('button', { name: 'Move Qwen/Qwen3-8B up' }));
      await waitFor(() => {
        expect(setSessionInference).toHaveBeenLastCalledWith({
          sessionId: 's1',
          provider: 'provider:huggingface',
          modelId: 'Qwen/Qwen3-8B',
          fallbacks: [{ slot: 'local', modelId: 'qwen3:14b' }],
        });
      });
    });
  });

  it('keeps the list as it was and says why when main refuses the stack', async () => {
    getSessionInference.mockResolvedValue(resolvedLocal('chat-override', [{ slot: 'openrouter' }]));
    setSessionInference.mockResolvedValue({ success: false, override: null, resolved: null, marks: [], error: 'That provider is not connected.' });
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stack for this chat' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Move qwen3:14b down' }));
    expect(await within(sheet).findByText('That provider is not connected.')).toBeTruthy();
    const rungs = within(within(sheet).getByRole('list', { name: 'Model stack, first to last' })).getAllByRole('listitem');
    expect(rungs[0].querySelector('.wb-inf-open b')?.textContent).toBe('qwen3:14b');
  });

  it('lets a shared model follow a provider in the chat’s stack, but not come first', async () => {
    const peer = { circleId: 'c1', providerId: 'p1' };
    getSessionInference.mockResolvedValue({
      ...resolvedLocal('app-default', []),
      resolved: {
        slot: 'peer',
        peer,
        modelId: 'qwen3-8b',
        providerDisplayName: "Bo's qwen3-8b",
        provenance: 'app-default',
        configured: true,
        needsRestart: false,
        fallbacks: [{ slot: 'local' }],
      },
    });
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3-8b · A member/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stack for this chat' });
    expect(within(sheet).getByText(/A shared model can follow Local or a cloud provider here, but can’t come first/)).toBeTruthy();
    expect((within(sheet).getByRole('button', { name: /^Move .*qwen3-8b up$/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Move qwen3:14b up' }));
    await waitFor(() => {
      expect(setSessionInference).toHaveBeenCalledWith({
        sessionId: 's1',
        provider: 'local',
        modelId: 'qwen3:14b',
        fallbacks: [{ slot: 'peer', modelId: 'qwen3-8b', peer }],
      });
    });
  });

  it('says why a shared model behind a provider can’t move up in the chat’s stack', async () => {
    const peer = { circleId: 'c1', providerId: 'p1' };
    getSessionInference.mockResolvedValue(
      resolvedLocal('app-default', [{ slot: 'peer', modelId: 'qwen3-8b', peer }])
    );
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stack for this chat' });
    const up = within(sheet).getByRole('button', { name: /^Move .*qwen3-8b up$/ }) as HTMLButtonElement;
    expect(up.disabled).toBe(true);
    expect(up.title).toMatch(/can’t come first/);
    // Moving Local down is the same order, so it's refused for the same reason, shown once.
    const down = within(sheet).getByRole('button', { name: 'Move qwen3:14b down' }) as HTMLButtonElement;
    expect(down.disabled).toBe(true);
    expect(within(sheet).getAllByText(/put it first in Inference, then go back to the Chat stack here/)).toHaveLength(1);
  });

  it('goes back to the Chat stack from a chat with its own', async () => {
    getSessionInference.mockResolvedValue(resolvedLocal('chat-override', []));
    render(<InferenceChip sessionId="s1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to Chat stack' }));
    await waitFor(() => {
      expect(clearSessionInference).toHaveBeenCalledWith({ sessionId: 's1' });
    });
  });

  it('names the project’s stack as the one to go back to in a pinned project', async () => {
    getSessionInference.mockResolvedValue(resolvedLocal('chat-override', []));
    render(<InferenceChip sessionId="s1" projectInferenceKey="p1:local:qwen3:14b:false" />);
    fireEvent.click(await screen.findByRole('button', { name: /Inference · qwen3:14b · On this Mac/ }));
    expect(screen.getByRole('button', { name: 'Back to project stack' })).toBeTruthy();
  });

  it('shows from project default provenance', async () => {
    getSessionInference.mockResolvedValue({
      success: true,
      override: null,
      resolved: {
        slot: 'local',
        modelId: 'qwen3:14b',
        providerDisplayName: 'Local',
        provenance: 'project-default',
        configured: true,
        health: 'reachable',
        needsRestart: false,
      },
      marks: [],
    });
    render(<InferenceChip sessionId="s1" projectInferenceKey="p1:local:qwen3:14b" />);
    await waitFor(() => {
      expect(screen.getByText('from project default')).toBeTruthy();
    });
  });

  it('with no session yet, shows what main resolves for a new chat, project pin included', async () => {
    getSessionInference.mockResolvedValue({
      success: false,
      override: null,
      resolved: {
        slot: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        providerDisplayName: 'OpenRouter',
        provenance: 'project-default',
        configured: true,
        needsRestart: false,
      },
      marks: [],
      error: 'Missing session.',
    });
    render(<InferenceChip sessionId={null} />);
    expect(await screen.findByRole('button', { name: /Inference · anthropic\/claude-sonnet-4 · OpenRouter/ })).toBeTruthy();
    expect(getSessionInference).toHaveBeenCalledWith({ sessionId: '' });
    expect(probeSlotHealth).not.toHaveBeenCalled();
  });

  it('drops a slow answer for the chat it has left', async () => {
    let answerS1!: (value: unknown) => void;
    getSessionInference.mockImplementation(({ sessionId }: { sessionId: string }) =>
      sessionId === 's1'
        ? new Promise((resolve) => (answerS1 = resolve))
        : Promise.resolve({
            success: true,
            override: null,
            resolved: {
              slot: 'openrouter',
              modelId: 'anthropic/claude-sonnet-4',
              providerDisplayName: 'OpenRouter',
              provenance: 'chat-override',
              configured: true,
              needsRestart: false,
            },
            marks: [],
          })
    );
    const { rerender } = render(<InferenceChip sessionId="s1" />);
    rerender(<InferenceChip sessionId="s2" />);
    await screen.findByRole('button', { name: /Inference · anthropic\/claude-sonnet-4 · OpenRouter/ });
    await act(async () =>
      answerS1({
        success: true,
        override: null,
        resolved: {
          slot: 'local',
          modelId: 'qwen3:14b',
          providerDisplayName: 'Local',
          provenance: 'app-default',
          configured: true,
          health: 'unreachable',
          needsRestart: false,
        },
        marks: [],
      })
    );
    expect(screen.getByRole('button', { name: /Inference · anthropic\/claude-sonnet-4 · OpenRouter/ })).toBeTruthy();
  });

  describe('useSessionInference', () => {
    it('falls back to no provider when main does not answer', async () => {
      getSessionInference.mockRejectedValue(new Error('ipc closed'));
      render(<InferenceChip sessionId="s1" />);
      expect(await screen.findByRole('button', { name: /Inference · No provider/ })).toBeTruthy();
    });

    it('clears what it had when a later answer fails', async () => {
      const { result } = renderHook(() => useSessionInference({ sessionId: 's1' }));
      await waitFor(() => expect(result.current.resolved).toEqual(expect.objectContaining({ slot: 'local' })));
      getSessionInference.mockRejectedValue(new Error('ipc closed'));
      await act(() => result.current.refresh());
      expect(result.current.resolved).toBeNull();
      expect(result.current.marks).toEqual([]);
      expect(result.current.poolTurns).toEqual([]);
    });

    it('takes the probed health without asking main again, and re-resolves on refresh', async () => {
      probeSlotHealth.mockResolvedValue({ success: false, health: 'unreachable' });
      const { result } = renderHook(() => useSessionInference({ sessionId: 's1' }));
      await waitFor(() => expect(result.current.resolved).toEqual(expect.objectContaining({ health: 'unreachable' })));
      expect(getSessionInference).toHaveBeenCalledTimes(1);
      await act(() => result.current.refresh());
      expect(getSessionInference).toHaveBeenCalledTimes(2);
    });

    it('re-resolves when the project pin changes', async () => {
      const { rerender } = renderHook(({ key }) => useSessionInference({ sessionId: 's1', projectInferenceKey: key }), {
        initialProps: { key: 'p1:local:qwen3:14b:false:false' },
      });
      await waitFor(() => expect(getSessionInference).toHaveBeenCalledTimes(1));
      rerender({ key: 'p1:local:qwen3:14b:true:false' });
      await waitFor(() => expect(getSessionInference).toHaveBeenCalledTimes(2));
    });

    it('passes on the turns a pool answered and when each turn ran', async () => {
      const turn: PoolServedTurn = {
        at: new Date(1_000).toISOString(),
        windowStartedAt: new Date(900).toISOString(),
        modelId: 'qwen',
        providerId: 'near',
        providerName: 'NEAR AI Cloud',
        level: 'B',
        moved: null,
        mixedProviders: false,
      };
      const windows: TurnWindow[] = [{ startedAt: new Date(900).toISOString(), endedAt: null }];
      getSessionInference.mockResolvedValue({ success: true, override: null, resolved: null, marks: [], poolTurns: [turn], turnWindows: windows });
      const { result } = renderHook(() => useSessionInference({ sessionId: 's1' }));
      await waitFor(() => expect(result.current.poolTurns).toEqual([turn]));
      expect(result.current.turnWindows).toEqual(windows);
    });

    it('takes the local health main pushes, so a chat on Local learns it went unreachable', async () => {
      const { result } = renderHook(() => useSessionInference({ sessionId: 's1' }));
      await waitFor(() => expect(result.current.resolved).toEqual(expect.objectContaining({ health: 'reachable' })));

      await act(async () =>
        pushStatus.current?.({
          ...bothConfigured,
          slots: { ...bothConfigured.slots, local: { ...bothConfigured.slots.local, health: 'unreachable' } },
        })
      );
      expect(result.current.resolved).toEqual(expect.objectContaining({ slot: 'local', health: 'unreachable' }));
      expect(getSessionInference).toHaveBeenCalledTimes(1);
    });
  });
});
