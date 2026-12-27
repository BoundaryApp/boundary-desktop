import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { createLifecycleSnapshot, seedServiceProgress } from '../../../shared/assistantStackLifecycle';
import type { ProductDestination } from '../destinations';
import { ProductApp, READY_HOLD_MS, reportScreenName } from '../ProductApp';
import { LEFT_PANEL_STORAGE_KEY, resetLeftPanelPrefForTests } from '../chat/leftPanelPref';

const useSetup = vi.fn();
const useAssistantStackLifecycle = vi.fn();

vi.mock('../../setup/SetupContext', () => ({
  useSetup: () => useSetup(),
}));

// The fixtures give the stack status beside the setup fields; the app reads it from the stack store.
vi.mock('../assistantStack', () => ({
  useAssistantStackLifecycle: () => useAssistantStackLifecycle(),
  useAssistantStackStatus: () =>
    (useSetup() as { assistantStackStatus?: unknown } | undefined)?.assistantStackStatus ?? null,
}));

vi.mock('../../setup/SetupFlowShell', () => ({
  SetupFlowShell: () => <div>setup-flow</div>,
}));

vi.mock('../ProductReadyShell', () => ({
  ProductReadyShell: () => <div>chat-workbench</div>,
}));

vi.mock('../AssistantStackStartingScreen', () => ({
  AssistantStackStartingScreen: () => <div>starting-screen</div>,
}));

vi.mock('../AssistantStackQuitOverlay', async () => {
  const ReactActual = await import('react');
  return {
    AssistantStackQuitOverlay: ({
      lifecycle,
    }: {
      lifecycle: { phase: string };
    }) =>
      lifecycle.phase === 'stopping' || lifecycle.phase === 'stopped'
        ? ReactActual.createElement('div', null, 'quit-overlay')
        : null,
  };
});

vi.mock('../StackLocationLayer', () => ({
  StackLocationLayer: ({ choice, onClose }: { choice?: string; onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      location-layer {choice ?? 'stored'}
    </button>
  ),
}));

describe('ProductApp gating', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows setup flow when setup is incomplete', async () => {
    useSetup.mockReturnValue({
      allComplete: false,
      assistantStackStatus: null,
    });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('idle'));

    render(<ProductApp />);
    expect(screen.getByText('setup-flow')).toBeTruthy();
  });

  it('marks a new install so the chat opens as one column, and leaves an existing one pinned', () => {
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('idle'));
    try {
      useSetup.mockReturnValue({ allComplete: true, assistantStackStatus: { setupComplete: true, ready: true } });
      const existing = render(<ProductApp />);
      expect(window.localStorage.getItem(LEFT_PANEL_STORAGE_KEY)).toBeNull();
      existing.unmount();

      useSetup.mockReturnValue({ allComplete: false, assistantStackStatus: { setupComplete: false, ready: false } });
      render(<ProductApp />);
      expect(window.localStorage.getItem(LEFT_PANEL_STORAGE_KEY)).toBe('hidden');
    } finally {
      window.localStorage.removeItem(LEFT_PANEL_STORAGE_KEY);
      resetLeftPanelPrefForTests();
    }
  });

  it('shows starting screen when lifecycle is starting', async () => {
    useSetup.mockReturnValue({
      allComplete: true,
      assistantStackStatus: {
        setupComplete: true,
        ready: false,
      },
    });
    useAssistantStackLifecycle.mockReturnValue(
      createLifecycleSnapshot('starting', {
        services: seedServiceProgress(['n8n', 'lightrag'], { state: 'working', phase: 'starting', statusText: 'Starting…', progress: 0.5 }),
      })
    );

    render(<ProductApp />);
    expect(screen.getByText('starting-screen')).toBeTruthy();
    expect(screen.queryByText('chat-workbench')).toBeNull();
  });

  it('shows chat workbench when ready', async () => {
    useSetup.mockReturnValue({
      allComplete: true,
      assistantStackStatus: {
        setupComplete: true,
        ready: true,
      },
    });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('ready'));

    render(<ProductApp />);
    expect(screen.getByText('chat-workbench')).toBeTruthy();
  });

  it('holds the start-up screen briefly once the stack is ready', async () => {
    vi.useFakeTimers();
    useSetup.mockReturnValue({
      allComplete: true,
      assistantStackStatus: { setupComplete: true, ready: false },
    });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('starting'));

    const { rerender } = render(<ProductApp />);
    expect(screen.getByText('starting-screen')).toBeTruthy();

    useSetup.mockReturnValue({
      allComplete: true,
      assistantStackStatus: { setupComplete: true, ready: true },
    });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('ready'));
    rerender(<ProductApp />);
    expect(screen.getByText('starting-screen')).toBeTruthy();
    expect(screen.queryByText('chat-workbench')).toBeNull();

    act(() => vi.advanceTimersByTime(READY_HOLD_MS));
    expect(screen.getByText('chat-workbench')).toBeTruthy();
    vi.useRealTimers();
  });

  it('shows quit overlay while stopping', async () => {
    useSetup.mockReturnValue({
      allComplete: true,
      assistantStackStatus: {
        setupComplete: true,
        ready: true,
      },
    });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('stopping'));

    render(<ProductApp />);
    expect(screen.getByText('quit-overlay')).toBeTruthy();
    expect(screen.getByText('chat-workbench')).toBeTruthy();
  });

  it('keeps the start-up screen up while folders from setup become projects, then opens chat', async () => {
    let finish: () => void = () => undefined;
    const applyFirstRunFolders = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          finish = () => resolve(null);
        })
    );
    const pending = {
      allComplete: true,
      assistantStackStatus: { setupComplete: true, ready: true },
      setupProgress: {
        completedBeforeOptionalSteps: false,
        hadProjectsBeforeOptionalSteps: false,
        outcomes: { folders: 'done' },
        pendingFolders: [{ kind: 'host-folder', hostPath: '/Users/ada/notes' }],
      },
      applyFirstRunFolders,
    };
    useSetup.mockReturnValue(pending);
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('ready'));

    const { rerender } = render(<ProductApp />);
    expect(screen.getByText('starting-screen')).toBeTruthy();
    expect(applyFirstRunFolders).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    useSetup.mockReturnValue({
      ...pending,
      setupProgress: { ...pending.setupProgress, pendingFolders: [] },
    });
    rerender(<ProductApp />);
    expect(screen.getByText('chat-workbench')).toBeTruthy();
    expect(applyFirstRunFolders).toHaveBeenCalledTimes(1);
  });

  it('waits for the stack before creating projects from setup', async () => {
    const applyFirstRunFolders = vi.fn().mockResolvedValue(null);
    useSetup.mockReturnValue({
      allComplete: true,
      assistantStackStatus: { setupComplete: true, ready: false },
      setupProgress: {
        completedBeforeOptionalSteps: false,
        hadProjectsBeforeOptionalSteps: false,
        outcomes: { folders: 'done' },
        pendingFolders: [{ kind: 'empty', name: 'Trip planning' }],
      },
      applyFirstRunFolders,
    });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('starting'));

    render(<ProductApp />);
    expect(screen.getByText('starting-screen')).toBeTruthy();
    expect(applyFirstRunFolders).not.toHaveBeenCalled();
  });

  it('opens the stack location over the start-up screen and closes it', async () => {
    useSetup.mockReturnValue({ allComplete: true, assistantStackStatus: { setupComplete: true, ready: false } });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('error', { error: 'x', errorKind: 'remote' }));
    const { ProductApp } = await import('../ProductApp');
    const { openStackLocationLayer } = await import('../stackLocationLayerEvents');
    render(<ProductApp />);
    expect(screen.getByText('starting-screen')).toBeTruthy();
    act(() => openStackLocationLayer({ choice: 'ssh' }));
    const layer = screen.getByRole('button', { name: 'location-layer ssh' });
    expect(screen.getByText('starting-screen').closest('[inert]')).toBeTruthy();
    act(() => layer.click());
    expect(screen.queryByRole('button', { name: /location-layer/ })).toBeNull();
  });
});

