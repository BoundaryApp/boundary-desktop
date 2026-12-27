import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import { resetWhosHerePrefForTests } from '../whosHerePref';
import {
  listAgents,
  listChannels,
  listThreads,
  openAgentDm,
  renderScreen,
  sessionsChanged,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

const agent = (slug: string, displayName: string, builtIn = false) => ({
  slug,
  displayName,
  handle: displayName,
  role: builtIn ? 'Default agent on this machine.' : 'Researcher',
  builtIn,
  createdAt: '2026-09-22T00:00:00.000Z',
});
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const channel = (id: string, slug: string, at: string): ChannelRecord => ({
  id,
  slug,
  title: slug,
  sessionId: `s-${slug}`,
  memberSlugs: ['assistant'],
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: at,
  projectId: 'p1',
});
const side = (id: string, title: string, parentId: string, over: Partial<HermesChatThreadSummary> = {}) => ({
  id,
  title,
  agentSlug: 'ana',
  kind: 'side' as const,
  projectId: 'p1',
  updatedAt: minutesAgo(20),
  branch: { parentId, seededCount: 1, branchedAt: minutesAgo(20) },
  ...over,
});

const baseThreads = (): HermesChatThreadSummary[] => [
  { id: 't-hermes', title: 'Plan the launch', agentSlug: 'assistant', kind: 'hermes', projectId: 'p1', updatedAt: minutesAgo(2) },
  // Ana's and Ben's threads in this project (quiet start decision 9).
  { id: 't-ana', title: 'DM · Ana', agentSlug: 'ana', kind: 'dm', agentScope: 'p1', projectId: 'p1', updatedAt: minutesAgo(1) },
  { id: 't-ben', title: 'DM · Ben', agentSlug: 'ben', kind: 'dm', agentScope: 'p1', projectId: 'p1', updatedAt: minutesAgo(10) },
];

const agentsGroup = () => screen.getByRole('group', { name: 'Agents' });
const dock = () => screen.getByRole('region', { name: 'Channels' });
const agentNames = () =>
  Array.from(agentsGroup().querySelectorAll('.wb-dm-copy .name')).map((n) => n.textContent);
const channelNames = () =>
  Array.from(dock().querySelectorAll('.wb-here-line .wb-row-title')).map((n) => n.textContent);

/** main says sessions changed; the screen reloads its lists after the debounce. */
async function listsChanged() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => {
      for (const cb of [...sessionsChanged]) cb();
      await vi.advanceTimersByTimeAsync(1000);
    });
  } finally {
    vi.useRealTimers();
  }
}

/** Closes the window and opens it again: storage stays, the in-memory choices are read afresh. */
async function restart() {
  cleanup();
  resetWhosHerePrefForTests();
  await renderScreen();
}

