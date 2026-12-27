import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoginSaveNote, LoginSaveState } from '../../../../shared/types/loginSaves';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { LoginSaveNotice } from '../LoginSaveNotice';

const show = (state: LoginSaveState, held: LoginSaveNote['held'] = null) => {
  const onRetry = vi.fn();
  const onDismiss = vi.fn();
  render(
    <LoginSaveNotice
      note={{ id: 'n1', chats: ['s1'], site: 'new.example.com', account: 'personal', state, held }}
      onRetry={onRetry}
      onDismiss={onDismiss}
    />
  );
  return { onRetry, onDismiss };
};

const buttons = () => screen.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent);

describe('LoginSaveNotice', () => {
  afterEach(() => cleanup());

  it.each<[LoginSaveState, RegExp, string[]]>([
    ['saved', /Saved the login for new\.example\.com to Bitwarden \(personal\)/, ['Dismiss']],
    ['already', /personal already has a login .* left it alone/, ['Dismiss']],
    ['other-replaced', /another login for new\.example\.com .* got the new password/, ['Dismiss']],
    ['locked', /not in Bitwarden yet\. personal is locked/, ['Unlock', 'Dismiss']],
    ['account-failed', /API key may have stopped working/, ['Try again', 'Dismiss']],
    ['unreachable', /not in Bitwarden yet/, ['Try again', 'Dismiss']],
    ['unconfirmed', /didn’t confirm .* may be there already/, ['Try again', 'Dismiss']],
    ['changed', /changed or removed in the agent vault/, ['Dismiss']],
    ['no-account', /no longer connected/, ['Dismiss']],
    ['failed', /couldn’t save the login/, ['Dismiss']],
    ['unheard', /nothing was saved to Bitwarden/, ['Dismiss']],
  ])('%s', (state, text, shown) => {
    show(state);
    expect(screen.getByRole('status').textContent).toMatch(text);
    // A login is saved before the site accepts the sign-up, so no note says the account exists.
    expect(screen.getByRole('status').textContent).not.toMatch(/signed up|account (was )?created|new account/i);
    expect(buttons()).toEqual(shown);
  });

  it.each<LoginSaveState>(['locked', 'account-failed', 'unreachable', 'changed', 'no-account', 'failed', 'unheard'])(
    '%s doesn’t say the login is missing when Bitwarden has an older password, or may have it',
    (state) => {
      show(state, 'old');
      expect(screen.getByRole('status').textContent).toContain('new password for new.example.com');
      expect(screen.getByRole('status').textContent).not.toMatch(/so nothing was saved/);
      cleanup();
      show(state, 'maybe');
      expect(screen.getByRole('status').textContent).not.toMatch(/not in Bitwarden|so nothing was saved/);
      if (state !== 'unheard') expect(screen.getByRole('status').textContent).toMatch(/may be in Bitwarden already/);
    }
  );

  it('can’t be dismissed while it is saving', () => {
    show('saving');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('tries again, and dismisses', () => {
    const { onRetry, onDismiss } = show('unreachable');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('saves after an unlock that worked, and not after one that was cancelled', async () => {
    const unlock = vi.fn(async () => ({ success: true, result: { ok: true } }));
    stubElectronAPI({ addons: { bitwarden: { unlock } } });
    const { onRetry } = show('locked');
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onRetry).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    fireEvent.change(screen.getByLabelText('Master password'), { target: { value: 'synthetic-master' } });
    await act(async () => {
      fireEvent.keyDown(screen.getByLabelText('Master password'), { key: 'Enter' });
    });
    expect(unlock).toHaveBeenCalledWith('personal', 'synthetic-master');
    expect(onRetry).toHaveBeenCalledWith(true);
  });
});
