import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignupConnectOutcome } from '../../../../shared/types/hermesChat';
import { SignupConnectNotice } from '../SignupConnectNotice';

const ok = (overrides: Partial<Extract<SignupConnectOutcome, { ok: true }>> = {}): SignupConnectOutcome => ({
  ok: true,
  catalogId: 'huggingface',
  displayName: 'Hugging Face',
  health: 'reachable',
  isDefault: false,
  ...overrides,
});

describe('SignupConnectNotice', () => {
  afterEach(() => cleanup());

  it('says the provider is connected and offers Make default', () => {
    const onMakeDefault = vi.fn();
    render(<SignupConnectNotice outcome={ok()} onMakeDefault={onMakeDefault} onDismiss={vi.fn()} />);
    expect(screen.getByText('Hugging Face is connected.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make default' }));
    expect(onMakeDefault).toHaveBeenCalledTimes(1);
  });

  it('has no Make default when it is already the default', () => {
    render(<SignupConnectNotice outcome={ok({ isDefault: true })} onMakeDefault={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.getByText('Hugging Face is connected.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make default' })).toBeNull();
  });

  it('names the health when the key did not work, without Make default', () => {
    render(
      <SignupConnectNotice outcome={ok({ health: 'unauthorized' })} onMakeDefault={vi.fn()} onDismiss={vi.fn()} />
    );
    expect(
      screen.getByText(
        "Hugging Face is connected, but its key didn't work yet (Unauthorized). It isn't the default. Check it on the Inference screen."
      )
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make default' })).toBeNull();
  });

  it('shows the error when connecting failed, and dismisses', () => {
    const onDismiss = vi.fn();
    render(
      <SignupConnectNotice
        outcome={{ ok: false, catalogId: 'huggingface', displayName: 'Hugging Face', error: 'Update the agent stack.' }}
        onMakeDefault={vi.fn()}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByText('Update the agent stack.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it('says the key has not been checked when health is unknown, without Make default', () => {
    render(<SignupConnectNotice outcome={ok({ health: 'unknown' })} onMakeDefault={vi.fn()} onDismiss={vi.fn()} />);
    expect(
      screen.getByText(
        "Hugging Face is connected. Boundary hasn't checked its key yet. Check it on the Inference screen."
      )
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make default' })).toBeNull();
  });

  it('shows a Make default error under the connected line and keeps the button', () => {
    render(
      <SignupConnectNotice
        outcome={ok()}
        makeDefaultError="Unable to make this the default."
        onMakeDefault={vi.fn()}
        onDismiss={vi.fn()}
      />
    );
    expect(screen.getByText('Hugging Face is connected.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Unable to make this the default.');
    expect(screen.getByRole('button', { name: 'Make default' })).toBeTruthy();
  });
});
