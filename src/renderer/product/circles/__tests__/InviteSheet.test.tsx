import React, { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CirclesState } from '../../../../../packages/circles/src/shared/types';
import { BO, CIRCLE_KEY as KEY, ME, circleMember, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { InviteSheet, useInviteHints } from '../InviteSheet';
import { useCirclesState } from '../useCircles';

const getState = vi.fn();
const createInvite = vi.fn();
const inviteHints = vi.fn();
const inviteCode = vi.fn();
const revokeInvite = vi.fn();
const push = vi.hoisted(() => ({ current: null as ((state: unknown) => void) | null }));

stubElectronAPI({
  circles: {
    getState: (...args: unknown[]) => getState(...args),
    createInvite: (...args: unknown[]) => createInvite(...args),
    inviteHints: (...args: unknown[]) => inviteHints(...args),
    inviteCode: (...args: unknown[]) => inviteCode(...args),
    revokeInvite: (...args: unknown[]) => revokeInvite(...args),
    onState: (cb: (state: unknown) => void) => {
      push.current = cb;
      return (): void => undefined;
    },
  },
});

const CODE = 'yrb7ei1ng-the-rest-of-the-code';
const mine = 'f'.repeat(64);
const theirs = 'e'.repeat(64);

const ada = circleMember({ identity: ME, name: 'Ada', role: 'admin', isMe: true });
const bo = circleMember({ identity: BO, name: 'Bo', online: false });
const admin = runningCircles({ circles: [circleSnapshot({ myRole: 'admin', members: [ada, bo] })] });

const open = (id: string) => ({ id, expires: Date.now() + 2 * 86_400_000, revoked: false, used: false });

function stateWith(patch: Partial<CirclesState>, ids: string[], admins = false): CirclesState {
  const members = admins ? [ada, { ...bo, role: 'admin' as const }] : [ada, bo];
  return runningCircles({ ...patch, circles: [circleSnapshot({ myRole: 'admin', members, invites: ids.map(open) })] });
}

/** The sheet as the Circle tab mounts it, with a button that opens it. */
function Host() {
  const state = useCirclesState();
  const circle = state.snapshot.circles[0];
  const hints = useInviteHints(circle?.key, state.inviteCodeIds);
  const [shown, setShown] = useState(false);
  if (!circle) return null;
  return (
    <>
      <button type="button" onClick={() => setShown(true)}>
        Invite someone
      </button>
      <InviteSheet circle={circle} circles={state} hints={hints} open={shown} onClose={() => setShown(false)} />
    </>
  );
}

async function openSheet(state: CirclesState) {
  getState.mockResolvedValue(state);
  inviteHints.mockResolvedValue({ success: true, state, hints: { [mine]: CODE.slice(0, 9) } });
  inviteCode.mockResolvedValue({ success: true, state, code: CODE });
  render(<Host />);
  fireEvent.click(await screen.findByRole('button', { name: 'Invite someone' }));
  return screen.getByRole('dialog', { name: 'Invite to Garden club' });
}

/** Replaces the page's clipboard with one whose writes run `write`. */
function clipboard(write: (text: string) => Promise<void>) {
  const writeText = vi.fn(write);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

beforeEach(() => vi.clearAllMocks());

describe('InviteSheet', () => {
  it('creates a code for a name, and keeps it behind the list once made', async () => {
    createInvite.mockResolvedValue({ success: true, state: admin, invite: { id: mine, code: 'yry-code', expires: Date.now() + 7 * 86_400_000, kept: true, stillOpen: 0 } });
    const sheet = await openSheet(admin);
    fireEvent.change(within(sheet).getByLabelText('Who is it for?'), { target: { value: 'Sam' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create code' }));
    expect((await within(sheet).findByLabelText('Invite code')).textContent).toBe('yry-code');
    expect(createInvite).toHaveBeenCalledWith({ key: KEY, label: 'Sam' });
    expect(within(sheet).getByText(/Copy it again from the list below/)).toBeTruthy();
  });

  it('takes an invite code away once it has been used', async () => {
    createInvite.mockResolvedValue({ success: true, state: admin, invite: { id: mine, code: 'yry-code', expires: Date.now() + 86_400_000, kept: true, stillOpen: 0 } });
    const sheet = await openSheet(admin);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create code' }));
    await within(sheet).findByLabelText('Invite code');
    act(() => push.current?.(stateWith({}, [mine])));
    expect(within(sheet).getByLabelText('Invite code')).toBeTruthy();
    const used = stateWith({}, []);
    used.snapshot.circles[0].invites = [{ ...open(mine), used: true }];
    act(() => push.current?.(used));
    expect(within(sheet).queryByLabelText('Invite code')).toBeNull();
  });

  it('names open invites by their label, and says which admins must be online', async () => {
    const sheet = await openSheet(stateWith({ inviteLabels: { [theirs]: 'Sam' } }, [theirs], true));
    expect(within(sheet).getByText(/when they use it: you or Bo/)).toBeTruthy();
    expect(within(within(sheet).getByRole('list', { name: 'Open invites' })).getByText('For Sam')).toBeTruthy();
  });

  it('shows a kept code masked until Show, and others without controls', async () => {
    const sheet = await openSheet(stateWith({ inviteLabels: { [mine]: 'Sam' }, inviteCodeIds: [mine] }, [mine, theirs]));
    const list = within(sheet).getByRole('list', { name: 'Open invites' });
    const row = (await within(list).findByText('For Sam · yrb7ei1ng…')).closest('li')!;
    expect(inviteHints).toHaveBeenCalledWith({ key: KEY });
    expect(inviteCode).not.toHaveBeenCalled();
    expect(sheet.textContent).not.toContain(CODE);

    const other = within(list).getByText(`Invite ${theirs.slice(0, 6)}`).closest('li')!;
    expect(within(other).queryByRole('button', { name: 'Show' })).toBeNull();
    expect(within(other).queryByRole('button', { name: 'Copy' })).toBeNull();
    expect(within(other).getByRole('button', { name: 'Revoke' })).toBeTruthy();

    fireEvent.click(within(row).getByRole('button', { name: 'Show' }));
    expect(await within(row).findByText(CODE)).toBeTruthy();
    expect(inviteCode).toHaveBeenCalledWith({ key: KEY, inviteId: mine });
    fireEvent.click(within(row).getByRole('button', { name: 'Hide' }));
    expect(within(row).queryByText(CODE)).toBeNull();
  });

  it('copies a kept code without showing it', async () => {
    const writeText = clipboard(async () => undefined);
    const sheet = await openSheet(stateWith({ inviteCodeIds: [mine] }, [mine]));
    const row = (await within(sheet).findByText('Invite yrb7ei1ng…')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Copy' }));
    expect(await within(row).findByRole('button', { name: 'Copied' })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(CODE);
    expect(row.textContent).not.toContain(CODE);
  });

  it('says so when the clipboard refuses a kept code', async () => {
    clipboard(async () => {
      throw new Error('Document is not focused.');
    });
    const sheet = await openSheet(stateWith({ inviteCodeIds: [mine] }, [mine]));
    const row = (await within(sheet).findByText('Invite yrb7ei1ng…')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Copy' }));
    expect(await within(sheet).findByText('Couldn’t copy the code.')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: 'Copied' })).toBeNull();
  });

  it('says so when the clipboard refuses a new code', async () => {
    const writeText = clipboard(async () => {
      throw new Error('Document is not focused.');
    });
    createInvite.mockResolvedValue({ success: true, state: admin, invite: { id: mine, code: 'yry-code', expires: Date.now() + 7 * 86_400_000, kept: true, stillOpen: 0 } });
    const sheet = await openSheet(admin);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create code' }));
    await within(sheet).findByLabelText('Invite code');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Copy invite code' }));
    expect(await within(sheet).findByText('Couldn’t copy the code.')).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith('yry-code');
    expect(within(sheet).getByRole('button', { name: 'Copy invite code' }).textContent).toBe('Copy');

    writeText.mockResolvedValue(undefined);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Copy invite code' }));
    expect(await within(sheet).findByText('Copied')).toBeTruthy();
    expect(within(sheet).queryByText('Couldn’t copy the code.')).toBeNull();
  });

  it('fetches no codes when this device keeps none', async () => {
    const sheet = await openSheet(stateWith({}, [theirs]));
    expect(within(sheet).getByText(`Invite ${theirs.slice(0, 6)}`)).toBeTruthy();
    expect(inviteHints).not.toHaveBeenCalled();
  });

  it('says before creating that a name replaces an open code', async () => {
    const sheet = await openSheet(stateWith({ inviteLabels: { [mine]: 'Sam' }, inviteCodeIds: [mine] }, [mine]));
    const name = within(sheet).getByLabelText('Who is it for?');
    expect(within(sheet).queryByText(/Replaces/)).toBeNull();
    fireEvent.change(name, { target: { value: ' sAM ' } });
    expect(within(sheet).getByText(/Replaces the open code for Sam\./)).toBeTruthy();
    expect(within(sheet).getByText(/stops working once an admin's device has seen the change/)).toBeTruthy();
    fireEvent.change(name, { target: { value: 'Samuel' } });
    expect(within(sheet).queryByText(/Replaces/)).toBeNull();
  });

  it('warns when the earlier code stayed open, and when this Mac couldn’t keep the new one', async () => {
    createInvite.mockResolvedValue({ success: true, state: admin, invite: { id: mine, code: CODE, expires: Date.now() + 86_400_000, kept: false, stillOpen: 1 } });
    const sheet = await openSheet(stateWith({ inviteCodeIds: [] }, []));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create code' }));
    expect(await within(sheet).findByText(/couldn’t keep the code/)).toBeTruthy();
    expect(within(sheet).getByText(/earlier code for this name is still open/)).toBeTruthy();
  });

  it('puts a kept code back behind Show when the sheet closes', async () => {
    createInvite.mockResolvedValue({ success: true, state: admin, invite: { id: theirs, code: 'fresh-code', expires: Date.now() + 86_400_000, kept: true, stillOpen: 0 } });
    const sheet = await openSheet(stateWith({ inviteCodeIds: [mine], inviteLabels: { [mine]: 'Sam' } }, [mine, theirs]));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create code' }));
    await within(sheet).findByLabelText('Invite code');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Invite someone' }));
    const reopened = screen.getByRole('dialog', { name: 'Invite to Garden club' });
    expect(within(reopened).queryByLabelText('Invite code')).toBeNull();
  });
});
