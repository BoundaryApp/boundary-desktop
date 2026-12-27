import '../../../__tests__/asMac';
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OfferedService, SharedServicesView, SharingCircle } from '../../../../../packages/circles/src/shared/sharedServices';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { AddonDetail } from '../AddonDetail';
import { FromYourCircles, keyLine, SharedLine, ShareSheet } from '../SharedServices';
import { setStackCapabilitiesForTests } from '../../stackCapabilities';
import { SETUP_WAYS } from '../addonCopy';
import { actualListing, listing, localWorkspace, mainStore, stubAddons, teamStore, vikunjaListing } from './addonFixtures';
import { bosTwenty, circlesState, stubPendingServices, stubStartingCircles } from './circlesFixtures';

const ok = async () => ({ success: true as const });

function stubCircles(view: SharedServicesView = { sharing: [], offered: [] }) {
  const circles = {
    services: vi.fn(async () => ({ success: true, view })),
    serviceShare: vi.fn(ok),
    serviceStopSharing: vi.fn(ok),
    serviceUse: vi.fn(async () => ({ success: true, slug: 'ada-family' })),
    serviceStopUsing: vi.fn(ok),
    serviceAccess: vi.fn(ok),
    serviceOwnerLogin: vi.fn(ok),
  };
  stubElectronAPI({ circles });
  return circles;
}

const family: SharingCircle = {
  service: 'twenty.main',
  credential: 'member',
  ownerSignIn: null,
  handout: false,
  circle: 'c1',
  circleName: 'Family',
  offer: null,
  members: [
    { identity: 'bo', name: 'Bo', level: null, callsToday: 0, offline: false },
    { identity: 'cy', name: 'Cy', level: null, callsToday: 0, offline: false },
  ],
};

const offer: OfferedService = {
  circle: 'c1',
  circleName: 'Family',
  provider: 'ada',
  providerName: 'Ada',
  online: true,
  service: 'twenty.main',
  name: 'Twenty',
  credential: 'member',
  levels: ['read', 'write'],
  available: true,
  slug: null,
  direct: false,
  trusted: false,
};

