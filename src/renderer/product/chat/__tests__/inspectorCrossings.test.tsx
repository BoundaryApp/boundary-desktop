import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { ChatCrossingLedger, ChatCrossingsResult } from '../../../../shared/chatCrossingLedger';
import type { ProjectSourcesRailProps } from '../ProjectSourcesRail';
import { RightInspector } from '../RightInspector';

const projectTab: Omit<ProjectSourcesRailProps, 'role'> = {
  project: null,
  inspect: null,
  connecting: false,
  rpcAvailable: true,
  onChangeFolder: (): void => undefined,
  onChooseFolder: (): void => undefined,
  onRevealHub: (): void => undefined,
  onRevealSource: (): void => undefined,
  onRefreshIndex: (): void => undefined,
  onAddFolder: (): void => undefined,
  onRemoveSource: (): void => undefined,
};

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

function openLeft(threadId: string | null, chatStartedAt: string | null = at(10, 0)) {
  const view = render(
    <RightInspector
      centerMode="conversation"
      kind="hermes"
      activeChannel={null}
      activeAgent={null}
      agents={[]}
      threadId={threadId}
      chatStartedAt={chatStartedAt}
      projectTab={projectTab}
      onAddToChannel={() => undefined}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'What left' }));
  return view;
}

const section = () => screen.getByRole('region', { name: 'What left this chat' });

describe('What left this chat, in the inspector (boundary zones decision 10)', () => {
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

  it('says so when nothing has left, and for a chat with no session yet', async () => {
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

  it('shows the tab in every open conversation, after Room or Agent and before Project', () => {
    openLeft(null);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['What left', 'Project']);
    expect(within(section()).getByText('Nothing has left the boundary.')).toBeTruthy();
    expect(getCrossings).not.toHaveBeenCalled();
  });
});
