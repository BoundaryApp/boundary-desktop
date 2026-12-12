import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RESTART_FAILED, RestartChoices, useAssistantRestart } from '../assistantRestart';
import { codingTask, stubAddons } from '../addons/__tests__/addonFixtures';

afterEach(() => {
  vi.useRealTimers();
});

describe('useAssistantRestart', () => {
  it('calls onStart, then onRestarted when the restart succeeds', async () => {
    const addons = stubAddons([], { work: [] });
    const onStart = vi.fn();
    const onRestarted = vi.fn();
    const { result } = renderHook(() => useAssistantRestart({ waiting: true, onStart, onRestarted }));
    act(() => result.current.restart());
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(result.current.restarting).toBe(true);
    await waitFor(() => expect(result.current.restarting).toBe(false));
    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(addons.applyPending).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });

  it('shows the fallback when the restart fails without a reason', async () => {
    const addons = stubAddons([], { work: [] });
    addons.applyPending.mockResolvedValue({ success: false });
    const onRestarted = vi.fn();
    const { result } = renderHook(() => useAssistantRestart({ waiting: true, onRestarted }));
    act(() => result.current.restart());
    await waitFor(() => expect(result.current.error).toBe(RESTART_FAILED));
    expect(onRestarted).not.toHaveBeenCalled();
    act(() => result.current.clearError());
    expect(result.current.error).toBeNull();
  });

  it('shows a thrown error', async () => {
    const addons = stubAddons([], { work: [] });
    addons.applyPending.mockRejectedValue(new Error('socket closed'));
    const { result } = renderHook(() => useAssistantRestart({ waiting: true }));
    act(() => result.current.restart());
    await waitFor(() => expect(result.current.error).toBe('socket closed'));
    expect(result.current.restarting).toBe(false);
  });

  it('runs a queued restart once the work finishes, and drops it when nothing waits', async () => {
    const addons = stubAddons([], { work: [codingTask] });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { result, rerender } = renderHook(({ waiting }) => useAssistantRestart({ waiting }), {
      initialProps: { waiting: true },
    });
    act(() => result.current.queue());
    expect(result.current.queued).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(addons.applyPending).not.toHaveBeenCalled();

    rerender({ waiting: false });
    expect(result.current.queued).toBe(false);
    addons.runningWork.mockResolvedValue([]);
    rerender({ waiting: true });
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(addons.applyPending).not.toHaveBeenCalled();

    act(() => result.current.queue());
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(addons.applyPending).toHaveBeenCalledTimes(1);
  });
});

describe('RestartChoices', () => {
  const restart = (queued = false) => ({ restart: vi.fn(), queue: vi.fn(), queued, restarting: false });

  it('offers to wait while work runs, and shows the queued note once queued', () => {
    const r = restart();
    const { rerender } = render(<RestartChoices restart={r} busy queuedNote="Waits here." />);
    fireEvent.click(screen.getByRole('button', { name: 'Restart when the task finishes' }));
    expect(r.queue).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Waits here.')).toBeNull();
    rerender(<RestartChoices restart={restart(true)} busy queuedNote="Waits here." />);
    expect(screen.getByRole('button', { name: 'Restarts when the task finishes' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Waits here.')).toBeTruthy();
  });

  it('offers one restart and Later when nothing runs, and Cancel when asked', () => {
    const r = restart();
    const onLater = vi.fn();
    render(<RestartChoices restart={r} busy={false} onLater={onLater} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Restart assistant' }));
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(r.restart).toHaveBeenCalledTimes(1);
    expect(onLater).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restart now' })).toBeNull();
  });
});
