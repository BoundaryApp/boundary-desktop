import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CircleOfferView, CircleSnapshot } from '../../../../../../packages/circles/src/shared/types';
import type { OfferedService, SharedServicesView, SharingCircle } from '../../../../../../packages/circles/src/shared/sharedServices';
import { CircleSharedSection, sharedRows } from '../CircleShared';
import { resetAddonPageRequests, sharedRowId, useAddonPageRequest } from '../../../addons/addonNavigation';
import { shareWordsOf, TWENTY_WORDS, type ShareWords } from '../../../addons/SharedServices';
import { actualListing, vikunjaListing } from '../../../addons/__tests__/addonFixtures';

/** The catalog's words for the shareable add-ons, as CircleTab reads them. */
const WORDS: Record<string, ShareWords> = {
  twenty: TWENTY_WORDS,
  actual: shareWordsOf(actualListing().entry)!,
  vikunja: shareWordsOf(vikunjaListing().entry)!,
};

const twentyAt = (row: string) => ({ kind: 'addon', addon: 'twenty', title: 'Twenty', row });

const member = (identity: string, name: string, isMe = false) => ({ identity, name, role: 'member', isMe, online: true });

function circle(offers: Partial<CircleOfferView>[] = []): CircleSnapshot {
  return {
    key: 'c1',
    name: 'Family',
    myRole: 'member',
    members: [member('me', 'Me', true), member('ada', 'Ada'), member('bo', 'Bo')],
    invites: [],
    offers: offers.map((offer) => ({
      identity: 'ada',
      name: 'Ada',
      isMine: false,
      models: [{ id: 'qwen3', tools: true }],
      available: true,
      away: false,
      online: true,
      ...offer,
    })),
    needsUpdate: false,
    writable: true,
    format: 3,
  } as CircleSnapshot;
}

const mine: SharingCircle = {
  service: 'twenty.main',
  credential: 'member',
  ownerSignIn: null,
  handout: false,
  circle: 'c1',
  circleName: 'Family',
  offer: { levels: ['read', 'write'], away: false, available: true },
  members: [
    { identity: 'ada', name: 'Ada', level: 'write', callsToday: 3, offline: false },
    { identity: 'bo', name: 'Bo', level: null, callsToday: 0, offline: false },
  ],
};

const adas: OfferedService = {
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
  slug: 'ada-family',
  direct: false,
  trusted: false,
};

const view = (sharing: SharingCircle[] = [], offered: OfferedService[] = []): SharedServicesView => ({ sharing, offered });

afterEach(() => resetAddonPageRequests());

