import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { ChatCrossingLedger, ChatCrossingsResult } from '../../../../shared/chatCrossingLedger';
import type { HermesConversationKind } from '../../../../shared/types/hermesChat';
import { RightInspector } from '../RightInspector';
import { ThreadHead } from '../ThreadHead';


const NOW = new Date(2026, 11, 9, 11, 0);
const at = (h: number, m: number) => new Date(2026, 11, 9, h, m).toISOString();
const SINCE = new Date(2026, 11, 9, 9, 0).toISOString();

let lists: Record<string, ChatCrossingLedger>;
const getCrossings = vi.fn(async ({ sessionId }: { sessionId: string }): Promise<ChatCrossingsResult> => ({
  success: true,
  crossings: lists[sessionId] ?? { since: SINCE, entries: [] },
}));
let changed: Array<() => void> = [];
let noted: Array<() => void> = [];

function head(sessionId: string | null, startedAt: string | null = at(10, 0), kind: HermesConversationKind = 'hermes') {
  return (
    <ThreadHead
      kind={kind}
      threadTitle="Lisbon trip"
      agent={null}
      agents={[]}
      channel={null}
      startedAt={startedAt}
      sessionId={sessionId}
      filed={false}
      branchedFrom={null}
      moveDisabledReason={null}
      dmTabs={null}
    />
  );
}

/** The ring's button: its name is the label, since the unseen width keeper is hidden from it. */
const ring = () => screen.getByRole('button', { name: /^(Nothing left|\d+ left|What left)$/ });
const popover = () => screen.queryByRole('dialog', { name: 'What left this chat' });

function openLeft(sessionId: string, startedAt: string | null = at(10, 0)) {
  const view = render(head(sessionId, startedAt));
  fireEvent.click(ring());
  return view;
}

const section = () => screen.getByRole('region', { name: 'What left this chat' });

