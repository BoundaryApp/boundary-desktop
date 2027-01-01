import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary, HermesRunningTurn } from '../../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';

import { ChatRail, railOrder, type ChatRailProps } from '../ChatRail';
import { RAIL_HERMES_LIMIT } from '../RailChatList';
import { setRunningTurnsForTests } from '../runningTurns';
import { setKanbanSnapshotForTests } from '../kanbanActivity';
import type { KanbanTaskSummary } from '../../../../shared/types/hermesKanban';
import { AllChatsPane } from '../AllChatsPane';
import { WhosHere } from '../WhosHere';

const hermes: AgentProfile = {
  slug: 'assistant',
  displayName: 'Hermes',
  handle: 'Hermes',
  role: 'Default agent on this machine.',
  builtIn: true,
  createdAt: '1970-01-01T00:00:00.000Z',
};
const ana: AgentProfile = {
  slug: 'ana',
  displayName: 'Ana',
  handle: 'Ana',
  role: 'Researcher',
  builtIn: false,
  createdAt: '2026-09-22T00:00:00.000Z',
};
const chat = (i: number, source = 'boundary'): HermesChatThreadSummary => ({
  id: `h${i}`,
  title: `Chat ${i}`,
  kind: 'hermes',
  agentSlug: 'assistant',
  source,
});
const room: ChannelRecord = {
  id: 'ch1',
  slug: 'research',
  title: 'research',
  sessionId: 's-room',
  memberSlugs: [],
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: '2026-09-23T00:00:00.000Z',
};

function renderRail(over: Partial<ChatRailProps> = {}) {
  const props: ChatRailProps = {
    projects: [],
    activeProjectId: null,
    centerMode: 'conversation',
    onOpenTask: vi.fn(),
    onOpenAllChats: vi.fn(),
    agents: [hermes, ana],
    activeThreadId: null,
    sameChat: (a, b) => Boolean(a && b && a === b),
    loadingThreads: false,
    hermesChats: [],
    onOpenThread: vi.fn(),
    onNewHermesChat: vi.fn(),
    error: null,
    ...over,
  };
  render(<ChatRail {...props} />);
  return props;
}

describe('ChatRail (ADR 0023)', () => {
  afterEach(() => cleanup());

  it('lists at most five Hermes chats, with source tags, then All Hermes chats…', () => {
    const props = renderRail({
      hermesChats: [chat(1, 'telegram'), chat(2), chat(3), chat(4), chat(5), chat(6), chat(7)],
    });
    expect(screen.getAllByRole('button', { name: /^Chat \d/ })).toHaveLength(RAIL_HERMES_LIMIT);
    expect(screen.queryByRole('button', { name: 'Chat 6' })).toBeNull();
    expect(within(screen.getByRole('button', { name: /Chat 1/ })).getByText('Telegram')).toBeTruthy();
    expect(within(screen.getByRole('button', { name: 'Chat 2' })).queryByText('App')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All Hermes chats…' }));
    expect(props.onOpenAllChats).toHaveBeenCalledWith('hermes');
  });

  it('offers to start a Hermes chat when there are none', () => {
    const props = renderRail();
    fireEvent.click(screen.getByRole('button', { name: 'Start a chat with Hermes' }));
    expect(props.onNewHermesChat).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'All Hermes chats…' })).toBeNull();
  });

  it("lists the main agent's chats under Chats, with no Go to rows, channels or agents (ADR 0084 §3, §8)", () => {
    const props = renderRail({ hermesChats: [chat(1)] });
    for (const name of ['All chats', /^Mentions/, /^Tasks/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    const text = document.querySelector('.wb-nav-scroll')?.textContent ?? '';
    expect(text).toContain('ChatsCtrl+N');
    for (const gone of ['Channels', 'Direct messages', 'Ana', 'All agents…']) expect(text).not.toContain(gone);
    fireEvent.click(screen.getByRole('button', { name: 'New Hermes chat' }));
    expect(props.onNewHermesChat).toHaveBeenCalled();
  });

  it('marks the open conversation', () => {
    renderRail({ hermesChats: [chat(1), chat(2)], activeThreadId: 'h2' });
    expect(screen.getByRole('button', { name: 'Chat 2' }).className).toContain('is-on');
    expect(screen.getByRole('button', { name: 'Chat 1' }).className).not.toContain('is-on');
  });

  it('marks no chat while the center shows something else', () => {
    renderRail({ hermesChats: [chat(1), chat(2)], activeThreadId: 'h2', centerMode: 'mentions' });
    expect(screen.getByRole('button', { name: 'Chat 2' }).className).not.toContain('is-on');
  });

  it('names the scope in the All chats link once there are projects', () => {
    const props = renderRail({ hermesChats: [chat(1)], projects: [{ id: 'p1', name: 'Taxes' }] as never });
    const link = screen.getByRole('button', { name: 'All chats in Home…' });
    expect(link.title).toBe('All chats in Home');
    fireEvent.click(link);
    expect(props.onOpenAllChats).toHaveBeenCalledWith('hermes');
  });

  it('walks Hermes rows, then channels, then DMs for ⌘[ / ⌘]', () => {
    expect(
      railOrder({
        hermesChats: [chat(1), chat(2), chat(3), chat(4), chat(5), chat(6)],
        channels: [room],
        personalities: [ana, { ...ana, slug: 'ben' }],
        standingDmByAgent: { ana: 'dm-ana' },
      })
    ).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 's-room', 'dm-ana']);
  });

  it('marks every row whose chat has a turn running', () => {
    setRunningTurnsForTests([
      { requestId: 'r1', sessionIds: ['h2'], agentSlug: null, startedAt: '2026-10-02T00:00:00Z' },
      { requestId: 'r2', sessionIds: ['s-room'], agentSlug: null, startedAt: '2026-10-02T00:00:00Z' },
      { requestId: 'r3', sessionIds: ['dm-ana'], agentSlug: 'ana', startedAt: '2026-10-02T00:00:00Z' },
    ]);
    renderRail({ hermesChats: [chat(1), chat(2)] });
    expect(screen.getAllByRole('img', { name: 'Hermes is working' })).toHaveLength(1);
    expect(within(screen.getByRole('button', { name: /Chat 2/ })).getByRole('img')).toBeTruthy();
    expect(within(screen.getByRole('button', { name: /Chat 1/ })).queryByRole('img')).toBeNull();
    setRunningTurnsForTests([]);
  });
});