describe('sharedRows', () => {
  it('lists shared budgets and list stores beside Twenty, each opening its own add-on’s page (ADR 0076)', () => {
    const rows = sharedRows(
      circle([{ models: [] }]),
      view(
        [mine, { ...mine, service: 'actual.home', credential: 'instance' }, { ...mine, service: 'vikunja.main' }],
        [adas, { ...adas, service: 'vikunja.main', name: 'Todo lists' }],
      ),
      {},
      WORDS,
    );
    expect(rows.map((row) => [row.title, row.target])).toEqual([
      ['Your budget (home)', { kind: 'addon', addon: 'actual', title: 'Actual Budget', row: sharedRowId.sharing('actual.home', 'c1') }],
      ['Your Todo lists', { kind: 'addon', addon: 'vikunja', title: 'Todo lists', row: sharedRowId.sharing('vikunja.main', 'c1') }],
      ['Your Twenty', twentyAt(sharedRowId.sharing('twenty.main', 'c1'))],
      ['Ada’s Todo lists', { kind: 'addon', addon: 'vikunja', title: 'Todo lists', row: sharedRowId.offered({ ...adas, service: 'vikunja.main' }) }],
      ['Ada’s Twenty', twentyAt(sharedRowId.offered(adas))],
    ]);
    expect(rows[0].line).toBe('Changes allowed · 1 of 2 have access · 3 calls today · under your key');
    expect(rows[0].noAccess).toEqual({ names: ['Bo'], addon: 'actual', share: { service: 'actual.home', circle: 'c1' } });
  });

  it('names another add-on’s remote instance by its noun and slug', () => {
    const [row] = sharedRows(circle(), view([{ ...mine, service: 'vikunja.team' }]), {}, WORDS);
    expect(row.title).toBe('Your list (team)');
  });

  it('leaves out shares of an add-on the catalog doesn’t word', () => {
    const rows = sharedRows(circle(), view([{ ...mine, service: 'notes.main' }], [{ ...adas, service: 'notes.main', name: 'Notes' }]), {}, WORDS);
    expect(rows).toEqual([]);
  });

  it('describes this user’s workspace: what members may do, who has access, today’s calls and who has none', () => {
    const [row] = sharedRows(circle(), view([mine]), {}, WORDS);
    expect(row).toMatchObject({
      title: 'Your Twenty',
      line: 'Changes allowed · 1 of 2 have access · 3 calls today',
      online: null,
      target: twentyAt(sharedRowId.sharing('twenty.main', 'c1')),
      noAccess: { names: ['Bo'], addon: 'twenty', share: { service: 'twenty.main', circle: 'c1' } },
    });
  });

  it('names a hosted workspace and says members use this user’s key', () => {
    const hosted: SharingCircle = { ...mine, service: 'twenty.acme', credential: 'instance', offer: { levels: ['read'], away: false, available: true } };
    const [row] = sharedRows(circle(), view([hosted]), {}, WORDS);
    expect(row.title).toBe('Your Twenty (acme)');
    expect(row.line).toBe('Look things up only · 1 of 2 have access · 3 calls today · under your key');
  });

  it('says a paused workspace is paused, and leaves out one this user doesn’t share here', () => {
    const paused = { ...mine, offer: { ...mine.offer!, available: false } };
    const notShared: SharingCircle = { ...mine, service: 'twenty.acme', offer: null };
    const rows = sharedRows(circle(), view([paused, notShared, { ...mine, circle: 'c2' }]), {}, WORDS);
    expect(rows.map((row) => row.line)).toEqual(['Paused: members can’t use it']);
  });

  it('describes someone else’s workspace by whether this user’s agent uses it and the Circle’s level', () => {
    const hosted: OfferedService = { ...adas, service: 'twenty.acme', name: 'Twenty (acme)', credential: 'instance', levels: ['read'], slug: null };
    const rows = sharedRows(circle(), view([], [adas, hosted]), {}, WORDS);
    expect(rows.map((row) => [row.title, row.line])).toEqual([
      ['Ada’s Twenty', 'In your agent · Changes allowed'],
      ['Ada’s Twenty (acme)', 'Not in your agent · Look things up only · under Ada’s key'],
    ]);
    expect(rows[0].target).toEqual(twentyAt(sharedRowId.offered(adas)));
  });

  it('says when the provider is offline or has paused, offline first', () => {
    const rows = sharedRows(circle(), view([], [{ ...adas, online: false, available: false }, { ...adas, service: 'twenty.b', name: 'B', available: false }]), {}, WORDS);
    expect(rows.map((row) => row.line)).toEqual(['Ada has paused sharing it', 'Ada’s Mac is offline']);
  });

  it('lists models with their ids and whether this user trusts the provider', () => {
    const rows = sharedRows(
      circle([{}, { identity: 'bo', name: 'Bo', models: [{ id: 'a', tools: true }, { id: 'b', tools: false }] }]),
      view(),
      { ada: { trusted: true, private: false } },
      WORDS,
    );
    expect(rows.map((row) => [row.title, row.models, row.line, row.target])).toEqual([
      ['Ada’s model', 'qwen3', 'Trusted', { kind: 'inference', person: 'ada' }],
      ['Bo’s models', 'a, b', 'Not trusted yet', { kind: 'inference', person: 'bo' }],
    ]);
  });

  it('puts this user’s things first, then each person’s, Twenty before models', () => {
    const rows = sharedRows(
      circle([{ identity: 'me', name: 'Me', isMine: true }, {}, { identity: 'bo', name: 'Bo' }]),
      view([mine], [{ ...adas, provider: 'bo', providerName: 'Bo' }, adas]),
      {},
      WORDS,
    );
    expect(rows.map((row) => row.title)).toEqual(['Your Twenty', 'Your model', 'Ada’s Twenty', 'Ada’s model', 'Bo’s Twenty', 'Bo’s model']);
  });

  it('leaves out an offer with no models', () => {
    expect(sharedRows(circle([{ models: [] }]), view(), {}, WORDS)).toEqual([]);
  });
});

