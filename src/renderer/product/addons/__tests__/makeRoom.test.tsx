import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assessAddonFit, type AddonHostFacts } from '../../../../shared/addonFit';
import type { AddonInstallSnapshot, AddonListing } from '../../../../shared/types/addons';
import { AddonDetail } from '../AddonDetail';
import { AddonInstallProgress } from '../AddonInstallProgress';
import { actualListing, bitwardenListing, lightragListing, listing, localWorkspace, n8nListing, stubAddons, vikunjaListing } from './addonFixtures';

// Make room on each add-on's page (ADR 0055 §3): the offer, the wait for agent work, what to turn
// off when the Mac can't spare the memory, and Try again after a failure.

vi.mock('../../assistantStack', () => ({
  useAssistantStackLifecycle: () => ({ phase: 'ready' }),
  useAssistantStackStatus: (): null => null,
}));

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const shortOf = (base: AddonListing, facts: Partial<AddonHostFacts> = {}): AddonListing => {
  const all = { ...base.facts, usedMiB: 12200, ...facts };
  return { ...base, facts: all, fit: assessAddonFit(base.entry, all) };
};

function renderPage(l: AddonListing) {
  const started = vi.fn();
  render(<AddonDetail id={l.entry.id} onBack={() => undefined} onInstallStarted={started} />);
  return started;
}

const work = [{ id: 'c1', kind: 'chat' as const, title: 'A chat', detail: 'Replying' }];
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

const GETS: Array<[string, AddonListing, Record<string, unknown>]> = [
  ['LightRAG', lightragListing(), { makeRoom: true }],
  ['n8n', n8nListing(), { makeRoom: true }],
  ['Bitwarden', bitwardenListing(), { makeRoom: true }],
  ['Actual', actualListing(), { access: 'read', makeRoom: true }],
];

describe.each(GETS)('%s when the engine is too small', (_name, base, options) => {
  it('offers Make room and install, and says what it does', async () => {
    const addons = stubAddons([shortOf(base)]);
    const started = renderPage(base);
    expect(await screen.findByText(/^Making room gives the container engine \d+ GB\. Your assistant pauses/)).toBeTruthy();
    fireEvent.click(button('Make room and install'));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith(base.entry.id, options));
    expect(started).toHaveBeenCalled();
  });

  it('waits for a chat reply to finish before it restarts anything', async () => {
    const addons = stubAddons([shortOf(base)], { work });
    renderPage(base);
    fireEvent.click(await screen.findByRole('button', { name: 'Make room and install' }));
    expect(await screen.findByText(/^Agent work is running\./)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(5000);
    expect(addons.install).not.toHaveBeenCalled();
    addons.runningWork.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(addons.install).toHaveBeenCalledExactlyOnceWith(base.entry.id, options);
  });

  it('offers nothing on system Docker, and names what to turn off', async () => {
    stubAddons([shortOf(base, { engineResizable: false }), listing({}, true), actualListing(true), n8nListing(true)].filter((l, i) => i === 0 || l.entry.id !== base.entry.id));
    renderPage(base);
    expect(await screen.findByText(/^Turn off .+, which reserves? \d\.\d GB, to free enough memory/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Make room/ })).toBeNull();
    expect(button('Get').disabled).toBe(true);
  });

  it('offers nothing when the stack is on another computer', async () => {
    stubAddons([shortOf(base, { engineMiB: 0, usedMiB: 0, hostMiB: 0, engineResizable: false, measured: false })]);
    renderPage(base);
    expect((await screen.findByRole('button', { name: 'Get' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: /^Make room/ })).toBeNull();
  });
});