describe('a held chat in the rail', () => {
  const held = (over: Partial<HermesRunningTurn> = {}): HermesRunningTurn => ({
    requestId: 'r1',
    sessionIds: ['h1'],
    agentSlug: null,
    startedAt: '2026-12-30T10:00:00Z',
    admission: 'held',
    ...over,
  });
  const line = { waitingFor: 'server' as const, position: 1, ahead: 1, limit: 1, runningSessionIds: [] as string[] };
  const runHeldTurnNow = vi.fn(async () => ({ success: true }));
  const row = () => screen.getByRole('button', { name: /Chat 1/ });
  const menu = () => act(async () => void fireEvent.contextMenu(row()));

  const realApi = window.electronAPI;
  beforeEach(() => {
    window.electronAPI = { ...realApi, hermesChat: { ...realApi?.hermesChat, runHeldTurnNow } } as never;
  });
  afterEach(() => {
    cleanup();
    setRunningTurnsForTests([]);
    window.electronAPI = realApi;
  });

  it('says Held, and not once it runs', () => {
    setRunningTurnsForTests([held()]);
    renderRail({ hermesChats: [chat(1)] });
    // The test-run driver finds a held chat's row by this.
    expect(row().getAttribute('data-row-chat')).toBeTruthy();
    expect(within(row()).getByText('Held')).toBeTruthy();
    expect(within(row()).getByRole('img').className).toContain('is-held');
    act(() => setRunningTurnsForTests([held({ admission: 'running' })]));
    expect(within(row()).queryByText('Held')).toBeNull();
  });

  it('offers Run now and Cancel on its context menu', async () => {
    setRunningTurnsForTests([held({ held: line })]);
    renderRail({ hermesChats: [chat(1)] });
    await menu();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Run now', 'Cancel']);
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: 'Run now' })));
    expect(runHeldTurnNow).toHaveBeenCalledWith({ requestId: 'r1' });
  });

  it('offers no Run now while it waits for a model switch', async () => {
    setRunningTurnsForTests([held({ held: { ...line, waitingFor: 'switch', model: 'big' } })]);
    renderRail({ hermesChats: [chat(1)] });
    await menu();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Cancel']);
  });

  it('has no menu on a chat that isn’t held', async () => {
    setRunningTurnsForTests([held({ admission: 'running' })]);
    renderRail({ hermesChats: [chat(1)] });
    await menu();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each([
    ['Shift+F10', { key: 'F10', shiftKey: true }],
    ['the menu key', { key: 'ContextMenu' }],
  ])('opens the menu from the keyboard with %s', async (_name, init) => {
    vi.useFakeTimers();
    try {
      setRunningTurnsForTests([held()]);
      renderRail({ hermesChats: [chat(1)] });
      row().focus();
      await act(async () => void fireEvent.keyDown(row(), init));
      expect(screen.getByRole('menuitem', { name: 'Cancel' })).toBeTruthy();
      await act(async () => void fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' }));
      // Focus goes back on a timer.
      await act(async () => void vi.advanceTimersByTime(1));
      expect(document.activeElement).toBe(row());
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves focus where a press outside the menu put it', async () => {
    vi.useFakeTimers();
    try {
      setRunningTurnsForTests([held()]);
      render(<textarea aria-label="Composer" />);
      renderRail({ hermesChats: [chat(1)] });
      await menu();
      await act(async () => void vi.advanceTimersByTime(1));
      const composer = screen.getByRole('textbox', { name: 'Composer' });
      await act(async () => {
        fireEvent.pointerDown(composer);
        composer.focus();
        fireEvent.pointerUp(composer);
        fireEvent.click(composer);
        vi.advanceTimersByTime(1);
      });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(composer);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('on the agent, channel and side-chat rows', () => {
    const rows: Array<[string, string, RegExp]> = [
      ['an agent', 's-ana', /^Ana/],
      ['a channel', 's-room', /research/],
      ['a side chat', 'side-1', /Pricing/],
    ];
    const renderList = () => {
      render(
        <WhosHere
          agents={[ana]}
          channels={[room]}
          threads={[
            { id: 's-ana', title: 'DM · Ana', kind: 'dm', agentSlug: 'ana' },
            { id: 'side-1', title: 'Pricing', kind: 'side', agentSlug: 'ana' },
          ]}
          standingDmByAgent={{ ana: 's-ana' }}
          projectId={null}
          scopeName="Home"
          activeThreadId={null}
          sameChat={(a, b) => a === b}
          onOpenAgent={vi.fn()}
          onOpenMainAgent={vi.fn()}
          onOpenChannel={vi.fn()}
          onOpenThread={vi.fn()}
          onNewChannel={vi.fn()}
          onNewAgent={vi.fn()}
          onOpenRoster={vi.fn()}
        />
      );
      const expand = screen.queryByRole('button', { name: 'Expand Ana' });
      if (expand) fireEvent.click(expand);
    };

    it.each(rows)('says Held on %s row and offers the same menu', async (_name, id, label) => {
      setRunningTurnsForTests([held({ sessionIds: [id], held: line })]);
      renderList();
      const target = screen.getAllByRole('button', { name: label }).find((el) => el.className.includes('wb-row'))!;
      expect(within(target).getByText('Held')).toBeTruthy();
      await act(async () => void fireEvent.contextMenu(target));
      expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Run now', 'Cancel']);
    });

    it('keeps the mark and leaves out Cancel on a post its channel shows', async () => {
      setRunningTurnsForTests([held({ sessionIds: ['s-room'], posted: true })]);
      renderList();
      const target = screen.getAllByRole('button', { name: /research/ }).find((el) => el.className.includes('wb-row'))!;
      expect(within(target).getByText('Held')).toBeTruthy();
      await act(async () => void fireEvent.contextMenu(target));
      expect(screen.queryByRole('menu')).toBeNull();
    });
  });

  it('says Held in All chats', () => {
    setRunningTurnsForTests([held()]);
    render(
      <AllChatsPane
        threads={[chat(1)]}
        agents={[hermes]}
        channels={[]}
        scopeOf={() => null}
        sameChat={(a, b) => a === b}
        onOpen={vi.fn()}
      />
    );
    expect(within(screen.getByRole('button', { name: /Chat 1/ })).getByText('Held')).toBeTruthy();
  });
});

describe('Working now (kanban tasks)', () => {
  const nowS = Math.floor(Date.now() / 1000);
  const boardTask = (over: Partial<KanbanTaskSummary> = {}): KanbanTaskSummary => ({
    id: 't_1',
    title: 'Audit dependency licenses',
    status: 'running',
    assignee: 'ana',
    workspaceKind: 'scratch',
    workspacePath: null,
    createdBySession: null,
    createdAt: nowS - 400,
    startedAt: nowS - 240,
    completedAt: null,
    lastHeartbeatAt: nowS - 3,
    claimExpires: nowS + 600,
    blockKind: null,
    failures: 0,
    ...over,
  });

  afterEach(() => {
    setKanbanSnapshotForTests({ available: false, tasks: [], checkedAt: 0 });
    cleanup();
  });

  it('is absent while nothing runs', () => {
    renderRail();
    expect(screen.queryByRole('region', { name: /working now/i })).toBeNull();
  });

  it('lists tasks that need you before running ones, and opens a task on click', () => {
    const onOpenTask = vi.fn();
    setKanbanSnapshotForTests({
      available: true,
      checkedAt: nowS,
      tasks: [
        boardTask(),
        boardTask({ id: 't_2', title: 'Draft release notes', status: 'blocked', blockKind: 'needs_input' }),
        boardTask({ id: 't_3', title: 'Waits on the audit', status: 'todo', blockKind: 'dependency' }),
      ],
    });
    renderRail({ onOpenTask });
    const region = screen.getByRole('region', { name: /working now/i });
    const rows = within(region).getAllByRole('button');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Draft release notesneeds you'),
      expect.stringContaining('Audit dependency licenses4m'),
    ]);
    expect(rows[0].textContent).toContain('Ana · asked a question');
    fireEvent.click(rows[1]);
    expect(onOpenTask).toHaveBeenCalledWith('t_1');
  });

  it('marks a quiet worker amber after three minutes without a heartbeat', () => {
    setKanbanSnapshotForTests({
      available: true,
      checkedAt: nowS,
      tasks: [boardTask({ lastHeartbeatAt: nowS - 200 })],
    });
    renderRail();
    const region = screen.getByRole('region', { name: /working now/i });
    expect(region.textContent).toContain('quiet for 3m');
    expect(region.querySelector('.wb-working-dot.is-quiet')).not.toBeNull();
  });
});