describe('ShareSheet', () => {
  it('shares with every member able to look things up by default', async () => {
    const circles = stubCircles();
    const onClose = vi.fn();
    render(<ShareSheet circles={[family]} initial={null} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(circles.serviceShare).toHaveBeenCalledWith({ circle: 'c1', service: 'twenty.main', write: false, away: false, members: { bo: 'read', cy: 'read' } });
  });

  it('allows changes, gives one member them, takes another’s access away and keeps the Mac awake', async () => {
    const circles = stubCircles();
    render(<ShareSheet circles={[family]} initial={null} onClose={() => undefined} />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Members may' })).getByRole('radio', { name: 'Make changes' }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'What Bo may do' })).getByRole('radio', { name: 'Make changes' }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'What Cy may do' })).getByRole('radio', { name: 'No access' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep this Mac awake while Boundary is open' }));
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(circles.serviceShare).toHaveBeenCalled());
    expect(circles.serviceShare).toHaveBeenCalledWith({ circle: 'c1', service: 'twenty.main', write: true, away: true, members: { bo: 'write', cy: null } });
  });

  it('lowers a member’s changes to looking things up when the Circle no longer allows changes', async () => {
    const circles = stubCircles();
    const shared: SharingCircle = {
      ...family,
      offer: { levels: ['read', 'write'], away: false, available: true },
      members: [{ identity: 'bo', name: 'Bo', level: 'write', callsToday: 3, offline: false }],
    };
    render(<ShareSheet circles={[shared]} initial="c1" onClose={() => undefined} />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Members may' })).getByRole('radio', { name: 'Look things up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(circles.serviceShare).toHaveBeenCalled());
    expect(circles.serviceShare).toHaveBeenCalledWith({ circle: 'c1', service: 'twenty.main', write: false, away: false, members: { bo: 'read' } });
  });

  it('shows the error and stays open when sharing fails', async () => {
    const circles = stubCircles();
    circles.serviceShare.mockResolvedValueOnce({ success: false, error: 'Twenty isn’t running.' } as never);
    const onClose = vi.fn();
    render(<ShareSheet circles={[family]} initial={null} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByText('Twenty isn’t running.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('ShareSheet for a hosted workspace (ADR 0072 §3–4)', () => {
  const acme: SharingCircle = { ...family, service: 'twenty.acme', credential: 'instance' };
  const bothKeys = { hasReadKey: true, hasWriteKey: true };

  it('says changes appear under the provider’s key and that sharing needs this Mac awake with Boundary open', async () => {
    const circles = stubCircles();
    render(<ShareSheet circles={[acme]} initial={null} workspace="crm-acme" keys={bothKeys} onClose={() => undefined} />);
    expect(screen.getByRole('heading', { name: 'Share crm-acme with a Circle' })).toBeTruthy();
    expect(screen.getByText(/Their changes appear in Twenty under your key, not their names\./)).toBeTruthy();
    expect(screen.getByText(/Sharing works only while this Mac is awake with Boundary open\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(circles.serviceShare).toHaveBeenCalled());
    expect(circles.serviceShare).toHaveBeenCalledWith(expect.objectContaining({ service: 'twenty.acme' }));
  });

  it('asks for a read-only key, and won’t share, when only a read-write key is connected', () => {
    const circles = stubCircles();
    const onAddKey = vi.fn();
    render(
      <ShareSheet
        circles={[acme]}
        initial={null}
        workspace="crm-acme"
        keys={{ hasReadKey: false, hasWriteKey: true }}
        onAddKey={onAddKey}
        onClose={() => undefined}
      />
    );
    expect(screen.getByText(/Add a read-only key first\./)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Share' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add a read-only key…' }));
    expect(onAddKey).toHaveBeenCalled();
    expect(circles.serviceShare).not.toHaveBeenCalled();
  });

  it('won’t allow changes without a read-write key', async () => {
    const circles = stubCircles();
    render(
      <ShareSheet circles={[acme]} initial={null} workspace="crm-acme" keys={{ hasReadKey: true, hasWriteKey: false }} onClose={() => undefined} />
    );
    const makeChanges = within(screen.getByRole('radiogroup', { name: 'Members may' })).getByRole('radio', { name: 'Make changes' });
    expect((makeChanges as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(circles.serviceShare).toHaveBeenCalled());
    expect(circles.serviceShare).toHaveBeenCalledWith(expect.objectContaining({ write: false }));
  });
});

describe('SharedLine', () => {
  const shared: SharingCircle = {
    ...family,
    offer: { levels: ['read'], away: true, available: true },
    members: [
      { identity: 'bo', name: 'Bo', level: 'read', callsToday: 14, offline: false },
      { identity: 'cy', name: 'Cy', level: null, callsToday: 0, offline: false },
    ],
  };

  it('says who has access, today’s calls and how many have none', () => {
    stubCircles();
    render(<SharedLine circle={shared} onChange={() => undefined} />);
    expect(screen.getByText('Bo · Look things up · 14 calls today')).toBeTruthy();
    expect(screen.getByText('1 member has no access')).toBeTruthy();
    expect(screen.getByText('Keeps this Mac awake while Boundary is open')).toBeTruthy();
  });

  it('stops sharing in that Circle', async () => {
    const circles = stubCircles();
    render(<SharedLine circle={shared} onChange={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));
    await waitFor(() => expect(circles.serviceStopSharing).toHaveBeenCalledWith({ circle: 'c1', service: 'twenty.main' }));
  });
});

describe('FromYourCircles', () => {
  const props = { accessOf: () => 'read' as const };

  it('turns Use in my agent on with read access, and off again', async () => {
    const circles = stubCircles();
    const { rerender } = render(<FromYourCircles offered={[offer]} {...props} />);
    expect(screen.getByText('Adds its tools to every chat.')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use in my agent' }));
    await waitFor(() =>
      expect(circles.serviceUse).toHaveBeenCalledWith({ circle: 'c1', provider: 'ada', service: 'twenty.main', access: 'read' })
    );
    rerender(<FromYourCircles offered={[{ ...offer, slug: 'ada-family' }]} {...props} />);
    expect(screen.getByText('crm-ada-family')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Look things up' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use in my agent' }));
    await waitFor(() => expect(circles.serviceStopUsing).toHaveBeenCalledWith({ circle: 'c1', provider: 'ada', service: 'twenty.main' }));
  });

  it('says a member’s changes appear under the provider’s key when shared on the workspace’s own keys', () => {
    stubCircles();
    render(
      <FromYourCircles
        offered={[{ ...offer, credential: 'instance', slug: 'ada-family' }]}
        accessOf={() => 'read'}
      />
    );
    expect(screen.getByText(/Changes appear in Twenty under Ada’s key\./)).toBeTruthy();
  });

  it('says the agent asks before each change until the provider is Trusted', () => {
    stubCircles();
    const used = { ...offer, slug: 'ada-family' };
    const ask = /Your agent asks you before each change here until you mark Ada Trusted\./;
    const { rerender } = render(<FromYourCircles offered={[used]} accessOf={() => 'write'} />);
    expect(screen.getByText(ask)).toBeTruthy();
    rerender(<FromYourCircles offered={[{ ...used, trusted: true }]} accessOf={() => 'write'} />);
    expect(screen.queryByText(ask)).toBeNull();
    rerender(<FromYourCircles offered={[used]} accessOf={() => 'read'} />);
    expect(screen.queryByText(ask)).toBeNull();
  });

  it('shows a used workspace whose Circle is gone, with Stop using', async () => {
    const circles = stubCircles();
    const gone = { ...offer, circle: 'gone', circleName: '', providerName: '', slug: 'zed-test-r1', online: false, gone: true };
    render(<FromYourCircles offered={[gone]} {...props} />);
    expect(screen.getByText('Circle no longer here')).toBeTruthy();
    expect(screen.getByText('crm-zed-test-r1')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Use in my agent' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop using' }));
    await waitFor(() => expect(circles.serviceStopUsing).toHaveBeenCalledWith({ circle: 'gone', provider: 'ada', service: 'twenty.main' }));
  });

  it('says the provider is offline', () => {
    stubCircles();
    render(<FromYourCircles offered={[{ ...offer, online: false }]} {...props} />);
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.getByText('Calls say Ada’s Mac is offline until it’s back.')).toBeTruthy();
  });

  it('renders nothing with no offers', () => {
    stubCircles();
    const { container } = render(<FromYourCircles offered={[]} {...props} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('Twenty page with Circles', () => {
  it('lists a used Circle workspace under From your Circles, not as hosted', async () => {
    stubAddons([listing({}, true)], {
      workspaces: [localWorkspace(), localWorkspace({ slug: 'ada-family', local: false, url: 'http://host.docker.internal:41000' })],
    });
    stubCircles({ sharing: [family], offered: [{ ...offer, slug: 'ada-family' }] });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    expect(await screen.findByRole('heading', { name: 'From your Circles' })).toBeTruthy();
    expect(screen.queryByRole('listitem', { name: /^Hosted crm-ada-family/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Share with a Circle…' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { name: 'From your Circles' })).toHaveLength(1);
  });

  it('changes a used workspace’s access through Circles, which registers it again', async () => {
    stubAddons([listing({}, true)], {
      workspaces: [localWorkspace(), localWorkspace({ slug: 'ada-family', local: false, url: '', access: 'read' })],
    });
    const circles = stubCircles({ sharing: [], offered: [{ ...offer, slug: 'ada-family' }] });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: /’s .* in Family$/ });
    fireEvent.click(await within(row).findByRole('radio', { name: 'Make changes' }));
    await waitFor(() =>
      expect(circles.serviceAccess).toHaveBeenCalledWith({ circle: 'c1', provider: 'ada', service: 'twenty.main', access: 'write' })
    );
  });

  it('sends one access change for a double click while the first is saving', async () => {
    stubAddons([listing({}, true)], {
      workspaces: [localWorkspace(), localWorkspace({ slug: 'ada-family', local: false, url: '', access: 'read' })],
    });
    const circles = stubCircles({ sharing: [], offered: [{ ...offer, slug: 'ada-family' }] });
    circles.serviceAccess.mockReturnValue(new Promise(() => undefined) as never);
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: /’s .* in Family$/ });
    const write = await within(row).findByRole('radio', { name: 'Make changes' });
    fireEvent.click(write);
    await waitFor(() => expect(write).toHaveProperty('disabled', true));
    fireEvent.click(write);
    fireEvent.click(within(row).getByRole('radio', { name: 'Look things up' }));
    expect(circles.serviceAccess).toHaveBeenCalledTimes(1);
  });

  it('says so when a used workspace’s access change fails', async () => {
    stubAddons([listing({}, true)], {
      workspaces: [localWorkspace(), localWorkspace({ slug: 'ada-family', local: false, url: '', access: 'read' })],
    });
    const circles = stubCircles({ sharing: [], offered: [{ ...offer, slug: 'ada-family' }] });
    circles.serviceAccess.mockResolvedValueOnce({ success: false, error: 'Ada’s Mac isn’t reachable.' } as never);
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: /’s .* in Family$/ });
    fireEvent.click(await within(row).findByRole('radio', { name: 'Make changes' }));
    expect(await within(row).findByText('Ada’s Mac isn’t reachable.')).toBeTruthy();
  });

  it('shows a shared workspace beside the install and connect choices when nothing is set up here', async () => {
    stubAddons([listing()], { workspaces: [] });
    stubCircles({ sharing: [], offered: [offer] });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    expect(await screen.findByRole('heading', { name: 'From your Circles' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { name: 'From your Circles' })).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: 'Use in my agent' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Install' })).toBeTruthy();
    expect(screen.getByRole('button', { name: SETUP_WAYS.twenty.connectLabel })).toBeTruthy();
  });

  it('offers Share with a Circle… once Circles is running, after a first read while it was not', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace()] });
    const { circles, emit } = stubStartingCircles();
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('listitem', { name: /On this Mac/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Share with a Circle…' })).toBeNull();

    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'] }])));
    expect(await screen.findByRole('button', { name: 'Share with a Circle…' })).toBeTruthy();
  });

  it('stops saying a Circle’s provider is offline when they come online', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace()] });
    const { circles, emit } = stubStartingCircles([bosTwenty]);
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(1));
    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'], online: false }])));
    expect(await screen.findByText('Offline')).toBeTruthy();

    act(() => emit(circlesState('running', [{ key: 'c1', members: ['ada', 'bo'], online: true }])));
    await waitFor(() => expect(screen.queryByText('Offline')).toBeNull());
  });
});

