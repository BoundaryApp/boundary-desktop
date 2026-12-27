import '../../../__tests__/asMac';
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VikunjaConnectSheet } from '../VikunjaConnectSheet';
import { stubAddons, vikunjaListing } from './addonFixtures';

afterEach(() => cleanup());

const renderSheet = (open = true, onConnected = vi.fn()) =>
  render(<VikunjaConnectSheet open={open} preset={{ slug: '' }} onClose={() => undefined} onConnected={onConnected} />);

const fill = (dialog: HTMLElement, values: { slug?: string; url?: string }) => {
  if (values.slug !== undefined) fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: values.slug } });
  if (values.url !== undefined) fireEvent.change(within(dialog).getByLabelText('Vikunja address'), { target: { value: values.url } });
};

describe('VikunjaConnectSheet', () => {
  it('shows the token field the access needs, and sends exactly what was typed', async () => {
    const addons = stubAddons([vikunjaListing(true, true, { listStores: true })]);
    const onConnected = vi.fn();
    renderSheet(true, onConnected);
    const dialog = await screen.findByRole('dialog', { name: 'Connect a list store' });
    expect(within(dialog).getByText('Create tokens in Vikunja under Settings → API Tokens.')).toBeTruthy();
    expect(within(dialog).getByLabelText('Read-write token')).toBeTruthy();
    expect(within(dialog).queryByLabelText('Read-only token')).toBeNull();
    fireEvent.click(within(dialog).getByRole('radio', { name: /Read only/ }));
    expect(within(dialog).getByLabelText('Read-only token')).toBeTruthy();
    expect(within(dialog).queryByLabelText('Read-write token')).toBeNull();
    fireEvent.click(within(dialog).getByRole('radio', { name: /Can make changes/ }));
    fill(dialog, { slug: 'team', url: 'https://todos.example.com' });
    fireEvent.change(within(dialog).getByLabelText('Read-write token'), { target: { value: 't' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check and connect' }));
    await vi.waitFor(() =>
      expect(addons.vikunja.connect).toHaveBeenCalledWith({
        slug: 'team',
        url: 'https://todos.example.com',
        access: 'write',
        tokenRo: '',
        tokenRw: 't',
        replace: false,
      })
    );
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledWith('team'));
  });

  it('says what agents will see the list store as, from the stack’s manifest', async () => {
    stubAddons([vikunjaListing(true, true, { listStores: true })], { vikunjaEntryName: 'lists-{slug}' });
    renderSheet();
    const dialog = await screen.findByRole('dialog', { name: 'Connect a list store' });
    expect(await within(dialog).findByText('Agents see this list store as lists-….')).toBeTruthy();
    fill(dialog, { slug: 'team' });
    expect(within(dialog).getByText('Agents see this list store as lists-team.')).toBeTruthy();
    expect(dialog.textContent).not.toContain('todos-');
  });

  it('refuses an address with a password in it and the name main, inline', async () => {
    const addons = stubAddons([vikunjaListing(true, true, { listStores: true })]);
    renderSheet();
    const dialog = await screen.findByRole('dialog', { name: 'Connect a list store' });
    fill(dialog, { slug: 'main', url: 'https://u:p@x' });
    fireEvent.change(within(dialog).getByLabelText('Read-write token'), { target: { value: 't' } });
    expect(within(dialog).getByText('main is this Mac’s server. Pick another name.')).toBeTruthy();
    expect(within(dialog).getByText(/Leave the user name and password out of the address/)).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Check and connect' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(addons.vikunja.connect).not.toHaveBeenCalled();
  });

  it('offers Replace for a name already in use, and resends with replace', async () => {
    const addons = stubAddons([vikunjaListing(true, true, { listStores: true })]);
    addons.vikunja.connect.mockResolvedValueOnce({
      success: true,
      result: { ok: false, reason: 'exists', message: 'A list store with that name is already connected.', saved: false },
    });
    renderSheet();
    const dialog = await screen.findByRole('dialog', { name: 'Connect a list store' });
    fill(dialog, { slug: 'team', url: 'https://todos.example.com' });
    fireEvent.change(within(dialog).getByLabelText('Read-write token'), { target: { value: 't' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check and connect' }));
    expect(await within(dialog).findByText('A list store with that name is already connected.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace' }));
    await vi.waitFor(() => expect(addons.vikunja.connect).toHaveBeenLastCalledWith(expect.objectContaining({ slug: 'team', replace: true })));
  });

  it('says nothing was saved only when the failure saved nothing', async () => {
    const addons = stubAddons([vikunjaListing(true, true, { listStores: true })]);
    addons.vikunja.connect.mockResolvedValueOnce({
      success: true,
      result: { ok: false, reason: 'login_refused', message: 'Vikunja refused a token.', saved: false },
    });
    renderSheet();
    const dialog = await screen.findByRole('dialog', { name: 'Connect a list store' });
    fill(dialog, { slug: 'team', url: 'https://todos.example.com' });
    fireEvent.change(within(dialog).getByLabelText('Read-write token'), { target: { value: 't' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check and connect' }));
    expect(await within(dialog).findByText('Nothing was saved.')).toBeTruthy();
  });

  it('says the store was saved when the assistant reload failed after it', async () => {
    const addons = stubAddons([vikunjaListing(true, true, { listStores: true })]);
    addons.vikunja.connect.mockResolvedValueOnce({
      success: true,
      result: { ok: false, reason: 'failed', message: 'reload_failed: hermes reload failed', saved: true },
    });
    renderSheet();
    const dialog = await screen.findByRole('dialog', { name: 'Connect a list store' });
    fill(dialog, { slug: 'team', url: 'https://todos.example.com' });
    fireEvent.change(within(dialog).getByLabelText('Read-write token'), { target: { value: 't' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check and connect' }));
    expect(
      await within(dialog).findByText('Boundary saved this list store, but the assistant didn’t reload. Agents see it after the assistant restarts.')
    ).toBeTruthy();
    expect(within(dialog).queryByText('Nothing was saved.')).toBeNull();
  });

  it('keeps tokens in password fields and forgets them when it closes', async () => {
    stubAddons([vikunjaListing(true, true, { listStores: true })]);
    const view = renderSheet();
    const dialog = await screen.findByRole('dialog', { name: 'Connect a list store' });
    const token = within(dialog).getByLabelText('Read-write token') as HTMLInputElement;
    expect(token.type).toBe('password');
    fireEvent.change(token, { target: { value: 'secret' } });
    view.rerender(<VikunjaConnectSheet open={false} preset={{ slug: '' }} onClose={() => undefined} onConnected={() => undefined} />);
    view.rerender(<VikunjaConnectSheet open preset={{ slug: '' }} onClose={() => undefined} onConnected={() => undefined} />);
    expect(((await screen.findByLabelText('Read-write token')) as HTMLInputElement).value).toBe('');
  });
});
