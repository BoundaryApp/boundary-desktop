import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PROVIDER_CATALOG, type CatalogEntry } from '../../../../shared/providerCatalog';
import { SignupStartSheet } from '../SignupStartSheet';

const base = PROVIDER_CATALOG[0];
const make = (
  patch: Partial<CatalogEntry['signup']> & {
    stops?: CatalogEntry['knownStops'];
    verified?: CatalogEntry['verified'];
  }
): CatalogEntry => ({
  ...base,
  signup: { ...base.signup, ...patch },
  knownStops: patch.stops ?? [],
  verified: patch.verified,
});

const show = (entry: CatalogEntry, props: Partial<React.ComponentProps<typeof SignupStartSheet>> = {}) => {
  const onStart = vi.fn();
  const onClose = vi.fn();
  render(
    <SignupStartSheet
      entry={entry}
      open
      busy={false}
      error={null}
      onStart={onStart}
      onClose={onClose}
      {...props}
    />
  );
  return { onStart, onClose };
};

describe('SignupStartSheet', () => {
  it('shows the title and body', () => {
    const name = base.displayName;
    show(make({ verification: 'none' }));
    expect(screen.getByText(`Sign up for ${name}`)).toBeTruthy();
    expect(
      screen.getByText(
        `The agent creates a ${name} account in its own browser, creates an API key, and hands the key to Boundary. It fills the form with what you enter here and leaves optional fields empty. You approve the saved login and the key before anything is kept.`
      )
    ).toBeTruthy();
  });

  it('has a verification line for each kind and none for none', () => {
    const name = base.displayName;
    const { unmount } = render(
      <SignupStartSheet
        entry={make({ verification: 'email-code' })}
        open
        busy={false}
        error={null}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByText(`${name} emails a code. The agent asks you for it.`)).toBeTruthy();
    unmount();
    const second = render(
      <SignupStartSheet
        entry={make({ verification: 'email-link' })}
        open
        busy={false}
        error={null}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByText(`${name} emails a link. The agent asks you to open it.`)).toBeTruthy();
    second.unmount();
    show(make({ verification: 'none' }));
    expect(screen.queryByText(/emails a/)).toBeNull();
  });

  it('lists one line per known stop under a heading', () => {
    const name = base.displayName;
    show(
      make({
        stops: ['captcha', 'phone', 'payment', 'third-party-sign-in-only'],
      })
    );
    expect(screen.getByText('Where the agent stops for you')).toBeTruthy();
    expect(screen.getByText('A CAPTCHA on the sign-up form. You solve it.')).toBeTruthy();
    expect(screen.getByText('Phone verification. You enter the number and code.')).toBeTruthy();
    expect(
      screen.getByText(`${name} may need a payment method or credits before the key works.`)
    ).toBeTruthy();
    expect(
      screen.getByText(`${name} only offers sign-in with another account, so you sign in yourself.`)
    ).toBeTruthy();
  });

  it('leaves out the heading with no known stops', () => {
    show(make({ stops: [] }));
    expect(screen.queryByText('Where the agent stops for you')).toBeNull();
  });

  it('shows the untried line only without a passing verification', () => {
    const line =
      "This sign-up hasn't been run yet, so the agent may stop at a step Boundary doesn't know about.";
    const { unmount } = render(
      <SignupStartSheet
        entry={make({ verified: undefined })}
        open
        busy={false}
        error={null}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByText(line)).toBeTruthy();
    unmount();
    show(make({ verified: { date: '2026-11-01', outcome: 'passed' } }));
    expect(screen.queryByText(line)).toBeNull();
  });

  it('does not mention the email add-on', () => {
    show(make({ verification: 'email-code', stops: ['captcha'] }));
    expect(document.body.textContent).not.toMatch(/add-on/i);
  });

  const fill = (values: Record<string, string>) => {
    for (const [label, value] of Object.entries(values)) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
  };

  it('asks for the fields the form needs and passes them trimmed to onStart', () => {
    const { onStart } = show(make({ profileFields: ['email', 'password', 'username', 'full-name'] }));
    expect(screen.queryByLabelText('Password')).toBeNull();
    fill({ 'Email address': ' pat@example.com ', Username: 'pat-example', 'Full name': 'Pat Example' });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(onStart).toHaveBeenCalledWith({
      email: 'pat@example.com',
      username: 'pat-example',
      fullName: 'Pat Example',
    });
  });

  it('shows the first problem instead of starting', () => {
    const { onStart } = show(make({ profileFields: ['email', 'password', 'username', 'full-name'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(screen.getByRole('alert').textContent).toBe('Enter an email address.');
    fill({ 'Email address': 'pat@example.com', Username: 'Pat Example', 'Full name': 'Pat' });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(screen.getByRole('alert').textContent).toBe("A username can't contain spaces.");
    expect(onStart).not.toHaveBeenCalled();
  });

  it('shows no fields an entry does not list', () => {
    show(make({ profileFields: ['email', 'password'] }));
    expect(screen.getByLabelText('Email address')).toBeTruthy();
    expect(screen.queryByLabelText('Username')).toBeNull();
    expect(screen.queryByLabelText('Full name')).toBeNull();
  });

  it('names the terms Start accepts, with links, and nothing without terms', () => {
    const { unmount } = render(
      <SignupStartSheet
        entry={make({ terms: [{ label: 'Terms of Service', url: 'https://example.com/tos' }, { label: 'Code of Conduct', url: 'https://example.com/coc' }] })}
        open
        busy={false}
        error={null}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(document.body.textContent).toContain(
      `Start accepts ${base.displayName}'s Terms of Service and Code of Conduct for the new account. The agent ticks that box and no other.`
    );
    expect(screen.getByRole('link', { name: 'Terms of Service' }).getAttribute('href')).toBe('https://example.com/tos');
    expect(screen.getByRole('link', { name: 'Code of Conduct' }).getAttribute('target')).toBe('_blank');
    unmount();
    show(make({ terms: undefined }));
    expect(document.body.textContent).not.toContain('Start accepts');
  });

  it('calls onStart and onClose from the buttons and shows the error', () => {
    const { onStart, onClose } = show(make({ profileFields: ['email', 'password'] }), {
      error: 'No agent is available.',
    });
    expect(screen.getByText('No agent is available.')).toBeTruthy();
    fill({ 'Email address': 'pat@example.com' });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(onStart).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
