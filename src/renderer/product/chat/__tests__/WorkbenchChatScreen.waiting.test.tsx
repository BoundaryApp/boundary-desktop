import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { ChannelRecord, HermesMentionRecord } from '../../../../shared/types/hermesChannelTypes';
import type { KanbanTaskSummary } from '../../../../shared/types/hermesKanban';
import { setKanbanSnapshotForTests } from '../kanbanActivity';
import { setPendingClarifyForTests } from '../pendingClarify';
import {
  listAgents,
  listChannels,
  listMentions,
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
  id: 'ch-launch',
  slug: 'launch',
  title: 'launch',
  sessionId: 's-launch',
  memberSlugs: ['ana'],
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: minutesAgo(3),
  projectId: 'p1',
};

const threads = (): HermesChatThreadSummary[] => [
  { id: 't-hermes', title: 'Plan the launch', agentSlug: 'assistant', kind: 'hermes', projectId: 'p1', updatedAt: minutesAgo(1) },
  { id: 't-cv', title: 'Rewrite the CV', agentSlug: 'assistant', kind: 'hermes', projectId: 'p1', updatedAt: minutesAgo(5) },
  { id: 't-trip', title: 'Trip packing list', agentSlug: 'assistant', kind: 'hermes', projectId: null, updatedAt: minutesAgo(9) },
  // Ana's thread in Job Search (quiet start decision 9).
  { id: 't-ana', title: 'DM · Ana', agentSlug: 'ana', kind: 'dm', agentScope: 'p1', projectId: 'p1', updatedAt: minutesAgo(2) },
];

const mention: HermesMentionRecord = {
  id: 'post-1:ana',
  channelId: 'ch-launch',
  channelSlug: 'launch',
  sessionId: 's-launch',
  agentSlug: 'ana',
  text: '@ana which logo?',
  at: minutesAgo(6),
  status: 'replied',
  reply: { text: 'The round one.', at: minutesAgo(4) },
  unseen: true,
};

const task = (over: Partial<KanbanTaskSummary>): KanbanTaskSummary => ({
  id: 'task-1',
  title: 'Pick a font',
  status: 'blocked',
  assignee: 'ana',
  workspaceKind: null,
  workspacePath: null,
  createdBySession: 't-ana',
  createdAt: 1,
  startedAt: null,
  completedAt: null,
  lastHeartbeatAt: null,
  claimExpires: null,
  blockKind: 'needs_input',
  failures: 0,
  ...over,
});

const question = (rpcRequestId: string, sessionId: string, text: string) => ({
  rpcRequestId,
  sessionId,
  questions: [{ qid: 'q0', question: text, choices: [] as string[], multiSelect: false }],
});

const left = () => document.querySelector('aside.wb-left') as HTMLElement;
const chatRow = (title: string) => within(left()).getByText(title).closest('button') as HTMLElement;
const agentsGroup = () => screen.getByRole('group', { name: 'Agents' });
const dock = () => screen.getByRole('region', { name: 'Channels' });
const chip = () => screen.getByTestId('thread-title').parentElement!.querySelector('.wb-scope-chip') as HTMLElement;
const header = () => left().querySelector('.wb-scope-btn') as HTMLElement;
const leftTitles = () => Array.from(left().querySelectorAll('.wb-row .wb-row-title')).map((n) => n.textContent);