describe('Twenty page after sharing', () => {
  const sharedFamily: SharingCircle = { ...family, offer: { levels: ['read'], away: false, available: true } };
  const renderPage = () => render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);

  it('keeps the Circle’s line when the read from before sharing answers last', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace()] });
    const { circles, answer, changed } = stubPendingServices();
    renderPage();
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(1));
    act(() => changed());

    await act(async () => answer(1, { sharing: [sharedFamily], offered: [] }));
    expect(await screen.findByRole('button', { name: 'Stop sharing' })).toBeTruthy();
    await act(async () => answer(0, { sharing: [family], offered: [] }));
    expect(screen.getByRole('button', { name: 'Stop sharing' })).toBeTruthy();
  });

  it('shows the line when the page opens again, without a services event', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace()] });
    const { circles, answer } = stubPendingServices();
    const first = renderPage();
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(1));
    await act(async () => answer(0, { sharing: [family], offered: [] }));
    expect(await screen.findByRole('button', { name: 'Share with a Circle…' })).toBeTruthy();
    first.unmount();

    renderPage();
    await waitFor(() => expect(circles.services).toHaveBeenCalledTimes(2));
    await act(async () => answer(1, { sharing: [sharedFamily], offered: [] }));
    expect(await screen.findByRole('button', { name: 'Stop sharing' })).toBeTruthy();
  });
});