describe('Turn on when the engine is too small', () => {
  it('makes room for n8n with workflows kept, through the install', async () => {
    const addons = stubAddons([shortOf(n8nListing(false, true))]);
    renderPage(n8nListing());
    expect(await screen.findByText(/^Making room gives the container engine/)).toBeTruthy();
    fireEvent.click(button('Make room and turn on'));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith('n8n', { makeRoom: true }));
    expect(addons.start).not.toHaveBeenCalled();
  });

  it('makes room for Bitwarden with accounts connected', async () => {
    const addons = stubAddons([shortOf(bitwardenListing())], {
      bitwarden: {
        enabled: false,
        accounts: [{ slug: 'home', mode: 'cloud', scope: 'folder:Agent', unlock: 'manual', state: 'locked', error: null, retryAfter: null, file: null, canDisconnect: true }],
        requests: [],
        statusError: null,
        requestsError: null,
        signInBrowser: false,
      },
    });
    renderPage(bitwardenListing());
    fireEvent.click(await screen.findByRole('button', { name: 'Make room and turn on' }));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith('bitwarden', { makeRoom: true }));
  });

  it('makes room for Actual’s server with budgets kept', async () => {
    const addons = stubAddons([shortOf(actualListing())], {
      actual: { enabled: false, local: false, localSetUp: true, budgets: [], statusError: null },
    });
    renderPage(actualListing());
    fireEvent.click(await screen.findByRole('button', { name: 'Make room and turn on' }));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith('actual', { access: 'read', makeRoom: true }));
  });

  it('says so on Twenty’s Turn on too', async () => {
    stubAddons([shortOf(listing())], { workspaces: [localWorkspace()] });
    renderPage(listing());
    expect(await screen.findByRole('button', { name: 'Make room and turn on' })).toBeTruthy();
    expect(screen.getByText(/^Making room gives the container engine/)).toBeTruthy();
  });

  it('starts n8n as before when it fits', async () => {
    const addons = stubAddons([n8nListing(false, true)]);
    renderPage(n8nListing());
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    await vi.waitFor(() => expect(addons.start).toHaveBeenCalledWith('n8n'));
    expect(addons.install).not.toHaveBeenCalled();
  });
});

describe('when the Mac can’t spare the memory', () => {
  const full = { hostMiB: 16384, engineMiB: 12288 };

  it('names the add-on to turn off', async () => {
    stubAddons([shortOf(lightragListing(), { ...full, usedMiB: 10016 }), n8nListing(true), actualListing(true)]);
    renderPage(lightragListing());
    expect(await screen.findByText('Turn off n8n, which reserves 1.0 GB, to free enough memory for LightRAG.')).toBeTruthy();
    expect(button('Get').disabled).toBe(true);
  });

  it('says when nothing would free enough', async () => {
    stubAddons([shortOf(lightragListing(), { ...full, usedMiB: 11000 }), bitwardenListing(true)]);
    renderPage(lightragListing());
    expect(await screen.findByText('Turning off your other add-ons wouldn’t free enough memory for LightRAG.')).toBeTruthy();
  });

  it('names one for Todo lists, whose install doesn’t make room', async () => {
    stubAddons([shortOf(vikunjaListing()), n8nListing(true)]);
    renderPage(vikunjaListing());
    expect(await screen.findByText(/^Turn off n8n, which reserves 1\.0 GB/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Make room/ })).toBeNull();
  });
});

describe('Try again after making room failed', () => {
  const failed: AddonInstallSnapshot = {
    id: 'lightrag',
    kind: 'install',
    steps: [{ id: 'check', status: 'error' }, { id: 'start', status: 'pending' }, { id: 'setup', status: 'pending' }],
    done: false,
    error: { step: 'check', message: 'The engine is back at its old size.', logTail: [] },
  };

  it('makes room again, and its label says so', async () => {
    const addons = stubAddons([shortOf(lightragListing())], { current: failed });
    render(<AddonInstallProgress id="lightrag" onDone={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Make room and try again' }));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith('lightrag', { makeRoom: true }));
  });

  it('only installs once it fits', async () => {
    const addons = stubAddons([lightragListing()], { current: failed });
    render(<AddonInstallProgress id="lightrag" onDone={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(addons.install).toHaveBeenCalledWith('lightrag'));
  });
});
