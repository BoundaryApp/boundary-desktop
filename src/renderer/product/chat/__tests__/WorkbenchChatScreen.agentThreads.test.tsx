import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { goToPage } from './goToPage';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import {
  listAgents,
  listThreads,
  openAgentDm,
  renderScreen,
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

// Ana's Home thread works in Job Search (its Works in folder, spec open question 6), so where
// a thread or side chat is listed follows its scope, not its folder.
const homeThread: HermesChatThreadSummary = {
  id: 't-ana-home',
  title: 'DM · Ana',
  agentSlug: 'ana',
  kind: 'dm',
  agentScope: null,
  projectId: 'p1',
  updatedAt: minutesAgo(3),
};
const siteThread: HermesChatThreadSummary = {
  id: 't-ana-p1',
  title: 'DM · Ana',
  agentSlug: 'ana',
  kind: 'dm',
  agentScope: 'p1',
  projectId: 'p1',
  updatedAt: minutesAgo(4),
};
const side = (id: string, title: string, parentId: string): HermesChatThreadSummary => ({
  id,
  title,
  agentSlug: 'ana',
  kind: 'side',
  projectId: 'p1',
  updatedAt: minutesAgo(5),
  branch: { parentId, seededCount: 1, branchedAt: minutesAgo(5) },
});
const hermesChat: HermesChatThreadSummary = {
  id: 't-hermes',
  title: 'Plan the launch',
  agentSlug: 'assistant',
  kind: 'hermes',
  projectId: 'p1',
  updatedAt: minutesAgo(1),
};

const agentsGroup = () => screen.getByRole('group', { name: 'Agents' });
const anaRow = () => within(agentsGroup()).getByRole('button', { name: /^Ana/ });
const anaBlock = () => anaRow().closest('.wb-here-block') as HTMLElement;
const goHome = () =>
  fireEvent.click(
    within(document.querySelector('.wb-scope-head') as HTMLElement).getByRole('button', { name: 'Home' })
  );
const openSession = () => screen.getByTestId('thread-session').textContent;
const scopeShown = () => document.querySelector('.wb-scope-chip .wb-scope-name')?.textContent;
const allChatsRow = (title: string) =>
  within(screen.getByRole('list', { name: 'All chats' })).getByTitle(title).closest('[role="listitem"]') as HTMLElement;
const rowScope = (title: string) => allChatsRow(title).querySelector('.wb-scope-tag .wb-scope-name')?.textContent;

describe('One thread per agent per scope (quiet start phase 9)', () => {
  beforeEach(() => {
    setUpScreen();
    listAgents.mockResolvedValue({
      success: true,
      agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana')],
      standingDmByAgent: { ana: 't-ana-home' },
    });
    listThreads.mockResolvedValue({ success: true, threads: [hermesChat, homeThread] });
  });
  afterEach(tearDownScreen);

  it('opens a different thread at Home and in a project, each saying which scope it belongs to', async () => {
    openAgentDm.mockResolvedValue({ success: true, created: true, thread: siteThread });
    await renderScreen();

    // In Job Search, Ana has no thread yet: the first open makes one there.
    fireEvent.click(anaRow());
    await waitFor(() => expect(openAgentDm).toHaveBeenCalledWith({ agentSlug: 'ana', projectId: 'p1' }));
    await waitFor(() => expect(openSession()).toBe('session:t-ana-p1'));
    expect(screen.getByRole('note').textContent).toBe(
      "Your thread with Ana in Job Search. Ana can use this project's folders here; Ana's Home thread is separate."
    );
    expect(anaRow().className).toContain('is-on');

    // At Home, the same agent opens its existing Home thread.
    goHome();
    await waitFor(() => expect(within(agentsGroup()).getByRole('button', { name: /^Ana/ })).toBeTruthy());
    fireEvent.click(anaRow());
    await waitFor(() => expect(openSession()).toBe('session:t-ana-home'));
    expect(screen.getByRole('note').textContent).toBe(
      "Your Home thread with Ana. Ana's threads in projects are separate."
    );
    expect(openAgentDm).toHaveBeenCalledTimes(1);
  });

  it('lists side chats under the agent only in the scope of the thread they branched from', async () => {
    listAgents.mockResolvedValue({
      success: true,
      agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana')],
      standingDmByAgent: { ana: 't-ana-home' },
      projectThreadsByAgent: { ana: { p1: 't-ana-p1' } },
    });
    listThreads.mockResolvedValue({
      success: true,
      threads: [
        hermesChat,
        homeThread,
        siteThread,
        side('t-side-site', 'From the Job Search thread', 't-ana-p1'),
        side('t-side-home', 'From the Home thread', 't-ana-home'),
      ],
    });
    await renderScreen();

    expect(within(anaBlock()).getByText('From the Job Search thread')).toBeTruthy();
    expect(within(anaBlock()).queryByText('From the Home thread')).toBeNull();

    goHome();
    await waitFor(() => expect(within(anaBlock()).getByText('From the Home thread')).toBeTruthy());
    expect(within(anaBlock()).queryByText('From the Job Search thread')).toBeNull();
  });

  describe('side chats of a Home thread that works in a project', () => {
    beforeEach(() => {
      listAgents.mockResolvedValue({
        success: true,
        agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana')],
        standingDmByAgent: { ana: 't-ana-home' },
        projectThreadsByAgent: { ana: { p1: 't-ana-p1' } },
      });
      listThreads.mockResolvedValue({
        success: true,
        threads: [
          hermesChat,
          homeThread,
          siteThread,
          side('t-side-site', 'From the Job Search thread', 't-ana-p1'),
          side('t-side-home', 'From the Home thread', 't-ana-home'),
          side('t-side-nested', 'From the side chat', 't-side-home'),
        ],
      });
    });

    it.each([
      ['From the Home thread', 't-side-home', 'Home', 't-ana-home'],
      ['From the side chat', 't-side-nested', 'Home', 't-ana-home'],
      ['From the Job Search thread', 't-side-site', 'Job Search', 't-ana-p1'],
    ])('%s stays in its scope, and Open DM with opens the thread there', async (title, id, scope, threadId) => {
      await renderScreen();
      if (scope === 'Home') goHome();
      fireEvent.click(await within(agentsGroup()).findByText(title));
      await waitFor(() => expect(openSession()).toBe(`session:${id}`));
      expect(scopeShown()).toBe(scope);

      fireEvent.click(screen.getByRole('button', { name: 'Open DM with Ana' }));
      await waitFor(() => expect(openSession()).toBe(`session:${threadId}`));
      expect(scopeShown()).toBe(scope);
      expect(openAgentDm).not.toHaveBeenCalled();
    });

    it('comes back to the side chat when its scope is shown again', async () => {
      await renderScreen();
      goHome();
      fireEvent.click(await within(agentsGroup()).findByText('From the Home thread'));
      await waitFor(() => expect(openSession()).toBe('session:t-side-home'));
      fireEvent.click(document.querySelector('.wb-scope-chip') as HTMLElement);
      fireEvent.click(screen.getByRole('option', { name: /Job Search/ }));
      await waitFor(() => expect(scopeShown()).toBe('Job Search'));
      goHome();
      await waitFor(() => expect(openSession()).toBe('session:t-side-home'));
    });

    it('All chats shows and filters agent threads and side chats by their scope', async () => {
      await renderScreen();
      goToPage('All chats');
      const list = screen.getByRole('list', { name: 'All chats' });
      const titles = () => Array.from(list.querySelectorAll('.wb-jump-title')).map((n) => n.textContent);
      // Newest first: Ana's Home thread, then her Job Search thread.
      const anaScopes = () =>
        within(list)
          .queryAllByTitle('Ana')
          .map((n) => n.closest('[role="listitem"]')?.querySelector('.wb-scope-tag .wb-scope-name')?.textContent);
      expect(anaScopes()).toEqual(['Home', 'Job Search']);
      expect(rowScope('From the Home thread')).toBe('Home');
      expect(screen.queryByText(/Works in/)).toBeNull();
      // Agent threads are still never moved.
      expect(screen.queryByRole('checkbox', { name: 'Select Ana' })).toBeNull();

      fireEvent.change(screen.getByRole('combobox', { name: 'Scope' }), { target: { value: 'none' } });
      expect(titles().sort()).toEqual(['Ana', 'From the Home thread', 'From the side chat']);
      expect(anaScopes()).toEqual(['Home']);

      fireEvent.change(screen.getByRole('combobox', { name: 'Scope' }), { target: { value: 'p1' } });
      expect(titles().sort()).toEqual(['Ana', 'From the Job Search thread', 'Plan the launch']);
      expect(anaScopes()).toEqual(['Job Search']);
    });

    it('search lists a side chat under its scope', async () => {
      await renderScreen();
      fireEvent.click(screen.getByRole('button', { name: 'Search and go to' }));
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'From the Home' } });
      const option = await screen.findByRole('option', { name: /From the Home thread/ });
      expect(option.closest('[role="group"]')?.querySelector('.wb-scope-tag .wb-scope-name')?.textContent).toBe('Home');
    });
  });
});
