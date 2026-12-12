import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TwentyReadKeySheet } from '../TwentyReadKeySheet';
import { listing, stubAddons } from './addonFixtures';

function open(reply?: unknown, onPaste?: () => void) {
  const addons = stubAddons([listing()]);
  if (reply !== undefined) addons.twenty.makeReadKey.mockResolvedValue(reply as never);
  const onClose = vi.fn();
  render(<TwentyReadKeySheet slug="work" onClose={onClose} onPaste={onPaste} />);
  const dialog = screen.getByRole('dialog', { name: 'Make a read-only key for crm-work' });
  const field = (name: RegExp) => within(dialog).getByLabelText(name) as HTMLInputElement;
  const confirm = () => within(dialog).getByRole('button', { name: /^Make key|^Making key/ }) as HTMLButtonElement;
  const fill = (email: string, password: string) => {
    fireEvent.change(field(/Owner’s email/), { target: { value: email } });
    fireEvent.change(field(/Owner’s password/), { target: { value: password } });
  };
  return { addons, dialog, field, confirm, fill, onClose };
}

describe('TwentyReadKeySheet', () => {
  it('says what it makes and that the sign-in isn’t kept', () => {
    const { dialog } = open();
    expect(
      within(dialog).getByText(
        'Boundary signs in to this workspace as its owner once, makes a key named “Boundary read-only key (crm-work)” with a role that can only read records, and stores it on the workspace. Agents get it after the next restart. The sign-in isn’t kept.'
      )
    ).toBeTruthy();
    expect(within(dialog).queryByText(/keychain/)).toBeNull();
  });

  it('enables Make key only with an email and a password', () => {
    const { confirm, fill } = open();
    expect(confirm().disabled).toBe(true);
    fill('owner@example.com', '');
    expect(confirm().disabled).toBe(true);
    fill('owner@example.com', 'pw');
    expect(confirm().disabled).toBe(false);
  });

  it('makes the key, reloads the workspaces and closes', async () => {
    const { addons, confirm, fill, onClose } = open();
    fill('owner@example.com', 'pw');
    fireEvent.click(confirm());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(addons.twenty.makeReadKey).toHaveBeenCalledWith('work', { email: 'owner@example.com', password: 'pw' });
    expect(addons.twenty.workspaces).toHaveBeenCalled();
  });

  it('shows a refusal, keeps the email and clears the password', async () => {
    const { dialog, confirm, fill, field, onClose } = open({
      success: true,
      result: { ok: false, message: 'Twenty refused the owner’s sign-in.' },
    });
    fill('owner@example.com', 'pw');
    fireEvent.click(confirm());
    expect(await within(dialog).findByText('Twenty refused the owner’s sign-in.')).toBeTruthy();
    expect(field(/Owner’s email/).value).toBe('owner@example.com');
    expect(field(/Owner’s password/).value).toBe('');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('names a key it couldn’t remove', async () => {
    const { dialog, confirm, fill } = open({
      success: true,
      result: {
        ok: false,
        message: 'The agent stack couldn’t store the new read-only key.',
        leftKey: 'Boundary read-only key (crm-work)',
      },
    });
    fill('owner@example.com', 'pw');
    fireEvent.click(confirm());
    expect(
      await within(dialog).findByText(
        'The agent stack couldn’t store the new read-only key. Boundary couldn’t remove the key it made. Revoke “Boundary read-only key (crm-work)” in Twenty under Settings, then APIs & Webhooks.'
      )
    ).toBeTruthy();
  });

  it('offers pasting a key instead for owners without a password', () => {
    const onPaste = vi.fn();
    const { dialog } = open(undefined, onPaste);
    expect(within(dialog).getByText(/Owners who sign in with Google, Microsoft or single sign-on have no password/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Paste a key instead…' }));
    expect(onPaste).toHaveBeenCalled();
  });
});
