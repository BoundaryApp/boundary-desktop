import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createLifecycleSnapshot } from '../../../shared/assistantStackLifecycle';
import type { AssistantStackErrorKind } from '../../../shared/types/assistantStack';
import { AssistantStackStartingScreen } from '../AssistantStackStartingScreen';
import { useStackLocationLayerRequests, type StackLocationLayerRequest } from '../stackLocationLayerEvents';

function renderFailedStart(errorKind?: AssistantStackErrorKind) {
  const requests: StackLocationLayerRequest[] = [];
  const Listener = (): null => {
    useStackLocationLayerRequests((request) => requests.push(request));
    return null;
  };
  render(
    <>
      <Listener />
      <AssistantStackStartingScreen
        lifecycle={createLifecycleSnapshot('error', { error: "Can't connect to sam@homeserver.local: connect ETIMEDOUT", errorKind })}
      />
    </>
  );
  return requests;
}

describe('the start-up screen’s stack location buttons', () => {
  it('offers Try again and Stack location… when the other computer can’t be reached', () => {
    const requests = renderFailedStart('remote');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stack location…' }));
    expect(requests).toEqual([{}]);
    expect(screen.queryByRole('button', { name: 'Use another computer…' })).toBeNull();
  });

  it('offers Use another computer… when this computer’s engine can’t start, opening on Another computer', () => {
    const requests = renderFailedStart('engine');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use another computer…' }));
    expect(requests).toEqual([{ choice: 'ssh' }]);
  });

  it('leaves other failures with Try again alone', () => {
    renderFailedStart(undefined);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stack location…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use another computer…' })).toBeNull();
  });
});

vi.mock('../StackLocationSection', () => ({
  StackLocationSection: ({ initialChoice }: { initialChoice?: string }) => <div>location-section {initialChoice ?? 'stored'}</div>,
}));

describe('StackLocationLayer', () => {
  it('shows the section in a sheet and closes', async () => {
    const { StackLocationLayer } = await import('../StackLocationLayer');
    const onClose = vi.fn();
    render(<StackLocationLayer choice="ssh" onClose={onClose} />);
    expect(screen.getByRole('dialog', { name: 'Stack location' })).toBeTruthy();
    expect(screen.getByText('location-section ssh')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });
});
