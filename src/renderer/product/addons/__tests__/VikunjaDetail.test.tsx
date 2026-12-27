import '../../../__tests__/asMac';
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AddonDetail } from '../AddonDetail';
import { addonStoreItem } from '../storeItems';
import { mainStore, stubAddons, teamStore, vikunjaListing } from './addonFixtures';

// Todo lists' page against a fake main: Get while off, Open while on, and the Remove sheet.

vi.mock('../../assistantStack', () => ({ useAssistantStackLifecycle: () => ({ phase: 'ready' }) }));

afterEach(() => cleanup());

const renderPage = () => render(<AddonDetail id="vikunja" onBack={() => undefined} onInstallStarted={() => undefined} />);

describe('VikunjaDetail', () => {
  it('offers Get while off with nothing left, and Get runs the install', async () => {
    const addons = stubAddons([vikunjaListing(false)]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Get' }));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith('vikunja'));
    expect(screen.queryByRole('button', { name: 'Open todo lists' })).toBeNull();
  });

  it('opens the web app through main while on', async () => {
    const addons = stubAddons([vikunjaListing(true, true)]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Open todo lists' }));
    await vi.waitFor(() => expect(addons.vikunja.open).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Get' })).toBeNull();
  });

  it('shows main’s line when it can’t open', async () => {
    const addons = stubAddons([vikunjaListing(true, true)]);
    addons.vikunja.open.mockResolvedValueOnce({ success: false, error: 'Todo lists isn’t running. Start it, then open it.' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Open todo lists' }));
    expect(await screen.findByText('Todo lists isn’t running. Start it, then open it.')).toBeTruthy();
  });

  it('shows the account and copies its password through main', async () => {
    const addons = stubAddons([vikunjaListing(true, true)]);
    renderPage();
    expect(await screen.findByText('me')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    await vi.waitFor(() => expect(addons.vikunja.copyPassword).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Password copied/)).toBeTruthy();
  });

  it('shows main’s line when the copy fails', async () => {
    const addons = stubAddons([vikunjaListing(true, true)]);
    addons.vikunja.copyPassword.mockResolvedValueOnce({ success: false, error: 'This stack has no saved Todo lists login.' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Copy password' }));
    expect(await screen.findByText('This stack has no saved Todo lists login.')).toBeTruthy();
    expect(screen.queryByText(/Password copied/)).toBeNull();
  });

  it('offers no copy without an account', async () => {
    const addons = stubAddons([vikunjaListing(true, true)]);
    addons.vikunja.account.mockResolvedValue(null);
    renderPage();
    await screen.findByRole('button', { name: 'Open todo lists' });
    await vi.waitFor(() => expect(addons.vikunja.account).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Copy password' })).toBeNull();
  });

  it('offers Turn on and Remove while off with lists left', async () => {
    const addons = stubAddons([vikunjaListing(false, true)]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    await vi.waitFor(() => expect(addons.start).toHaveBeenCalledWith('vikunja'));
    expect(screen.queryByRole('button', { name: 'Get' })).toBeNull();
  });

  it('removes only after typing delete, and says the lists go', async () => {
    const addons = stubAddons([vikunjaListing(true, true)]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Remove and delete data/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/deletes every list, task and comment/)).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Remove and delete data' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'delete' } });
    fireEvent.click(confirm);
    await vi.waitFor(() => expect(addons.remove).toHaveBeenCalledWith('vikunja', expect.anything()));
  });
});

describe('Todo lists in the store', () => {
  it('is a Work item that stays on this Mac, and off with lists left reads as off-data', () => {
    const item = addonStoreItem(vikunjaListing(false), null, null);
    expect(item).toMatchObject({ key: 'vikunja', name: 'Todo lists', category: 'work', staysLocal: true, state: { kind: 'get' } });
    expect(addonStoreItem(vikunjaListing(false, true), null, null).state).toEqual({ kind: 'off-data' });
    expect(addonStoreItem(vikunjaListing(true, true), null, null).state).toEqual({ kind: 'on', canOpen: true });
  });
});

// A stack with list stores (CR 0051 R1): main is this Mac's server, team a remote Vikunja.
describe('VikunjaDetail with list stores', () => {
  const on = () => vikunjaListing(true, true, { listStores: true });

  it('names each store as agents see it, from the manifest', async () => {
    stubAddons([on()], { vikunjaStores: [{ ...teamStore, entry: 'lists-team' }] });
    renderPage();
    const team = await screen.findByRole('listitem', { name: /team/ });
    expect(team.getAttribute('aria-label')).toContain('lists-team');
    expect(team.textContent).toContain('lists-team');
    expect(team.textContent).not.toContain('todos-team');
  });

  it('lists this Mac’s store and a remote one, and opens the remote one by name', async () => {
    const addons = stubAddons([on()], { vikunjaStores: [mainStore, teamStore] });
    renderPage();
    const stores = await screen.findByRole('list', { name: 'List stores' });
    const team = await within(stores).findByRole('listitem', { name: /team/ });
    expect(within(stores).getByRole('listitem', { name: /main/ }).textContent).toContain('On this Mac');
    expect(team.textContent).toContain('todos.example.com');
    expect(team.textContent).toContain('Read only');
    fireEvent.click(within(team).getByRole('button', { name: 'Open' }));
    await vi.waitFor(() => expect(addons.vikunja.open).toHaveBeenCalledWith('team'));
  });

  it('asks before disconnecting a remote store, then disconnects it', async () => {
    const addons = stubAddons([on()], { vikunjaStores: [mainStore, teamStore] });
    renderPage();
    const team = await screen.findByRole('listitem', { name: /team/ });
    fireEvent.click(within(team).getByRole('button', { name: 'Disconnect…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Disconnect team? Agents stop using these lists. The lists stay on that server.')).toBeTruthy();
    expect(addons.vikunja.disconnect).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await vi.waitFor(() => expect(addons.vikunja.disconnect).toHaveBeenCalledWith('team'));
  });

  it('remote only: no Copy password, and Run on this Mac', async () => {
    const addons = stubAddons([vikunjaListing(false, false, { listStores: true, remoteOnly: true })], { vikunjaStores: [teamStore] });
    renderPage();
    await screen.findByRole('listitem', { name: /team/ });
    expect(screen.queryByRole('button', { name: 'Copy password' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Get' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run on this Mac' }));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith('vikunja'));
  });

  it('says other stores stay when turning this Mac’s server off', async () => {
    stubAddons([on()], { vikunjaStores: [mainStore, teamStore] });
    renderPage();
    await screen.findByRole('listitem', { name: /team/ });
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    expect(await screen.findByText('Vikunja on this Mac stops. Your other list stores stay connected.')).toBeTruthy();
  });

  it('says in the Remove sheet that other stores’ connections go, only when there are some', async () => {
    stubAddons([on()], { vikunjaStores: [mainStore, teamStore] });
    renderPage();
    await screen.findByRole('listitem', { name: /team/ });
    fireEvent.click(screen.getByRole('button', { name: /Remove and delete data/ }));
    expect(await screen.findByText(/Connections to your other list stores are removed too\. Their lists stay on those servers\./)).toBeTruthy();
    cleanup();
    stubAddons([on()], { vikunjaStores: [mainStore] });
    renderPage();
    await screen.findByRole('listitem', { name: /main/ });
    fireEvent.click(screen.getByRole('button', { name: /Remove and delete data/ }));
    await screen.findByRole('dialog');
    expect(screen.queryByText(/Connections to your other list stores/)).toBeNull();
  });

  it('opens the connect sheet', async () => {
    stubAddons([on()], { vikunjaStores: [mainStore] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a list store' }));
    expect(await screen.findByRole('dialog', { name: 'Connect a list store' })).toBeTruthy();
  });
});

describe('remote-only Todo lists in the store', () => {
  it('reads as connected', () => {
    const item = addonStoreItem(vikunjaListing(false, false, { listStores: true, remoteOnly: true }), null, null);
    expect(item.state).toEqual({ kind: 'view', line: 'Connected', tone: 'ok', ours: true });
  });
});