describe('keyLine', () => {
  it('says whose key the member’s changes are made with', () => {
    expect(keyLine(offer)).toBe('uses your key');
    expect(keyLine({ ...offer, credential: 'instance' })).toBe('uses Ada’s key');
  });
});

describe('a hosted workspace on Twenty’s page', () => {
  const acme = localWorkspace({ slug: 'acme', local: false, url: 'https://crm.example.com', hasReadKey: false, hasWriteKey: true });

  it('offers sharing on the hosted row, and Add a read-only key… opens the connect sheet for that workspace', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace(), acme] });
    stubCircles({
      sharing: [family, { ...family, service: 'twenty.acme', credential: 'instance' }],
      offered: [],
    });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: /^Hosted crm-acme/ });
    fireEvent.click(within(row).getByRole('button', { name: 'Share with a Circle…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add a read-only key…' }));
    expect(await screen.findByRole('heading', { name: 'Connect crm-acme again' })).toBeTruthy();
    expect((screen.getByLabelText('Twenty address') as HTMLInputElement).value).toBe('https://crm.example.com');
  });
});

describe('making a hosted workspace’s read-only key', () => {
  const acme = localWorkspace({ slug: 'acme', local: false, url: 'https://crm.example.com', hasReadKey: false, hasWriteKey: true });

  it('offers it in the share sheet’s warning, which opens the sign-in sheet', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace(), acme] });
    stubCircles({ sharing: [{ ...family, service: 'twenty.acme', credential: 'instance' }], offered: [] });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: /^Hosted crm-acme/ });
    fireEvent.click(within(row).getByRole('button', { name: 'Share with a Circle…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Make one with the owner’s sign-in…' }));
    expect(await screen.findByRole('heading', { name: 'Make a read-only key for crm-acme' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /^Share crm-acme/ })).toBeNull();
  });

  it('offers it on a hosted row with only a read-write key, and Paste a key instead… opens the connect sheet', async () => {
    const both = localWorkspace({ slug: 'both', local: false, url: 'https://b.example.com', hasReadKey: true, hasWriteKey: true });
    stubAddons([listing({}, true)], { workspaces: [localWorkspace(), acme, both] });
    stubCircles({ sharing: [], offered: [] });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: /^Hosted crm-acme/ });
    const other = await screen.findByRole('listitem', { name: /^Hosted crm-both/ });
    expect(within(other).queryByRole('button', { name: 'Make a read-only key…' })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Make a read-only key…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Paste a key instead…' }));
    expect(await screen.findByRole('heading', { name: 'Connect crm-acme again' })).toBeTruthy();
  });

  it('shows no make button in the warning without a way to make the key', () => {
    stubCircles();
    render(
      <ShareSheet
        circles={[{ ...family, service: 'twenty.acme', credential: 'instance' }]}
        initial={null}
        workspace="crm-acme"
        keys={{ hasReadKey: false, hasWriteKey: true }}
        onClose={() => undefined}
      />
    );
    expect(screen.queryByRole('button', { name: 'Make one with the owner’s sign-in…' })).toBeNull();
  });
});

