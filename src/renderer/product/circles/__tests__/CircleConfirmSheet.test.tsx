import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BO, circleMember, circleSnapshot } from '../../../__tests__/circleFixtures';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { CircleConfirmSheet, type CircleConfirm } from '../CircleConfirmSheet';

const leave = vi.fn();
stubElectronAPI({ circles: { leave: (...args: unknown[]) => leave(...args) } });

const circle = circleSnapshot();
const removeBo: CircleConfirm = { kind: 'remove', member: circleMember({ identity: BO, name: 'Bo' }) };

beforeEach(() => {
  leave.mockReset().mockResolvedValue({ success: false, error: 'No admin answered.' });
});

describe('CircleConfirmSheet', () => {
  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    [
      'the backdrop',
      () => {
        const backdrop = screen.getByRole('presentation');
        fireEvent.pointerDown(backdrop);
        fireEvent.click(backdrop);
      },
    ],
  ])('drops a failed action’s error when closed with %s', async (_how, close) => {
    const onClose = vi.fn();
    const sheet = (pending: CircleConfirm | null) => (
      <CircleConfirmSheet circle={circle} pending={pending} onClose={onClose} />
    );
    const { rerender } = render(sheet({ kind: 'leave' }));
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(await screen.findByText('No admin answered.')).toBeTruthy();

    close();
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(sheet(null));
    rerender(sheet(removeBo));
    expect(screen.getByRole('heading', { name: 'Remove Bo from Garden club?' })).toBeTruthy();
    expect(screen.queryByText('No admin answered.')).toBeNull();
  });
});