describe("Who's here in the right panel (quiet start phase 6)", () => {
  beforeEach(() => {
    setUpScreen();
    listAgents.mockResolvedValue({
      success: true,
      agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana'), agent('ben', 'Ben')],
      standingDmByAgent: {},
      projectThreadsByAgent: { ana: { p1: 't-ana', p2: 't-ana-p2' }, ben: { p1: 't-ben' } },
    });
    listThreads.mockResolvedValue({ success: true, threads: baseThreads() });
  });
  afterEach(tearDownScreen);

  it('shows the Channels dock with None yet, and a first channel fills it without moving the agents', async () => {
    await renderScreen();
    expect(within(dock()).getByText(/^None in Job Search yet\./)).toBeTruthy();
    const agentsBefore = agentsGroup();
    const rowsBefore = Array.from(agentsBefore.children);
    expect(agentNames()).toEqual(['Hermes', 'Ana', 'Ben']);

    listChannels.mockResolvedValue({
      success: true,
      channels: [channel('ch1', 'launch', minutesAgo(3))],
      lastOpened: null,
    });
    await listsChanged();

    expect(within(dock()).queryByText(/^None in/)).toBeNull();
    expect(channelNames()).toEqual(['launch']);
    // The agents list is the same element with the same rows: the channel went into the dock.
    expect(agentsGroup()).toBe(agentsBefore);
    expect(Array.from(agentsGroup().children)).toEqual(rowsBefore);
    // The left panel lists neither channels nor agents (criterion 6).
    const left = document.querySelector('.wb-left') as HTMLElement;
    expect(within(left).queryByText('launch')).toBeNull();
    expect(within(left).queryByText('Ana')).toBeNull();
  });

  it('puts side chats under their channel or agent, collapses them and the dock with counts, and remembers it', async () => {
    listChannels.mockResolvedValue({
      success: true,
      channels: [channel('ch1', 'launch', minutesAgo(3)), channel('ch2', 'research', minutesAgo(8))],
      lastOpened: null,
    });
    listThreads.mockResolvedValue({
      success: true,
      threads: [
        ...baseThreads(),
        side('t-logo', 'Logo options', 's-launch'),
        side('t-subject', 'Subject line ideas', 's-launch', { updatedAt: minutesAgo(30) }),
        side('t-fonts', 'Font pairings', 't-ana'),
        // Branched from Ana's thread in another project: that scope only.
        side('t-taxes', 'Receipts check', 't-ana-p2', { projectId: 'p2' }),
      ],
    });
    await renderScreen();

    const launch = dock().querySelector('.wb-here-block') as HTMLElement;
    expect(within(launch).getAllByRole('button').map((b) => b.textContent)).toEqual([
      '',
      '#launch',
      '',
      'Logo options',
      'Subject line ideas',
    ]);
    const ana = within(agentsGroup()).getByRole('button', { name: /^Ana/ }).closest('.wb-here-block') as HTMLElement;
    expect(within(ana).getByText('Font pairings')).toBeTruthy();
    expect(screen.queryByText('Receipts check')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Collapse #launch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Ana' }));
    expect(within(dock()).queryByText('Logo options')).toBeNull();
    expect(within(dock()).getByLabelText('2 side chats')).toBeTruthy();
    expect(within(agentsGroup()).queryByText('Font pairings')).toBeNull();
    expect(within(agentsGroup()).getByLabelText('1 side chat')).toBeTruthy();

    fireEvent.click(within(dock()).getByRole('button', { name: 'Channels' }));
    expect(channelNames()).toEqual([]);
    expect(within(dock()).getByLabelText('2 channels')).toBeTruthy();

    await restart();
    expect(within(dock()).getByRole('button', { name: 'Channels' }).getAttribute('aria-expanded')).toBe('false');
    expect(within(dock()).getByLabelText('2 channels')).toBeTruthy();
    fireEvent.click(within(dock()).getByRole('button', { name: 'Channels' }));
    expect(channelNames()).toEqual(['launch', 'research']);
    expect(screen.getByRole('button', { name: 'Expand #launch' })).toBeTruthy();
    expect(within(agentsGroup()).getByLabelText('1 side chat')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Expand Ana' }));
    fireEvent.click(within(agentsGroup()).getByRole('button', { name: 'Font pairings' }));
    expect(await screen.findByText('thread:Font pairings side')).toBeTruthy();
  });

  it('keeps rows in place while the pointer is over the panel, and re-sorts when it leaves', async () => {
    listChannels.mockResolvedValue({
      success: true,
      channels: [channel('ch1', 'launch', minutesAgo(3)), channel('ch2', 'research', minutesAgo(8))],
      lastOpened: null,
    });
    await renderScreen();
    expect(agentNames()).toEqual(['Hermes', 'Ana', 'Ben']);
    expect(channelNames()).toEqual(['launch', 'research']);

    const panel = document.querySelector('.wb-here') as HTMLElement;
    fireEvent.pointerEnter(panel);
    // Ben's thread and #research get new messages.
    listThreads.mockResolvedValue({
      success: true,
      threads: baseThreads().map((t) => (t.id === 't-ben' ? { ...t, updatedAt: new Date().toISOString() } : t)),
    });
    listChannels.mockResolvedValue({
      success: true,
      channels: [channel('ch1', 'launch', minutesAgo(3)), channel('ch2', 'research', new Date().toISOString())],
      lastOpened: null,
    });
    await listsChanged();
    expect(agentNames()).toEqual(['Hermes', 'Ana', 'Ben']);
    expect(channelNames()).toEqual(['launch', 'research']);

    fireEvent.pointerLeave(panel);
    expect(agentNames()).toEqual(['Hermes', 'Ben', 'Ana']);
    expect(channelNames()).toEqual(['research', 'launch']);
  });

  it('opens an agent’s thread, a channel, and a new chat from the main agent', async () => {
    openAgentDm.mockResolvedValue({
      success: true,
      created: true,
      thread: { id: 't-ben', title: 'DM · Ben', agentSlug: 'ben', kind: 'dm', agentScope: 'p1', projectId: 'p1' },
    });
    listAgents.mockResolvedValue({
      success: true,
      agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana'), agent('ben', 'Ben')],
      standingDmByAgent: {},
      projectThreadsByAgent: { ana: { p1: 't-ana' } },
    });
    listChannels.mockResolvedValue({
      success: true,
      channels: [channel('ch1', 'launch', minutesAgo(3))],
      lastOpened: null,
    });
    await renderScreen();
    await screen.findByText('thread:Plan the launch');

    fireEvent.click(within(agentsGroup()).getByRole('button', { name: /^Ana/ }));
    expect(await screen.findByText('thread:Ana')).toBeTruthy();
    expect(within(agentsGroup()).getByRole('button', { name: /^Ana/ }).className).toContain('is-on');
    // An agent with no thread yet gets one.
    fireEvent.click(within(agentsGroup()).getByRole('button', { name: /^Ben/ }));
    await waitFor(() => expect(openAgentDm).toHaveBeenCalledWith({ agentSlug: 'ben', projectId: 'p1' }));

    fireEvent.click(within(dock()).getByRole('button', { name: 'launch' }));
    expect(await screen.findByText('thread:#launch channel')).toBeTruthy();
    expect(within(dock()).getByRole('button', { name: 'launch' }).className).toContain('is-on');

    fireEvent.click(within(agentsGroup()).getByRole('button', { name: /^Hermes/ }));
    expect(await screen.findByText('thread:New chat')).toBeTruthy();
  });
});
