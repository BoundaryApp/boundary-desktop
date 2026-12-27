import '../../../__tests__/asMac';
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AddonStore, type StorePage } from '../AddonStore';
import { EmailAliasConnectSheet } from '../EmailAliasConnectSheet';
import { EmailAliasDetail } from '../EmailAliasDetail';
import { aliasAccount, emailAliasListing, siteAlias, stubAddons } from './addonFixtures';

afterEach(() => cleanup());

const sheetEl = (open = true, onConnected = vi.fn()) => (
  <EmailAliasConnectSheet open={open} first onClose={() => undefined} onSaved={() => undefined} onConnected={onConnected} />
);
const dialogOf = () => screen.findByRole('dialog', { name: 'Connect an alias service' });
const type = (dialog: HTMLElement, label: string | RegExp, value: string) =>
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
const press = (within_: HTMLElement, name: string | RegExp) => fireEvent.click(within(within_).getByRole('button', { name }));

describe('EmailAliasConnectSheet', () => {
  it('sends the service, its address, the key and the domain', async () => {
    const addons = stubAddons([emailAliasListing()]);
    const onConnected = vi.fn();
    render(sheetEl(true, onConnected));
    const dialog = await dialogOf();
    type(dialog, 'API key', 'key-1');
    // The key was for SimpleLogin, so switching drops it.
    fireEvent.click(within(dialog).getByRole('radio', { name: 'addy.io' }));
    expect((within(dialog).getByLabelText('API key') as HTMLInputElement).value).toBe('');
    type(dialog, 'API key', ' key-2 ');
    type(dialog, /Domain for new aliases/, 'example.com');
    press(dialog, 'Check and connect');
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith('home'));
    expect(addons.alias.connect).toHaveBeenCalledWith({
      slug: 'home',
      service: 'addy',
      url: 'https://app.addy.io',
      apiKey: 'key-2',
      domain: 'example.com',
      replace: false,
    });
  });

  it('refuses an http address inline', async () => {
    stubAddons([emailAliasListing()]);
    render(sheetEl());
    const dialog = await dialogOf();
    type(dialog, 'API key', 'k');
    type(dialog, 'Service address', 'http://alias.example.com');
    expect(within(dialog).getByText(/starting with https/)).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Check and connect' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a refused key, and Replace for a name in use', async () => {
    const addons = stubAddons([emailAliasListing()]);
    addons.alias.connect
      .mockResolvedValueOnce({ success: true, result: { ok: false, reason: 'login_refused', message: 'Refused.', saved: false } })
      .mockResolvedValueOnce({ success: true, result: { ok: false, reason: 'exists', message: 'Taken.', saved: false } });
    render(sheetEl());
    const dialog = await dialogOf();
    type(dialog, 'API key', 'k');
    press(dialog, 'Check and connect');
    expect(await within(dialog).findByText('Refused.')).toBeTruthy();
    expect(within(dialog).getByText('Nothing was saved.')).toBeTruthy();
    press(dialog, 'Check and connect');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(addons.alias.connect).toHaveBeenLastCalledWith(expect.objectContaining({ replace: true })));
  });

  it('forgets the key when it closes', async () => {
    stubAddons([emailAliasListing()]);
    const view = render(sheetEl());
    type(await dialogOf(), 'API key', 'k');
    view.rerender(sheetEl(false));
    view.rerender(sheetEl());
    expect((within(await dialogOf()).getByLabelText('API key') as HTMLInputElement).value).toBe('');
  });
});

const renderPage = () => render(<EmailAliasDetail id="email-alias" onBack={() => undefined} onInstallStarted={() => undefined} />);

