import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GiveBackView } from '../../../../shared/engineGiveBack';
import { GiveBackCard } from '../GiveBackCard';

const work = { id: 'turn:1', kind: 'chat', title: 'Trip plan', detail: 'Your assistant is replying' };

function stub(view: GiveBackView) {
  let emit: (next: GiveBackView) => void = () => undefined;
  const engine = {
    giveBackView: vi.fn(async () => view),
    giveBackLater: vi.fn(async () => undefined),
    giveBack: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
    onGiveBackChanged: vi.fn((cb: (next: GiveBackView) => void) => {
      emit = cb;
      return (): void => undefined;
    }),
  };
  const runningWork = vi.fn(async (): Promise<unknown[]> => []);
  Object.assign(window.electronAPI, { engine, addons: { runningWork } });
  return { engine, runningWork, emit: (next: GiveBackView) => act(() => emit(next)) };
}

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const click = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await settle();
};

describe('GiveBackCard', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('shows nothing until there is memory to give back, and follows main', async () => {
    const { emit } = stub(null);
    render(<GiveBackCard />);
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    emit({ kind: 'offer', mib: 3072 });
    expect(screen.getByRole('alert', { name: 'Give memory back' }).textContent).toContain('3 GB larger');
    emit(null);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('gives back at once when no agent work runs', async () => {
    const { engine } = stub({ kind: 'offer', mib: 3072 });
    render(<GiveBackCard />);
    await settle();
    await click('Give back 3 GB now');
    expect(engine.giveBack).toHaveBeenCalledExactlyOnceWith({ stopWork: false });
  });

  it('Later goes to main', async () => {
    const { engine } = stub({ kind: 'offer', mib: 3072 });
    render(<GiveBackCard />);
    await settle();
    await click('Later');
    expect(engine.giveBackLater).toHaveBeenCalled();
  });

  it('names running work first, then stops it only when asked again', async () => {
    const { engine, runningWork } = stub({ kind: 'offer', mib: 3072 });
    runningWork.mockResolvedValue([work]);
    render(<GiveBackCard />);
    await settle();
    await click('Give back 3 GB now');
    expect(engine.giveBack).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Trip plan');
    await click('Give back 3 GB now');
    expect(engine.giveBack).toHaveBeenCalledExactlyOnceWith({ stopWork: true });
  });

  it('waits for the work to finish', async () => {
    const { engine, runningWork } = stub({ kind: 'offer', mib: 3072 });
    runningWork.mockResolvedValue([work]);
    render(<GiveBackCard />);
    await settle();
    await click('Give back 3 GB now');
    await click('Give back when the task finishes');
    await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    expect(engine.giveBack).not.toHaveBeenCalled();
    runningWork.mockResolvedValue([]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    expect(engine.giveBack).toHaveBeenCalledExactlyOnceWith({ stopWork: false });
  });

  it('drops the wait when the offer goes', async () => {
    const { engine, runningWork, emit } = stub({ kind: 'offer', mib: 3072 });
    runningWork.mockResolvedValue([work]);
    render(<GiveBackCard />);
    await settle();
    await click('Give back 3 GB now');
    await click('Give back when the task finishes');
    emit(null);
    runningWork.mockResolvedValue([]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
    expect(engine.giveBack).not.toHaveBeenCalled();
  });

  it('shows why main refused, and can be tried again', async () => {
    const { engine } = stub({ kind: 'offer', mib: 3072 });
    engine.giveBack.mockResolvedValue({ success: false, error: 'An add-on install is already running.' });
    render(<GiveBackCard />);
    await settle();
    await click('Give back 3 GB now');
    expect(screen.getByRole('alert').textContent).toContain('An add-on install is already running.');
    expect(screen.getByRole('button', { name: 'Give back 3 GB now' }).hasAttribute('disabled')).toBe(false);
  });

  it('says what went wrong after a restart that failed', async () => {
    const { engine } = stub({ kind: 'problem', message: 'The engine is at its old size of 8 GB.' });
    render(<GiveBackCard />);
    await settle();
    expect(screen.getByRole('alert', { name: 'Memory wasn’t given back' }).textContent).toContain('old size of 8 GB');
    await click('Close');
    expect(engine.giveBackLater).toHaveBeenCalled();
  });
});
