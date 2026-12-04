import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OfferedService, SharedServicesView, SharingCircle } from '../../../../../packages/circles/src/shared/sharedServices';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { AddonDetail } from '../AddonDetail';
import { FromYourCircles, keyLine, SharedLine, ShareSheet } from '../SharedTwenty';
import { setStackCapabilitiesForTests } from '../../stackCapabilities';
import { SETUP_WAYS } from '../addonCopy';
import { listing, localWorkspace, stubAddons } from './addonFixtures';
import { bosTwenty, circlesState, stubStartingCircles } from './circlesFixtures';

const ok = async () => ({ success: true as const });

function stubCircles(view: SharedServicesView = { sharing: [], offered: [] }) {
  const circles = {
    services: vi.fn(async () => ({ success: true, view })),
    serviceShare: vi.fn(ok),
    serviceStopSharing: vi.fn(ok),
    serviceUse: vi.fn(async () => ({ success: true, slug: 'ada-family' })),
    serviceStopUsing: vi.fn(ok),
  };
  stubElectronAPI({ circles });
  return circles;
}

const family: SharingCircle = {
  service: 'twenty.main',
  credential: 'member',
  circle: 'c1',
  circleName: 'Family',
  offer: null,
  members: [
    { identity: 'bo', name: 'Bo', level: null, callsToday: 0 },
    { identity: 'cy', name: 'Cy', level: null, callsToday: 0 },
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
      members: [{ identity: 'bo', name: 'Bo', level: 'write', callsToday: 3 }],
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
      { identity: 'bo', name: 'Bo', level: 'read', callsToday: 14 },
      { identity: 'cy', name: 'Cy', level: null, callsToday: 0 },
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
  const props = { accessOf: () => 'read' as const, accessSwitch: () => <span>access switch</span> };

  it('turns Use in my agent on with read access, and off again', async () => {
    const circles = stubCircles();
    const { rerender } = render(<FromYourCircles offered={[offer]} {...props} />);
    expect(screen.getByText('Adds its tools to every chat after a restart.')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use in my agent' }));
    await waitFor(() =>
      expect(circles.serviceUse).toHaveBeenCalledWith({ circle: 'c1', provider: 'ada', service: 'twenty.main', access: 'read' })
    );
    rerender(<FromYourCircles offered={[{ ...offer, slug: 'ada-family' }]} {...props} />);
    expect(screen.getByText('crm-ada-family')).toBeTruthy();
    expect(screen.getByText('access switch')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use in my agent' }));
    await waitFor(() => expect(circles.serviceStopUsing).toHaveBeenCalledWith({ circle: 'c1', provider: 'ada', service: 'twenty.main' }));
  });

  it('says a member’s changes appear under the provider’s key when shared on the workspace’s own keys', () => {
    stubCircles();
    render(
      <FromYourCircles
        offered={[{ ...offer, credential: 'instance', slug: 'ada-family' }]}
        accessOf={() => 'read'}
        accessSwitch={() => null}
      />
    );
    expect(screen.getByText(/Changes appear in Twenty under Ada’s key\./)).toBeTruthy();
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
    const { sharedToolSource } = await import('../SharedTwenty');
    const used = { ...offer, slug: 'ada-family' };
    expect(sharedToolSource('mcp__crm_ada_family__execute_tool', [used])).toBe(used);
    expect(sharedToolSource('mcp__crm_main__execute_tool', [used])).toBeNull();
    expect(sharedToolSource('mcp__crm_ada_family__execute_tool', [offer])).toBeNull();
  });

describe('FromYourCircles on a host without hostCallbacks', () => {
  const props = { accessOf: () => 'read' as const, accessSwitch: () => <span>access switch</span> };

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