describe('EmailAliasDetail', () => {
  it('offers to connect an account before there is one', async () => {
    stubAddons([emailAliasListing()]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect an account' }));
    expect(await dialogOf()).toBeTruthy();
  });

  it('turns an alias off, then on again, and offers Delete only while it’s off', async () => {
    const addons = stubAddons([emailAliasListing(true)], { aliasAccounts: [aliasAccount], aliases: [siteAlias] });
    renderPage();
    const row = await screen.findByRole('listitem', { name: siteAlias.address });
    expect(row.textContent).toContain('shop.example.com');
    expect(within(row).queryByRole('button', { name: 'Delete…' })).toBeNull();
    press(row, 'Turn off');
    await waitFor(() => expect(within(row).getByText('Off')).toBeTruthy());
    expect(addons.alias.change).toHaveBeenCalledWith('home', '7', 'disable');
    expect(within(row).getByRole('button', { name: 'Delete…' })).toBeTruthy();
    press(row, 'Turn on');
    await waitFor(() => expect(within(row).getByText('On')).toBeTruthy());
    expect(addons.alias.change).toHaveBeenLastCalledWith('home', '7', 'enable');
  });

  it('asks before it deletes an alias, then drops the row', async () => {
    const addons = stubAddons([emailAliasListing(true)], { aliasAccounts: [aliasAccount], aliases: [{ ...siteAlias, enabled: false }] });
    renderPage();
    press(await screen.findByRole('listitem', { name: siteAlias.address }), 'Delete…');
    const dialog = await screen.findByRole('dialog', { name: 'Delete this alias?' });
    expect(dialog.textContent).toContain('password resets from shop.example.com');
    expect(addons.alias.change).not.toHaveBeenCalled();
    press(dialog, 'Delete');
    await waitFor(() => expect(screen.queryByRole('listitem', { name: siteAlias.address })).toBeNull());
    expect(addons.alias.change).toHaveBeenCalledWith('home', '7', 'delete');
  });

  it('keeps the row and says why when a change fails', async () => {
    const addons = stubAddons([emailAliasListing(true)], { aliasAccounts: [aliasAccount], aliases: [siteAlias] });
    addons.alias.change.mockResolvedValueOnce({ success: false, error: 'SimpleLogin took too long to answer.' });
    renderPage();
    const row = await screen.findByRole('listitem', { name: siteAlias.address });
    press(row, 'Turn off');
    expect(await screen.findByText('SimpleLogin took too long to answer.')).toBeTruthy();
    expect(within(row).getByText('On')).toBeTruthy();
  });

  it('shows a failed list, and reads it again on Refresh', async () => {
    const addons = stubAddons([emailAliasListing(true)], { aliasAccounts: [aliasAccount], aliases: [siteAlias] });
    addons.alias.list.mockResolvedValueOnce({ success: false, error: 'SimpleLogin refused the API key.' });
    renderPage();
    expect(await screen.findByText('SimpleLogin refused the API key.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('listitem', { name: siteAlias.address })).toBeTruthy();
    expect(screen.queryByText('SimpleLogin refused the API key.')).toBeNull();
  });

  it('shows the replaced account when it was saved but the connect failed', async () => {
    const addons = stubAddons([emailAliasListing(true)], { aliasAccounts: [aliasAccount], aliases: [siteAlias] });
    renderPage();
    await screen.findByRole('listitem', { name: siteAlias.address });
    fireEvent.click(screen.getByRole('button', { name: 'Connect an account' }));
    const dialog = await dialogOf();
    type(dialog, 'Name', 'home');
    type(dialog, 'API key', 'k');
    addons.alias.connect.mockResolvedValueOnce({ success: true, result: { ok: false, reason: 'failed', message: 'Reload failed.', saved: true } });
    addons.alias.accounts.mockResolvedValue([{ ...aliasAccount, service: 'addy', host: 'app.addy.io' }]);
    addons.alias.list.mockResolvedValue({ success: true, aliases: [] });
    press(dialog, 'Check and connect');
    expect(await within(dialog).findByText(/The account is saved/)).toBeTruthy();
    expect(await screen.findByText('addy.io · app.addy.io')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('listitem', { name: siteAlias.address, hidden: true })).toBeNull());
  });

  it('asks before it disconnects an account', async () => {
    const addons = stubAddons([emailAliasListing(true)], { aliasAccounts: [aliasAccount] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Disconnect home?' });
    expect(dialog.textContent).toContain('keep forwarding mail');
    addons.alias.accounts.mockResolvedValue([]);
    press(dialog, 'Disconnect');
    expect(await screen.findByText('home is disconnected. Its aliases stay on the service.')).toBeTruthy();
    expect(await screen.findByText(/No account is connected/)).toBeTruthy();
    expect(addons.alias.disconnect).toHaveBeenCalledWith('home');
  });

  it('lists aliases while it’s off, with Turn on and no way to connect', async () => {
    const addons = stubAddons([emailAliasListing(false, true)], { aliasAccounts: [aliasAccount], aliases: [siteAlias] });
    renderPage();
    expect(await screen.findByRole('listitem', { name: siteAlias.address })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Connect an account' })).toBeNull();
    const turnOn = screen.getAllByRole('button', { name: 'Turn on' }).at(-1)!;
    fireEvent.click(turnOn);
    await waitFor(() => expect(addons.start).toHaveBeenCalledWith('email-alias'));
  });
});

const Store: React.FC = () => {
  const [page, setPage] = useState<StorePage>({ view: 'discover' });
  return <AddonStore page={page} go={setPage} onServices={() => undefined} />;
};

describe('Email aliases in the store', () => {
  it('asks for an account on Get, then opens the page', async () => {
    const addons = stubAddons([emailAliasListing()]);
    render(<Store />);
    fireEvent.click(await screen.findByRole('button', { name: /^Get/ }));
    const dialog = await dialogOf();
    expect(addons.install).not.toHaveBeenCalled();
    type(dialog, 'API key', 'k');
    addons.list.mockResolvedValue([emailAliasListing(true)]);
    addons.alias.accounts.mockResolvedValue([aliasAccount]);
    press(dialog, 'Check and connect');
    expect(await screen.findByRole('listitem', { name: 'home' })).toBeTruthy();
  });
});