type PublicDestination = Exclude<ProductDestination, `experiment:${string}`>;

// A Record over the union, so adding a public destination fails type-check until it is listed here.
const PUBLIC_DESTINATIONS: Record<PublicDestination, true> = {
  chat: true,
  circles: true,
  inference: true,
  services: true,
  resources: true,
  'whats-new': true,
  settings: true,
};

describe('reportScreenName', () => {
  it('names every public destination', () => {
    for (const id of Object.keys(PUBLIC_DESTINATIONS)) {
      expect(reportScreenName(`ready:${id}`), id).not.toBe('Other');
    }
  });

  it('keeps the existing names', () => {
    expect(reportScreenName('setup')).toBe('Setup');
    expect(reportScreenName('starting')).toBe('Start-up');
    expect(reportScreenName('ready:chat')).toBe('Chat');
    expect(reportScreenName('ready:circles')).toBe('Circles');
    expect(reportScreenName('ready:inference')).toBe('Inference');
    expect(reportScreenName('ready:services')).toBe('Services');
    expect(reportScreenName('ready:resources')).toBe('Resources');
    expect(reportScreenName('ready:whats-new')).toBe('What’s new');
    expect(reportScreenName('ready:settings')).toBe('Settings');
  });

  it('reads "Other" for experiments', () => {
    expect(reportScreenName('ready:experiment:demo')).toBe('Other');
  });
});

// Every screen is mocked here, so only the app itself can be following the window.
describe('ProductApp while Boundary’s window is hidden (ADR 0058, Consequences)', () => {
  const pageIsPaused = () => document.body.classList.contains('wb-window-hidden');

  afterEach(() => {
    document.body.classList.remove('wb-window-hidden');
  });

  it('pauses the page’s animations with no experiment drawn, and renders nothing again for it', () => {
    let send: (shown: boolean) => void = () => undefined;
    const onShown = vi.fn((callback: (shown: boolean) => void) => {
      send = callback;
      return (): void => undefined;
    });
    stubElectronAPI({ appWindow: { onShown } });
    useSetup.mockReturnValue({ allComplete: false, assistantStackStatus: null });
    useAssistantStackLifecycle.mockReturnValue(createLifecycleSnapshot('idle'));
    const { rerender } = render(<ProductApp />);
    rerender(<ProductApp />);
    expect(onShown).toHaveBeenCalledTimes(1);

    const renders = useSetup.mock.calls.length;
    act(() => send(false));
    expect(pageIsPaused()).toBe(true);
    act(() => send(true));
    expect(pageIsPaused()).toBe(false);
    expect(useSetup.mock.calls.length).toBe(renders);
  });
});