describe('waiting marks across scopes (quiet start phase 10)', () => {
  beforeEach(() => {
    setUpScreen();
    listAgents.mockResolvedValue({
      success: true,
      agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana')],
      standingDmByAgent: {},
      projectThreadsByAgent: { ana: { p1: 't-ana' } },
    });
    listThreads.mockResolvedValue({ success: true, threads: threads() });
    listChannels.mockResolvedValue({ success: true, channels: [launch], lastOpened: null });
    listMentions.mockResolvedValue({ success: true, mentions: [mention] });
    setKanbanSnapshotForTests({ available: true, checkedAt: 0, tasks: [task({})] });
  });
  afterEach(async () => {
    setKanbanSnapshotForTests({ available: false, checkedAt: 0, tasks: [] });
    setPendingClarifyForTests([]);
    await tearDownScreen();
  });

  it('marks each row holding something with a dot and who asked, and adds nothing at the top', async () => {
    setPendingClarifyForTests([question('r1', 't-cv', 'Which job first?')]);
    await renderScreen();

    // A clarify question on a chat in the left panel.
    const cv = chatRow('Rewrite the CV');
    await waitFor(() => expect(cv.querySelector('.wb-wait-dot')).toBeTruthy());
    expect(cv.querySelector('.wb-wait-line')?.textContent).toBe('Hermes asked you: Which job first?');
    expect(chatRow('Plan the launch').querySelector('.wb-wait-dot')).toBeNull();

    // A task filed from Ana's thread: her row's line says so in place of her role.
    const ana = within(agentsGroup()).getByText('Ana').closest('button') as HTMLElement;
    expect(ana.querySelector('.wb-wait-dot')).toBeTruthy();
    expect(ana.querySelector('.wb-wait-line')?.textContent).toBe('Ana needs you: Pick a font');
    expect(within(ana).queryByText('Researcher')).toBeNull();

    // An unseen reply to an @-mention, on its channel.
    const channelRow = within(dock()).getByText('launch').closest('button') as HTMLElement;
    expect(channelRow.querySelector('.wb-wait-line')?.textContent).toBe('Ana replied to your @-mention');
    expect(channelRow.querySelector('.wb-wait-dot')).toBeTruthy();

    // Criterion 4: the lists keep their rows and order; nothing about waiting sits at the top.
    expect(leftTitles()).toEqual(['Plan the launch', 'Rewrite the CV']);
    expect(Array.from(agentsGroup().querySelectorAll('.wb-dm-copy .name')).map((n) => n.textContent)).toEqual([
      'Hermes',
      'Ana',
    ]);
    expect(within(left()).queryByText(/waiting/i)).toBeNull();
  });

  it('counts this scope’s waiting items on the right panel’s button while the panel is hidden', async () => {
    startInspectorClosed();
    setPendingClarifyForTests([
      question('r1', 't-cv', 'Which job first?'),
      // At Home: not counted in Job Search.
      question('r2', 't-trip', 'How many days?'),
    ]);
    await renderScreen();

    // The question on Rewrite the CV, Ana's task and the mention reply in #launch.
    const toggle = await screen.findByRole('button', { name: 'Show details, 3 waiting' });
    expect(toggle.querySelector('.wb-insp-toggle-count')?.textContent).toBe('3');

    await act(async () => fireEvent.click(toggle));
    const hide = screen.getAllByRole('button', { name: 'Hide details' })[0];
    expect(hide.querySelector('.wb-insp-toggle-count')).toBeNull();
  });

  it('puts a dot on the switcher and the chip for another scope, and the switcher names it', async () => {
    listMentions.mockResolvedValue({ success: true, mentions: [] });
    setKanbanSnapshotForTests({ available: true, checkedAt: 0, tasks: [] });
    await renderScreen();
    expect(header().querySelector('.wb-wait-dot')).toBeNull();
    expect(chip().querySelector('.wb-wait-dot')).toBeNull();

    await act(async () => setPendingClarifyForTests([question('r2', 't-trip', 'How many days?')]));
    expect(header().querySelector('.wb-wait-dot')).toBeTruthy();
    expect(chip().querySelector('.wb-wait-dot')).toBeTruthy();
    expect(chip().getAttribute('aria-description')).toBe('Something waits in Home');
    // Nothing in this scope waits, so no row here is marked.
    expect(left().querySelector('.wb-row .wb-wait-dot')).toBeNull();

    await act(async () => fireEvent.click(chip()));
    const home = screen.getByRole('option', { name: /^Home/ });
    expect(home.textContent).toContain('Hermes asked you: How many days?');
    expect(home.textContent).not.toContain('Chats with no project');
    expect(home.querySelector('.wb-wait-dot')).toBeTruthy();
    const project = screen.getByRole('option', { name: /Job Search/ });
    expect(project.querySelector('.wb-wait-dot')).toBeNull();

    // At Home, the question is marked on its row and Job Search has nothing waiting.
    await act(async () => fireEvent.click(home));
    await waitFor(() => expect(chatRow('Trip packing list').querySelector('.wb-wait-dot')).toBeTruthy());
    expect(chip().querySelector('.wb-wait-dot')).toBeNull();
  });
});