describe('disconnecting a shared hosted workspace', () => {
  it('asks to stop sharing it first', async () => {
    const acme = localWorkspace({ slug: 'acme', local: false, url: 'https://crm.example.com' });
    stubAddons([listing({}, true)], { workspaces: [localWorkspace(), acme] });
    stubCircles({
      sharing: [{ ...family, service: 'twenty.acme', credential: 'instance', offer: { levels: ['read'], away: false, available: true } }],
      offered: [],
    });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: /^Hosted crm-acme/ });
    fireEvent.click(within(row).getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByText('crm-acme is shared with Family. Stop sharing it there first.')).toBeTruthy();
    const dialog = screen.getByRole('dialog', { name: 'Disconnect crm-acme?' });
    expect((within(dialog).getByRole('button', { name: 'Disconnect' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('sharedToolSource', () => {
  it('finds the shared workspace from Hermes’s tool name', async () => {
    const { sharedToolSource } = await import('../SharedServices');
    const used = { ...offer, slug: 'ada-family' };
    expect(sharedToolSource('mcp__crm_ada_family__execute_tool', [used])).toBe(used);
    expect(sharedToolSource('mcp__crm_main__execute_tool', [used])).toBeNull();
    expect(sharedToolSource('mcp__crm_ada_family__execute_tool', [offer])).toBeNull();
  });

  it('finds any add-on’s shared instance by the agent entry the stack registered (ADR 0076)', async () => {
    const { sharedToolSource } = await import('../SharedServices');
    const budget = { ...offer, service: 'actual.home', slug: 'ada-family', entry: 'budget-ada-family' };
    expect(sharedToolSource('mcp__budget_ada_family__get_accounts', [budget])).toBe(budget);
    expect(sharedToolSource('mcp__crm_ada_family__execute_tool', [budget])).toBeNull();
  });

describe('FromYourCircles on a host without hostCallbacks', () => {
  const props = { accessOf: () => 'read' as const };

  it('cannot turn a workspace on, says why, and can still turn a used one off', async () => {
    setStackCapabilitiesForTests({ hostCallbacks: false });
    const circles = stubCircles();
    const { rerender } = render(<FromYourCircles offered={[offer]} {...props} />);
    expect(screen.getByText("Your agent runs on another computer, so it can't reach apps and services on this one.")).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Use in my agent' })).toHaveProperty('disabled', true);
    rerender(<FromYourCircles offered={[{ ...offer, slug: 'ada-family' }]} {...props} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use in my agent' }));
    await waitFor(() => expect(circles.serviceStopUsing).toHaveBeenCalled());
    expect(circles.serviceUse).not.toHaveBeenCalled();
  });
});
});

describe('member keys for a hosted workspace (ADR 0072 §3)', () => {
  const acme: SharingCircle = { ...family, service: 'twenty.acme', credential: 'instance', ownerSignIn: 'askable' };
  const LOGIN = { email: 'owner@example.com', password: 'owner-password-xyz' };

  const answerYes = () => {
    fireEvent.click(screen.getByRole('radio', { name: 'Yes' }));
    fireEvent.change(screen.getByLabelText('Owner’s email'), { target: { value: LOGIN.email } });
    fireEvent.change(screen.getByLabelText('Owner’s password'), { target: { value: LOGIN.password } });
  };

  it('asks whether the provider can sign in as an owner, and without it shares on the workspace’s keys', async () => {
    const circles = stubCircles();
    render(<ShareSheet circles={[acme]} initial={null} workspace="crm-acme" keys={{ hasReadKey: true, hasWriteKey: true }} onClose={() => undefined} />);
    expect(screen.getByText('Can you sign in to this workspace as an owner with an email and password?')).toBeTruthy();
    expect(screen.queryByLabelText('Owner’s password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(circles.serviceShare).toHaveBeenCalled());
    expect(circles.serviceOwnerLogin).not.toHaveBeenCalled();
  });

  it('checks and keeps the owner’s sign-in before sharing, with each member on a key of their own', async () => {
    const circles = stubCircles();
    const order: string[] = [];
    circles.serviceOwnerLogin.mockImplementation(async () => (order.push('login'), { success: true as const }));
    circles.serviceShare.mockImplementation(async () => (order.push('share'), { success: true as const }));
    const onClose = vi.fn();
    render(<ShareSheet circles={[acme]} initial={null} workspace="crm-acme" keys={{ hasReadKey: false, hasWriteKey: false }} onClose={onClose} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Yes' }));
    expect(screen.getByText(/each with a key of their own/)).toBeTruthy();
    expect(screen.queryByText(/Add a read-only key first\./)).toBeNull();
    expect((screen.getByRole('button', { name: 'Share' }) as HTMLButtonElement).disabled).toBe(true);
    answerYes();
    fireEvent.click(screen.getByRole('radio', { name: 'Make changes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(order).toEqual(['login', 'share']);
    expect(circles.serviceOwnerLogin).toHaveBeenCalledWith({ service: 'twenty.acme', ...LOGIN });
    expect(circles.serviceShare).toHaveBeenCalledWith(expect.objectContaining({ service: 'twenty.acme', write: true }));
  });

  it('shows a refused sign-in as a sentence and shares nothing', async () => {
    const circles = stubCircles();
    circles.serviceOwnerLogin.mockResolvedValueOnce({ success: false, error: 'Twenty refused the owner’s sign-in.' } as never);
    const onClose = vi.fn();
    render(<ShareSheet circles={[acme]} initial={null} workspace="crm-acme" keys={{ hasReadKey: true, hasWriteKey: true }} onClose={onClose} />);
    answerYes();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByText('Twenty refused the owner’s sign-in.')).toBeTruthy();
    expect(circles.serviceShare).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('doesn’t ask again once a sign-in is kept, nor where it can’t be offered', () => {
    stubCircles();
    const { unmount } = render(
      <ShareSheet circles={[{ ...acme, credential: 'member', ownerSignIn: 'saved' }]} initial={null} workspace="crm-acme" onClose={() => undefined} />
    );
    expect(screen.queryByText(/Can you sign in/)).toBeNull();
    expect(screen.getByText(/each with a key of their own/)).toBeTruthy();
    unmount();
    render(<ShareSheet circles={[{ ...acme, ownerSignIn: null }]} initial={null} workspace="crm-acme" keys={{ hasReadKey: true, hasWriteKey: true }} onClose={() => undefined} />);
    expect(screen.queryByText(/Can you sign in/)).toBeNull();
  });

  it('offers Sign in again on a shared row whose sign-in Twenty refused, with the same check', async () => {
    const circles = stubCircles();
    const shared: SharingCircle = {
      ...acme,
      credential: 'member',
      ownerSignIn: 'refused',
      offer: { levels: ['read'], away: false, available: true },
    };
    render(<SharedLine circle={shared} onChange={() => undefined} />);
    expect(screen.getByText('Each member has their own key')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    const sheet = screen.getByRole('dialog');
    const signIn = within(sheet).getByRole('button', { name: 'Sign in' }) as HTMLButtonElement;
    expect(signIn.disabled).toBe(true);
    fireEvent.change(within(sheet).getByLabelText('Owner’s email'), { target: { value: LOGIN.email } });
    fireEvent.change(within(sheet).getByLabelText('Owner’s password'), { target: { value: LOGIN.password } });
    circles.serviceOwnerLogin.mockResolvedValueOnce({ success: false, error: 'That account can’t manage roles or API keys in this workspace.' } as never);
    fireEvent.click(signIn);
    expect(await within(sheet).findByText('That account can’t manage roles or API keys in this workspace.')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(circles.serviceOwnerLogin).toHaveBeenLastCalledWith({ service: 'twenty.acme', ...LOGIN });
  });
});

describe('Works while I’m offline (ADR 0072 §7)', () => {
  const acme: SharingCircle = {
    ...family,
    service: 'twenty.acme',
    ownerSignIn: 'saved',
    handout: true,
    offer: { levels: ['read'], away: false, available: true },
    members: [
      { identity: 'bo', name: 'Bo', level: 'read', callsToday: 0, offline: true },
      { identity: 'cy', name: 'Cy', level: null, callsToday: 0, offline: false },
    ],
  };

  it('offers it to each member with access, says what removing them means, and sends each choice', async () => {
    const circles = stubCircles();
    render(<ShareSheet circles={[acme]} initial={null} workspace="crm-acme" onClose={() => undefined} />);
    expect(screen.getByText(/they keep access until this Mac next opens Circles/)).toBeTruthy();
    const bo = screen.getByRole('checkbox', { name: 'Works while I’m offline, for Bo' }) as HTMLInputElement;
    expect(bo.checked).toBe(true);
    expect(screen.queryByRole('checkbox', { name: 'Works while I’m offline, for Cy' })).toBeNull();

    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'What Cy may do' })).getByRole('radio', { name: 'Look things up' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Works while I’m offline, for Cy' }));
    fireEvent.click(bo);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(circles.serviceShare).toHaveBeenCalled());
    expect(circles.serviceShare).toHaveBeenCalledWith(
      expect.objectContaining({ members: { bo: 'read', cy: 'read' }, offline: { bo: false, cy: true } })
    );
  });

  it('isn’t offered where the workspace can’t hand keys out', () => {
    const circles = stubCircles();
    render(<ShareSheet circles={[{ ...acme, handout: false }]} initial={null} workspace="crm-acme" onClose={() => undefined} />);
    expect(screen.queryByRole('checkbox', { name: /Works while I’m offline/ })).toBeNull();
    expect(screen.queryByText(/next opens Circles/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    return waitFor(() => expect((circles.serviceShare.mock.calls[0] as unknown[])[0]).not.toHaveProperty('offline'));
  });

  it('tells the member their agent works while the provider’s Mac is off', () => {
    stubCircles();
    render(
      <FromYourCircles
        offered={[{ ...offer, service: 'twenty.acme', online: false, slug: 'ada-family', direct: true }]}
        accessOf={() => 'read'}
       
      />
    );
    expect(screen.getByText(/Works while Ada’s Mac is off/)).toBeTruthy();
  });
});

// ADR 0076: the same panel on every page of an add-on whose manifest has a `share` block.
describe('any shareable add-on’s page', () => {
  const budgetRow = {
    slug: 'home',
    server: 'local',
    local: true,
    syncId: 'home-1',
    access: 'read' as const,
    state: 'ok' as const,
  };
  const actualOverview = { enabled: true, local: true, localSetUp: true, budgets: [budgetRow], statusError: null as string | null };
  const homeSharing: SharingCircle = { ...family, service: 'actual.home', credential: 'instance' };
  const adasBudget: OfferedService = { ...offer, service: 'actual.work', name: 'Actual (work)', credential: 'instance' };
  const adasLists: OfferedService = { ...offer, service: 'vikunja.main', name: 'Todo lists' };

  it('offers Share with a Circle… on each budget, and its sheet says members’ changes appear under your key', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    const circles = stubCircles({ sharing: [homeSharing, family], offered: [] });
    render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: 'budget-home' });
    fireEvent.click(await within(row).findByRole('button', { name: 'Share with a Circle…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Share budget-home with a Circle' })).toBeTruthy();
    expect(dialog.textContent).toContain(
      'Members’ agents reach budget-home through this Mac, using its own key. You see what they look up and change. Their changes appear under your key, not their names. Sharing works only while this Mac is awake with Boundary open.'
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Share' }));
    await waitFor(() =>
      expect(circles.serviceShare).toHaveBeenCalledWith({ circle: 'c1', service: 'actual.home', write: false, away: false, members: { bo: 'read', cy: 'read' } })
    );
  });

  it('says the provider’s own agent can change the budget through its terminal only when changes are allowed on a budget they use at look things up', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    stubCircles({ sharing: [homeSharing], offered: [] });
    render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share with a Circle…' }));
    const dialog = await screen.findByRole('dialog');
    const TERMINAL = 'Allowing changes also lets your own agent change this budget through its terminal, even while its chats may only look things up.';
    expect(dialog.textContent).not.toContain(TERMINAL);
    fireEvent.click(within(within(dialog).getByRole('radiogroup', { name: 'Members may' })).getByRole('radio', { name: 'Make changes' }));
    expect(dialog.textContent).toContain(TERMINAL);
  });

  it('never says so for an add-on without listeners', async () => {
    stubAddons([vikunjaListing(true, true, { listStores: true })], { vikunjaStores: [mainStore] });
    stubCircles({ sharing: [{ ...family, service: 'vikunja.main' }], offered: [] });
    render(<AddonDetail id="vikunja" onBack={() => undefined} onInstallStarted={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share with a Circle…' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Members’ agents reach this Mac’s Todo lists through you.');
    fireEvent.click(within(within(dialog).getByRole('radiogroup', { name: 'Members may' })).getByRole('radio', { name: 'Make changes' }));
    expect(dialog.textContent).not.toContain('through its terminal');
  });

  it('asks for a remote list store owner’s username and password before sharing it, with no way around it', async () => {
    stubAddons([vikunjaListing(true, true, { listStores: true })], { vikunjaStores: [mainStore, teamStore] });
    const team: SharingCircle = { ...family, service: 'vikunja.team', ownerSignIn: 'required' };
    const circles = stubCircles({ sharing: [team], offered: [] });
    const order: string[] = [];
    circles.serviceOwnerLogin.mockImplementation(async () => (order.push('login'), { success: true as const }));
    circles.serviceShare.mockImplementation(async () => (order.push('share'), { success: true as const }));
    render(<AddonDetail id="vikunja" onBack={() => undefined} onInstallStarted={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share with a Circle…' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Sign in to todos-team as its owner. Boundary makes a key for each member, so Todo lists shows who made each change.');
    expect(within(dialog).queryByRole('radio', { name: 'No' })).toBeNull();
    expect(dialog.textContent).toContain('each with a key of their own');
    const share = within(dialog).getByRole('button', { name: 'Share' }) as HTMLButtonElement;
    expect(share.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Owner’s username'), { target: { value: 'owner' } });
    fireEvent.change(within(dialog).getByLabelText('Owner’s password'), { target: { value: 'owner-password-xyz' } });
    expect(share.disabled).toBe(false);
    fireEvent.click(share);
    await waitFor(() => expect(order).toEqual(['login', 'share']));
    expect(circles.serviceOwnerLogin).toHaveBeenCalledWith({ service: 'vikunja.team', email: 'owner', password: 'owner-password-xyz' });
  });

  it('shares nothing when the remote list store refuses the owner’s sign-in', async () => {
    stubAddons([vikunjaListing(true, true, { listStores: true })], { vikunjaStores: [mainStore, teamStore] });
    const circles = stubCircles({ sharing: [{ ...family, service: 'vikunja.team', ownerSignIn: 'required' }], offered: [] });
    circles.serviceOwnerLogin.mockResolvedValueOnce({ success: false, error: 'Vikunja refused that sign-in.' } as never);
    render(<AddonDetail id="vikunja" onBack={() => undefined} onInstallStarted={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share with a Circle…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Owner’s username'), { target: { value: 'owner' } });
    fireEvent.change(within(dialog).getByLabelText('Owner’s password'), { target: { value: 'wrong' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Share' }));
    expect(await within(dialog).findByText('Vikunja refused that sign-in.')).toBeTruthy();
    expect(circles.serviceShare).not.toHaveBeenCalled();
  });

  it('lists only that add-on’s offers under From your Circles, worded with its noun', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    stubCircles({ sharing: [], offered: [offer, adasBudget, adasLists] });
    render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    expect(await screen.findByRole('heading', { name: 'From your Circles' })).toBeTruthy();
    expect(screen.getByText('Budgets people share with you. Your agent reaches them through that person’s Mac.')).toBeTruthy();
    expect(screen.getAllByRole('checkbox', { name: 'Use in my agent' })).toHaveLength(1);
    expect(screen.getByRole('listitem', { name: 'Ada’s Actual (work) in Family' })).toBeTruthy();
  });

  it('keeps other add-ons’ offers and shares off Twenty’s page', async () => {
    stubAddons([listing({}, true)], { workspaces: [localWorkspace()] });
    stubCircles({ sharing: [family, homeSharing], offered: [adasBudget, adasLists] });
    render(<AddonDetail id="twenty" onBack={() => undefined} onInstallStarted={() => undefined} />);
    expect(await screen.findByRole('button', { name: 'Share with a Circle…' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Share with a Circle…' })).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: 'From your Circles' })).toBeNull();
  });

  it('shows the newer-stack sentence when Use in my agent is refused, and registers nothing', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    const circles = stubCircles({ sharing: [], offered: [adasBudget] });
    circles.serviceUse.mockResolvedValueOnce({ success: false, error: 'Using a shared budget needs a newer agent stack.' } as never);
    render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Use in my agent' }));
    expect(await screen.findByText('Using a shared budget needs a newer agent stack.')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Use in my agent' }) as HTMLInputElement).checked).toBe(false);
  });

  it('shows a used budget under its agent entry, says changes appear under the provider’s key, and changes its access through Circles', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    const circles = stubCircles({ sharing: [], offered: [{ ...adasBudget, slug: 'ada-family', entry: 'budget-ada-family', access: 'read' }] });
    render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: 'Ada’s Actual (work) in Family' });
    expect(within(row).getByText('budget-ada-family')).toBeTruthy();
    expect(row.textContent).toContain('Changes appear under Ada’s key.');
    expect(row.textContent).not.toContain('Twenty');
    fireEvent.click(within(row).getByRole('radio', { name: 'Make changes' }));
    await waitFor(() =>
      expect(circles.serviceAccess).toHaveBeenCalledWith({ circle: 'c1', provider: 'ada', service: 'actual.work', access: 'write' })
    );
  });

  it('labels a used budget by its slug, never as Twenty’s entry, when its agent entry is unknown', async () => {
    stubAddons([actualListing(true)], { actual: actualOverview });
    stubCircles({ sharing: [], offered: [{ ...adasBudget, slug: 'ada-family', access: 'write' }] });
    render(<AddonDetail id="actual" onBack={() => undefined} onInstallStarted={() => undefined} />);
    const row = await screen.findByRole('listitem', { name: 'Ada’s Actual (work) in Family' });
    expect(within(row).getByText('ada-family')).toBeTruthy();
    expect(row.textContent).not.toContain('crm-');
    expect(within(row).getByRole('radio', { name: 'Make changes' }).getAttribute('aria-checked')).toBe('true');
  });
});
