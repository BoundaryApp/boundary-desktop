import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import {
  listAgents,
  listChannels,
  listThreads,
  renderScreen,
  setUpScreen,
  startInspectorClosed,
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
const launch: ChannelRecord = {
  id: 'ch1',
  slug: 'launch',
  title: 'launch',
  sessionId: 's-launch',
  memberSlugs: ['assistant', 'ana'],
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: minutesAgo(3),
  projectId: 'p1',
};
const threads = (): HermesChatThreadSummary[] => [
  { id: 't-plan', title: 'Plan the launch', agentSlug: 'assistant', kind: 'hermes', projectId: 'p1', updatedAt: minutesAgo(2) },
  { id: 't-copy', title: 'Launch copy', agentSlug: 'assistant', kind: 'hermes', projectId: 'p1', updatedAt: minutesAgo(5) },
  { id: 't-ana', title: 'DM · Ana', agentSlug: 'ana', kind: 'dm', agentScope: null, updatedAt: minutesAgo(1) },
  // Ana is in p1 by default, so Message there opens her p1 thread (spec decision 9).
  { id: 't-ana-p1', title: 'Ana', agentSlug: 'ana', kind: 'dm', agentScope: 'p1', projectId: 'p1', updatedAt: minutesAgo(4) },
];

const panel = () => screen.queryByRole('complementary', { name: 'Details' });
const agentsGroup = () => screen.getByRole('group', { name: 'Agents' });
const dock = () => screen.getByRole('region', { name: 'Channels' });
const back = () => within(panel()!).getByRole('button', { name: "‹ Who's here" });

describe('Details one level deep (quiet start phase 7)', () => {
  beforeEach(() => {
    setUpScreen();
    listAgents.mockResolvedValue({
      success: true,
      agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana')],
      standingDmByAgent: { ana: 't-ana' },
      projectThreadsByAgent: { ana: { p1: 't-ana-p1' } },
    });
    listThreads.mockResolvedValue({ success: true, threads: threads() });
    listChannels.mockResolvedValue({ success: true, channels: [launch], lastOpened: null });
  });
  afterEach(tearDownScreen);

  it("opens a row's details from its ›, with no tab strip, and ‹ Who's here returns to the list", async () => {
    await renderScreen();
    await screen.findByText('thread:Plan the launch');
    expect(within(panel()!).queryByRole('navigation', { name: 'Inspector' })).toBeNull();

    fireEvent.click(within(dock()).getByRole('button', { name: 'Details for #launch' }));
    expect(screen.queryByRole('group', { name: 'Agents' })).toBeNull();
    expect(within(panel()!).getByText('#launch')).toBeTruthy();
    expect(within(panel()!).getByRole('button', { name: 'Remove Ana from #launch' })).toBeTruthy();
    expect(within(panel()!).queryByText('Project →')).toBeNull();

    fireEvent.click(back());
    expect(panel()).toBeTruthy();
    expect(agentsGroup()).toBeTruthy();

    fireEvent.click(within(agentsGroup()).getByRole('button', { name: 'Details for Ana' }));
    expect(within(panel()!).getByLabelText('Ana is in').textContent).toContain('Home');
    fireEvent.click(within(panel()!).getByRole('button', { name: 'Message' }));
    expect(await screen.findByText('thread:Ana')).toBeTruthy();
  });

  it('stays on the details the user opened when the conversation changes (decision 12)', async () => {
    await renderScreen();
    await screen.findByText('thread:Plan the launch');

    fireEvent.click(within(agentsGroup()).getByRole('button', { name: 'Details for Ana' }));
    expect(within(panel()!).getByRole('button', { name: 'Message' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Launch copy' }));
    expect(await screen.findByText('thread:Launch copy')).toBeTruthy();
    expect(within(panel()!).getByText('Ana')).toBeTruthy();
    expect(within(panel()!).getByRole('button', { name: 'Message' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Agents' })).toBeNull();

    fireEvent.click(within(panel()!).getByRole('button', { name: 'Message' }));
    expect(await screen.findByText('thread:Ana')).toBeTruthy();
    expect(within(panel()!).getByRole('button', { name: 'Message' })).toBeTruthy();
  });

  it("shows a hidden panel for a check, keeps it across a conversation change, and ‹ Who's here hides it again", async () => {
    startInspectorClosed();
    await renderScreen();
    await screen.findByText('thread:Plan the launch');
    expect(panel()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Check writing' }));
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(within(panel()!).getByText('Writing check')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Launch copy' }));
    expect(await screen.findByText('thread:Launch copy')).toBeTruthy();
    expect(within(panel()!).getByText('Writing check')).toBeTruthy();

    fireEvent.click(back());
    expect(panel()).toBeNull();
    // Shown again, the panel starts on Who's here.
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(agentsGroup()).toBeTruthy();
  });
});