describe('CircleSharedSection', () => {
  it('opens Twenty’s page at the row', () => {
    const { result } = renderHook(() => useAddonPageRequest());
    render(<CircleSharedSection circle={circle()} view={view([], [adas])} providers={{}} words={WORDS} />);
    act(() => fireEvent.click(screen.getByRole('button', { name: /^Ada’s Twenty \(opens on Twenty’s page\) In your agent/ })));
    expect(result.current).toMatchObject({ addon: 'twenty', row: sharedRowId.offered(adas), share: null, seq: 1 });
  });

  it('opens Inference at the provider for a model', () => {
    const opened = vi.fn();
    window.addEventListener('boundary:open-inference', opened);
    render(<CircleSharedSection circle={circle([{}])} view={view()} providers={{}} words={WORDS} />);
    fireEvent.click(screen.getByRole('button', { name: /^Ada’s model \(opens in Inference\)/ }));
    expect((opened.mock.calls[0][0] as CustomEvent).detail).toEqual({ person: 'ada' });
    window.removeEventListener('boundary:open-inference', opened);
  });

  it('opens Actual’s page at a budget row, and Give access… there opens its share sheet', () => {
    const { result } = renderHook(() => useAddonPageRequest());
    const home: SharingCircle = { ...mine, service: 'actual.home', credential: 'instance' };
    render(<CircleSharedSection circle={circle()} view={view([home])} providers={{}} words={WORDS} />);
    act(() => fireEvent.click(screen.getByRole('button', { name: /^Your budget \(home\) \(opens on Actual Budget’s page\)/ })));
    expect(result.current).toMatchObject({ addon: 'actual', row: sharedRowId.sharing('actual.home', 'c1'), share: null });
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Give access…' })));
    expect(result.current).toMatchObject({ addon: 'actual', share: { service: 'actual.home', circle: 'c1' }, row: null });
  });

  it('names who has no access, and Give access… opens the share sheet at this Circle', () => {
    const { result } = renderHook(() => useAddonPageRequest());
    render(<CircleSharedSection circle={circle()} view={view([mine])} providers={{}} words={WORDS} />);
    expect(screen.getByText('Bo has no access yet.')).toBeTruthy();
    const give = screen.getByRole('button', { name: 'Give access…', description: 'Bo has no access yet.' });
    act(() => fireEvent.click(give));
    // Only the sheet: focusing the row as well would take focus from it.
    expect(result.current).toMatchObject({ share: { service: 'twenty.main', circle: 'c1' }, row: null });
  });

  it('is left out when nothing is shared and this user can’t share Twenty here', () => {
    const { container } = render(<CircleSharedSection circle={circle()} view={view()} providers={{}} words={WORDS} />);
    expect(container.textContent).toBe('');
  });

  it('offers Share Twenty… when nothing is shared but this Mac’s Twenty could be', () => {
    const { result } = renderHook(() => useAddonPageRequest());
    render(<CircleSharedSection circle={circle()} view={view([{ ...mine, offer: null }])} providers={{}} words={WORDS} />);
    expect(screen.getByText(/Nothing is shared in Family\./)).toBeTruthy();
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Share Twenty…' })));
    expect(result.current.share).toEqual({ service: 'twenty.main', circle: 'c1' });
  });
});
