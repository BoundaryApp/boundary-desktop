import '../../../__tests__/asMac';
import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AddonInstallSnapshot, AddonListing } from '../../../../shared/types/addons';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { AddonDetail } from '../AddonDetail';
import { AddonUpdatePanel } from '../AddonUpdatePanel';
import { startStoppedAddon, useAddonListing } from '../useAddons';
import {
  actualListing,
  bitwardenListing,
  lightragListing,
  n8nListing,
  n8nOffer,
  listing as twentyListing,
  snapshot,
  stubAddons,
  undoneSnapshot,
  updateSnapshot,
  vikunjaListing,
} from './addonFixtures';

const n8n = (extra: Partial<AddonListing> = {}): AddonListing => ({ ...n8nListing(true), ...extra });
const restoreFailed = updateSnapshot('restore', 'error', {
  error: { step: 'restore', message: 'n8n 2.50.16 didn’t start. The earlier version of n8n didn’t start again.', logTail: ['port is in use'] },
});
const TREE = 'updates when Boundary updates its stack.';

const Live: React.FC<{ id: AddonListing['entry']['id']; onShowProgress(): void }> = ({ id, onShowProgress }) => {
  const current = useAddonListing(id);
  return current ? <AddonUpdatePanel listing={current} onShowProgress={onShowProgress} /> : null;
};

async function panel(shown: AddonListing, current: AddonInstallSnapshot | null = null) {
  const addons = stubAddons([shown], { current });
  const onShowProgress = vi.fn();
  await act(async () => {
    render(<Live id={shown.entry.id} onShowProgress={onShowProgress} />);
  });
  return { addons, onShowProgress };
}

const button = (name: string) => screen.queryByRole<HTMLButtonElement>('button', { name });
const has = (text: string) => expect(screen.getByText(text)).toBeTruthy();

