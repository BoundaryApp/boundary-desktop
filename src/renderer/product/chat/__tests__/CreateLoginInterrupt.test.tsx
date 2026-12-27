import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatCredentialRequestEvent } from '../../../../shared/types/hermesChat';
import type { LoginSaveOptions } from '../../../../shared/types/loginSaves';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { CreateLoginInterrupt } from '../CreateLoginInterrupt';

function event(overrides: Partial<HermesChatCredentialRequestEvent> = {}): HermesChatCredentialRequestEvent {
  return {
    rpcRequestId: 'rpc-1',
    sessionId: 'sess-1',
    kind: 'vault.create_login',
    origin: 'https://app.example.com',
    site: 'app.example.com',
    identifier: 'me@example.com',
    regenerate: false,
    ...overrides,
  };
}

describe('CreateLoginInterrupt', () => {
  afterEach(() => cleanup());

  it('names the site and identifier, and approves a generated password', () => {
    const onRespond = vi.fn();
    render(<CreateLoginInterrupt request={event()} queueSize={1} onRespond={onRespond} />);

    expect(screen.getByText('New login · app.example.com')).toBeTruthy();
    expect(screen.getByText(/signing up at https:\/\/app\.example\.com as me@example\.com/)).toBeTruthy();
    expect(screen.queryByLabelText('Password')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Generate password/ }));
    expect(onRespond).toHaveBeenCalledWith({ createLogin: { generate: true } });
  });

  it('declines with no answer, from the button and from Escape', () => {
    const onRespond = vi.fn();
    render(<CreateLoginInterrupt request={event()} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onRespond).toHaveBeenLastCalledWith({});

    fireEvent.keyDown(screen.getByRole('button', { name: 'Decline' }), { key: 'Escape' });
    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(onRespond).toHaveBeenLastCalledWith({});
  });

  it('sends a typed password and clears it', () => {
    const onRespond = vi.fn();
    render(<CreateLoginInterrupt request={event()} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use my own' }));

    const input = screen.getByLabelText('Password') as HTMLInputElement;
    expect(input.type).toBe('password');
    const submit = screen.getByRole('button', { name: /Use this password/ }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'my-own-pw' } });
    fireEvent.click(submit);
    expect(onRespond).toHaveBeenCalledWith({ createLogin: { password: 'my-own-pw' } });
    expect(input.value).toBe('');
  });

  it('goes back to a generated password and forgets the typed one', () => {
    const onRespond = vi.fn();
    render(<CreateLoginInterrupt request={event()} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use my own' }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate one instead' }));
    expect(screen.queryByLabelText('Password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Generate password/ }));
    expect(onRespond).toHaveBeenCalledWith({ createLogin: { generate: true } });
  });

  it('says when it replaces a password the site refused', () => {
    render(<CreateLoginInterrupt request={event({ regenerate: true })} queueSize={1} onRespond={vi.fn()} />);
    expect(screen.getByText('New password · app.example.com')).toBeTruthy();
    expect(screen.getByText(/didn't accept the password/)).toBeTruthy();
    expect(screen.getByText(/Replaces the password saved for this login/)).toBeTruthy();
  });

  it('disables every action while an answer is in flight', () => {
    render(<CreateLoginInterrupt request={event()} queueSize={1} busy onRespond={vi.fn()} />);
    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

describe('Also save to Bitwarden', () => {
  let accountsChanged: () => void;
  const offers = (options: LoginSaveOptions | null) =>
    stubElectronAPI({
      hermesChat: { getLoginSaveOptions: vi.fn(async () => options) },
      addons: {
        bitwarden: {
          onChanged: (listener: () => void) => {
            accountsChanged = listener;
            return (): void => undefined;
          },
        },
      },
    });
  const one = { accounts: [{ slug: 'personal', locked: false }], on: false, account: 'personal', savedTo: null as string | null };
  const two = { ...one, accounts: [...one.accounts, { slug: 'work', locked: true }] };

  const show = async (overrides: Partial<HermesChatCredentialRequestEvent> = {}) => {
    const onRespond = vi.fn();
    await act(async () => {
      render(<CreateLoginInterrupt request={event(overrides)} queueSize={1} onRespond={onRespond} />);
    });
    return onRespond;
  };
  const approve = () => fireEvent.click(screen.getByRole('button', { name: /Generate password/ }));
  const choice = () => screen.getByRole('checkbox') as HTMLInputElement;

  afterEach(() => {
    cleanup();
    offers(null);
  });

  it('is absent with no account, and the answer carries no choice', async () => {
    offers(null);
    const onRespond = await show();
    expect(screen.queryByRole('checkbox')).toBeNull();
    approve();
    expect(onRespond).toHaveBeenCalledWith({ createLogin: { generate: true } });
  });

  it('names a single account, and sends the choice either way', async () => {
    offers(one);
    const onRespond = await show();
    expect(screen.getByLabelText('Also save to Bitwarden (personal)')).toBe(choice());
    expect(screen.queryByRole('combobox')).toBeNull();
    approve();
    expect(onRespond).toHaveBeenLastCalledWith({ createLogin: { generate: true }, bitwarden: { account: null, chat: null } });
    fireEvent.click(choice());
    approve();
    expect(onRespond).toHaveBeenLastCalledWith({ createLogin: { generate: true }, bitwarden: { account: 'personal', chat: null } });
  });

  it('sends no choice when the person declines', async () => {
    offers({ ...one, on: true });
    const onRespond = await show();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onRespond).toHaveBeenCalledWith({});
  });

  it('picks among several, and says when the picked one is locked', async () => {
    offers({ ...two, on: true });
    const onRespond = await show();
    expect(screen.queryByText(/is locked/)).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Bitwarden account' }), { target: { value: 'work' } });
    expect(screen.getByText('work is locked. You can unlock it after the login is created.')).toBeTruthy();
    approve();
    expect(onRespond).toHaveBeenCalledWith({ createLogin: { generate: true }, bitwarden: { account: 'work', chat: null } });
  });

  it('says Bitwarden keeps the old password when a saved login’s choice is off', async () => {
    offers({ ...one, on: true, savedTo: 'personal' });
    await show({ regenerate: true });
    expect(screen.queryByText(/keeps the old password/)).toBeNull();
    fireEvent.click(choice());
    expect(screen.getByText('Bitwarden (personal) keeps the old password.')).toBeTruthy();
  });

  it('keeps the pick when the accounts are read again, and drops it with its account', async () => {
    offers(two);
    await show();
    fireEvent.click(choice());
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'work' } });
    await act(async () => accountsChanged());
    expect(choice().checked).toBe(true);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('work');
    offers(one);
    await act(async () => accountsChanged());
    expect(choice().checked).toBe(false);
  });
});