describe('the boundary ring in the top bar (quiet start decision 13)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    changed = [];
    noted = [];
    lists = {
      s1: {
        since: SINCE,
        entries: [
          { destination: 'OpenRouter', kind: 'words', zone: 'outside', count: 2, lastAt: at(10, 42) },
          { destination: 'Search engines, through your search gate', kind: 'web-search', zone: 'outside', count: 3, lastAt: at(10, 44) },
          { destination: 'visitlisboa.example', kind: 'page-read', zone: 'outside', count: 1, lastAt: at(10, 42) },
          { destination: 'OpenRouter', kind: 'words-fallback', zone: 'outside', count: 1, lastAt: at(10, 44) },
          { destination: 'NEAR AI', kind: 'words', zone: 'edge', count: 1, lastAt: at(10, 50) },
        ],
      },
    };
    getCrossings.mockClear();
    stubElectronAPI({
      hermesChat: {
        getCrossings,
        onSessionsChanged: (fn: () => void) => {
          changed.push(fn);
          return (): void => undefined;
        },
        onInferenceNoted: (fn: () => void) => {
          noted.push(fn);
          return (): void => undefined;
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('groups what left by destination, with the ring, kinds, a count and the last time', async () => {
    openLeft('s1');
    const rows = await within(section()).findAllByRole('listitem');
    expect(getCrossings).toHaveBeenCalledWith({ sessionId: 's1' });
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^OpenRouterYour words and replies, Your words and replies, as a fallback3last /),
      expect.stringMatching(/^Search engines, through your search gateWeb searches3last /),
      expect.stringMatching(/^visitlisboa\.examplePage reads1last /),
      expect.stringMatching(/^NEAR AIYour words and replies1last /),
    ]);
    expect(within(rows[0]).getByRole('img', { name: 'Outside' })).toBeTruthy();
    expect(within(rows[3]).getByRole('img', { name: 'At the edge' })).toBeTruthy();
    expect(screen.getByText(/holds destinations and counts, never what was sent/)).toBeTruthy();
    expect(screen.queryByText(/Counted from/)).toBeNull();
  });

  it('opens the zones help page from About zones, closing the popover', async () => {
    openLeft('s1');
    await within(section()).findAllByRole('listitem');
    fireEvent.click(screen.getByRole('button', { name: 'About zones' }));
    expect(popover()).toBeNull();
    const help = screen.getByRole('dialog', { name: 'Inside and outside the boundary' });
    fireEvent.click(within(help).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog', { name: 'Inside and outside the boundary' })).toBeNull();
  });

  it('says so when nothing has left', async () => {
    openLeft('s2');
    expect(await within(section()).findByText('Nothing has left the boundary.')).toBeTruthy();
    expect(within(section()).queryAllByRole('listitem')).toHaveLength(0);
  });

  it('says which turns it doesn’t count in a chat older than the list', async () => {
    openLeft('s1', at(8, 0));
    expect(await screen.findByText(/^Counted from .*Earlier turns aren’t listed\.$/)).toBeTruthy();
  });

  it('claims nothing before the list began for an older chat, or one whose start isn’t known', async () => {
    const { unmount } = openLeft('s2', at(8, 0));
    expect(await within(section()).findByText(/^Nothing has left the boundary since .+\.$/)).toBeTruthy();
    unmount();
    openLeft('s2', null);
    expect(await within(section()).findByText(/^Nothing has left the boundary since .+\.$/)).toBeTruthy();
    expect(screen.getByText(/^Counted from /)).toBeTruthy();
  });

  it('empties when the chat is deleted, and adds a turn’s crossings when main notes them', async () => {
    openLeft('s1');
    expect(await within(section()).findAllByRole('listitem')).toHaveLength(4);

    lists.s1 = { since: SINCE, entries: [...lists.s1.entries, { destination: 'tap.example', kind: 'browser', zone: 'outside', count: 1, lastAt: at(10, 55) }] };
    await act(async () => {
      for (const fn of noted) fn();
    });
    expect(within(section()).getAllByRole('listitem')).toHaveLength(5);

    // Main deletes the chat's list with the chat, then says the chat list changed.
    delete lists.s1;
    await act(async () => {
      for (const fn of changed) fn();
    });
    expect(within(section()).queryAllByRole('listitem')).toHaveLength(0);
    expect(within(section()).getByText('Nothing has left the boundary.')).toBeTruthy();
  });

  it('reads Nothing left, then N left with an amber fill in the same place once something crosses', async () => {
    lists.s1 = { since: SINCE, entries: [] };
    render(head('s1'));
    expect(await screen.findByRole('button', { name: 'Nothing left' })).toBeTruthy();
    const quiet = ring();
    expect(quiet.className).not.toContain('is-out');
    expect(quiet.getAttribute('title')).toBe('What left this chat');
    expect(quiet.querySelector('svg.wb-zone-ring.is-inside')).toBeTruthy();
    // The head's actions come after the ring, past the spacer, so only the label changes.
    const order = () =>
      [...document.querySelectorAll('.wb-thread-head > *')].map((el) => el.className);

    const before = order();
    lists.s1 = { since: SINCE, entries: [{ destination: 'OpenRouter', kind: 'words', zone: 'outside', count: 2, lastAt: at(10, 42) }, { destination: 'NEAR AI', kind: 'words', zone: 'edge', count: 1, lastAt: at(10, 50) }] };
    await act(async () => {
      for (const fn of noted) fn();
    });

    const out = screen.getByRole('button', { name: '3 left' });
    expect(out).toBe(quiet);
    expect(out.className).toContain('is-out');
    expect(out.querySelector('svg.wb-zone-ring.is-outside')).toBeTruthy();
    expect(order()).toEqual(before);
    // The unseen widest label keeps the ring's width as its label changes.
    expect(out.querySelector('.wb-ring-label > span[aria-hidden="true"]')?.textContent).toBe('Nothing left');
  });

  it('opens What left this chat from the ring and closes it on a second click or Escape', async () => {
    render(head('s1'));
    expect(popover()).toBeNull();
    fireEvent.click(ring());
    expect(popover()).toBeTruthy();
    expect(ring().getAttribute('aria-expanded')).toBe('true');
    expect(await within(section()).findAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByRole('button', { name: '8 left' })).toBeTruthy();

    fireEvent.click(ring());
    expect(popover()).toBeNull();

    fireEvent.click(ring());
    expect(popover()).toBeTruthy();
    fireEvent.keyDown(popover() as HTMLElement, { key: 'Escape' });
    expect(popover()).toBeNull();
  });

  it('shows the ring in every open conversation and not in the empty composer', () => {
    for (const kind of ['hermes', 'dm', 'side', 'channel'] as const) {
      const { unmount } = render(head('s1', null, kind));
      expect(document.querySelector('.wb-thread-head button.wb-ring')).toBeTruthy();
      unmount();
    }
    getCrossings.mockClear();
    render(head(null));
    expect(document.querySelector('.wb-ring')).toBeNull();
    expect(getCrossings).not.toHaveBeenCalled();
  });

  it('says What left, not Nothing left, when the list can’t be read', async () => {
    getCrossings.mockResolvedValueOnce({ success: false, error: 'nope' } as ChatCrossingsResult);
    openLeft('s1');
    expect(await within(section()).findByText('Boundary couldn’t read this list.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'What left' }).className).not.toContain('is-out');
  });

  it('leaves the right panel without What left', () => {
    // The right panel is Who's here (ADR 0084 §3); What left is the ring.
    render(
      <RightInspector
        whosHere={<p>Who is here</p>}
        details={null}
        onBack={() => undefined}
        agents={[]}
        onAddToChannel={() => undefined}
      />
    );
    expect(screen.queryByText(/What left/)).toBeNull();
    expect(getCrossings).not.toHaveBeenCalled();
  });
});