describe('AddonUpdatePanel', () => {
  it('names the installed version and where new ones come from, with nothing on offer', async () => {
    await panel(n8n());
    expect(screen.getByRole('heading', { name: 'Updates' })).toBeTruthy();
    has('You have n8n 2.50.8. New versions appear here once they’re tested with your agent stack.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['an add-on that is off', n8nListing(false)],
    ['a version the stack’s files don’t name', n8n({ version: null })],
  ])('says only where new versions come from for %s', async (_, shown) => {
    await panel(shown);
    has('New versions appear here once they’re tested with your agent stack.');
  });

  it.each([
    ['one built from the stack’s tree', bitwardenListing(true), 'Bitwarden'],
    ['any add-on in a stack Boundary doesn’t manage', n8n({ updatable: false }), 'n8n'],
  ])('says %s updates with the stack', async (_, shown, name) => {
    await panel(shown);
    has(`${name} ${TREE}`);
    expect(screen.queryByText(/New versions/)).toBeNull();
  });

  describe('with a version on offer', () => {
    it('says what changed and what the update stops, and Update starts it once', async () => {
      const { addons } = await panel(n8n({ offer: n8nOffer }));
      has('Version 2.50.16 is available. You have 2.50.8.');
      expect(within(screen.getByRole('list')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(n8nOffer.summary);
      expect(screen.getByRole('link', { name: 'What changed' }).getAttribute('href')).toBe(n8nOffer.notes);
      has('n8n stops for about a minute. Workflows that are running end, and scheduled ones wait.');
      expect(button('Try again')).toBeNull();

      const update = button('Update')!;
      await act(async () => {
        fireEvent.click(update);
        fireEvent.click(update);
      });
      expect(addons.update.mock.calls).toEqual([['n8n']]);
      has('Updating to 2.50.16…');
    });

    it('shows no link without notes, and no list without a summary', async () => {
      await panel(n8n({ offer: { ...n8nOffer, notes: null, summary: [] } }));
      has('Version 2.50.16 is available. You have 2.50.8.');
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.queryByRole('list')).toBeNull();
    });

    it('leaves out the installed version when the stack’s files don’t name it', async () => {
      await panel(n8n({ version: null, offer: n8nOffer }));
      has('Version 2.50.16 is available.');
    });

    it.each([
      [twentyListing({}, true), 'Twenty'],
      [actualListing(true), 'Actual'],
      [lightragListing(true), 'LightRAG'],
      [vikunjaListing(true), 'Todo lists'],
    ])('says agents wait for %#', async (shown, name) => {
      await panel({ ...shown, offer: n8nOffer });
      has(`${name} ${name === 'Todo lists' ? 'stop' : 'stops'} for about a minute. Agents can’t use ${name === 'Todo lists' ? 'them until they’re' : 'it until it’s'} back.`);
    });

    it('can’t start while another add-on is being changed', async () => {
      const { addons } = await panel(n8n({ offer: n8nOffer }), snapshot('download', 'running'));
      expect(button('Update')!.disabled).toBe(true);
      has('Another add-on is being changed. Update n8n when that finishes.');
      // An ended failure holds nothing up.
      act(() => addons.emit(snapshot('setup', 'error', { error: { step: 'setup', message: 'It stopped.', logTail: [] } })));
      expect(button('Update')!.disabled).toBe(false);
    });

    it('can’t start while the add-on isn’t running', async () => {
      await panel(n8n({ offer: n8nOffer, stopped: true }));
      expect(button('Update')!.disabled).toBe(true);
      has('Start n8n, then update it.');
    });
  });

  it('shows a running update, with Show progress', async () => {
    const { onShowProgress } = await panel(n8n({ offer: n8nOffer }), updateSnapshot('download', 'running'));
    has('Updating to 2.50.16…');
    expect(button('Update')).toBeNull();
    fireEvent.click(button('Show progress')!);
    expect(onShowProgress).toHaveBeenCalledTimes(1);
  });

  it('is still updating while the earlier version is being put back', async () => {
    const s = updateSnapshot('restore', 'running');
    await panel(n8n(), { ...s, steps: s.steps.map((step) => (step.id === 'update' ? { ...step, status: 'error' } : step)) });
    has('Updating to 2.50.16…');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('goes back to the offer after a cancelled update', async () => {
    await panel(n8n({ offer: n8nOffer }), updateSnapshot('download', 'cancelled', { cancelled: true, done: true }));
    expect(button('Update')!.disabled).toBe(false);
  });

  describe('undone', () => {
    const UNDONE = 'The update to 2.50.16 was undone. n8n didn’t start with it, so version 2.50.8 is running again with your data.';

    it('says so from the run that has just ended, with its log and Try again', async () => {
      // No failure recorded, so the version is still on offer: Try again is the one way to start it.
      const { addons } = await panel(n8n({ offer: n8nOffer }), undoneSnapshot());
      expect(within(screen.getByRole('alert')).getByText(UNDONE)).toBeTruthy();
      expect(button('Update')).toBeNull();
      expect(screen.queryByText(/no such column/)).toBeNull();
      fireEvent.click(button('Show details')!);
      expect(screen.getByText(/n8n 2\.50\.16 started but wasn’t healthy\.\s+Error: no such column/)).toBeTruthy();
      fireEvent.click(button('Hide details')!);
      expect(screen.queryByText(/no such column/)).toBeNull();
      await act(async () => void fireEvent.click(button('Try again')!));
      expect(addons.update.mock.calls).toEqual([['n8n', { retry: '2.50.16' }]]);
      has('Updating to 2.50.16…');
    });

    it('says the same after a relaunch, from what was recorded, without a log', async () => {
      const { addons } = await panel(n8n({ updateUndone: { version: '2.50.16' } }));
      expect(within(screen.getByRole('alert')).getByText(UNDONE)).toBeTruthy();
      expect(button('Show details')).toBeNull();
      await act(async () => void fireEvent.click(button('Try again')!));
      expect(addons.update.mock.calls).toEqual([['n8n', { retry: '2.50.16' }]]);
    });

    it('doesn’t say the earlier version runs while the add-on is stopped, or name one it doesn’t know', async () => {
      await panel(n8n({ version: null, stopped: true, updateUndone: { version: '2.50.16' } }));
      has('The update to 2.50.16 was undone. n8n didn’t start with it, so the earlier version is back with your data.');
      expect(button('Try again')!.disabled).toBe(true);
      has('Start n8n, then update it.');
    });

    it('has no Try again once main can’t start that version', async () => {
      await panel(n8n(), undoneSnapshot());
      has(UNDONE);
      expect(button('Show details')).toBeTruthy();
      expect(button('Try again')).toBeNull();
    });

    it('gives way to a newer version once one is offered', async () => {
      await panel(n8n({ offer: { ...n8nOffer, version: '2.50.17' } }), undoneSnapshot());
      has('Version 2.50.17 is available. You have 2.50.8.');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps an older version on offer under it', async () => {
      await panel(n8n({ offer: { ...n8nOffer, version: '2.50.12' }, updateUndone: { version: '2.50.16' } }), undoneSnapshot());
      has(UNDONE);
      has('Version 2.50.12 is available. You have 2.50.8.');
      expect(button('Try again')).toBeTruthy();
      expect(button('Update')).toBeTruthy();
    });
  });

  it('says to quit and reopen Boundary when the earlier version didn’t start again either', async () => {
    await panel(n8n({ offer: n8nOffer, updateUndone: { version: '2.50.16' } }), restoreFailed);
    expect(
      within(screen.getByRole('alert')).getByText(
        'n8n couldn’t start again after the update to 2.50.16 failed. Quit and reopen Boundary to start version 2.50.8.'
      )
    ).toBeTruthy();
    fireEvent.click(button('Show details')!);
    expect(screen.getByText(/port is in use/)).toBeTruthy();
    expect(button('Try again')).toBeNull();
    expect(button('Update')).toBeNull();
  });

  it('forgets a failed restore once the stack has restarted', async () => {
    let ready: (value: boolean) => void = () => undefined;
    stubElectronAPI({
      assistantStack: {
        onReady: (cb: (value: boolean) => void) => {
          ready = cb;
          return (): void => undefined;
        },
      },
    });
    await panel(n8n({ updateUndone: { version: '2.50.16' } }), restoreFailed);
    // The health check can say ready again without a restart.
    await act(async () => ready(true));
    expect(screen.getByText(/couldn’t start again/)).toBeTruthy();
    await act(async () => ready(false));
    await act(async () => ready(true));
    expect(screen.queryByText(/couldn’t start again/)).toBeNull();
    expect(screen.getByText(/version 2\.50\.8 is running again/)).toBeTruthy();
  });

  it('forgets a failed restore once Start brought the add-on back', async () => {
    const { addons } = await panel(n8n({ stopped: true, updateUndone: { version: '2.50.16' } }), restoreFailed);
    addons.start.mockResolvedValueOnce({ success: false, error: 'It didn’t start.' });
    await act(async () => startStoppedAddon('n8n', 'n8n'));
    expect(screen.getByText(/couldn’t start again/)).toBeTruthy();
    addons.list.mockResolvedValue([n8n({ updateUndone: { version: '2.50.16' } })]);
    await act(async () => startStoppedAddon('n8n', 'n8n'));
    expect(screen.queryByText(/couldn’t start again/)).toBeNull();
    expect(button('Try again')!.disabled).toBe(false);
  });

  it('doesn’t offer the version it has just updated to while the listing is read again', async () => {
    await panel(n8n({ offer: n8nOffer }), updateSnapshot('update', 'done', { done: true }));
    has('You have n8n 2.50.16. New versions appear here once they’re tested with your agent stack.');
    expect(button('Update')).toBeNull();
  });

  it('keeps the failure and its log after another action on the page, and drops it on Turn off', async () => {
    stubAddons([{ ...vikunjaListing(true), offer: n8nOffer }], { current: undoneSnapshot({ id: 'vikunja' }) });
    await act(async () => {
      render(<AddonDetail id="vikunja" onBack={vi.fn()} onInstallStarted={vi.fn()} />);
    });
    await act(async () => void fireEvent.click(button('Copy password')!));
    expect(button('Show details')).toBeTruthy();
    await act(async () => void fireEvent.click(button('Turn off')!));
    // The sheet asks first.
    await act(async () => void fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Turn off' })));
    expect(button('Show details')).toBeNull();
  });

  it.each(['check', 'download', 'update'] as const)('says an update that ended at %s didn’t finish, not that it was undone', async (step) => {
    const { addons } = await panel(
      n8n({ offer: n8nOffer }),
      updateSnapshot(step, 'error', { error: { step, message: 'There isn’t enough disk space.', logTail: [] } })
    );
    const alert = within(screen.getByRole('alert'));
    expect(alert.getByText('The update to 2.50.16 didn’t finish.')).toBeTruthy();
    expect(alert.getByText('There isn’t enough disk space.')).toBeTruthy();
    expect(screen.queryByText(/undone/)).toBeNull();
    expect(button('Try again')).toBeNull();
    await act(async () => void fireEvent.click(button('Update')!));
    expect(addons.update.mock.calls).toEqual([['n8n']]);
  });

  it('shows why main refused to start one', async () => {
    const { addons } = await panel(n8n({ offer: n8nOffer }));
    addons.update.mockResolvedValue({ success: false, error: 'There’s no update for n8n now.' });
    await act(async () => void fireEvent.click(button('Update')!));
    has('There’s no update for n8n now.');
    expect(addons.list.mock.calls.length).toBeGreaterThan(1);
  });

  it.each([
    ['n8n', n8n({ offer: n8nOffer })],
    ['lightrag', { ...lightragListing(true), offer: n8nOffer }],
    ['vikunja', { ...vikunjaListing(true), offer: n8nOffer }],
    ['actual', { ...actualListing(true), offer: n8nOffer }],
    ['twenty', { ...twentyListing({}, true), offer: n8nOffer }],
  ] as const)('is on the %s page, which offers Show progress once while it updates', async (id, shown) => {
    const addons = stubAddons([shown]);
    const started = vi.fn();
    await act(async () => {
      render(<AddonDetail id={id} onBack={() => undefined} onInstallStarted={started} />);
    });
    expect(button('Update')).toBeTruthy();
    act(() => addons.emit(updateSnapshot('download', 'running', { id })));
    expect(screen.getAllByRole('button', { name: 'Show progress' })).toHaveLength(1);
    has('Updating');
    fireEvent.click(button('Show progress')!);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('leaves the add-on’s page usable after a failed update', async () => {
    stubAddons([n8n()], { current: undoneSnapshot() });
    await act(async () => {
      render(<AddonDetail id="n8n" onBack={() => undefined} onInstallStarted={() => undefined} />);
    });
    has('On');
    expect(button('Turn off')!.disabled).toBe(false);
  });

  it('marks an add-on whose earlier version didn’t come back', async () => {
    stubAddons([n8n()], { current: restoreFailed });
    await act(async () => {
      render(<AddonDetail id="n8n" onBack={() => undefined} onInstallStarted={() => undefined} />);
    });
    has('Update failed');
    expect(button('Turn off')!.disabled).toBe(false);
  });
});
