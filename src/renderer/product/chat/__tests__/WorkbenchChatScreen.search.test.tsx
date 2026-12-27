import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { isMacPlatform, useShortcutKeys } from '../../useAppShortcuts';
import { setKanbanSnapshotForTests } from '../kanbanActivity';
import {
  INSPECTOR_OPEN_STORAGE_KEY,
  resetInspectorOpenPrefForTests,
} from '../inspectorOpenPref';
import {
  LEFT_PANEL_STORAGE_KEY,
  markLeftPanelNewInstall,
  resetLeftPanelPrefForTests,
} from '../leftPanelPref';
import { SEARCH_DELAY_MS } from '../ProjectFiles';
import * as ipcCalls from './ipcCalls';
import {
  inspectSources,
  listAgents,
  listMentions,
  listProjects,
  listThreads,
  markMentionsSeen,
  renderScreen,
  searchFiles,
  selectProject,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));
vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));

const readFile = vi.fn();
stubElectronAPI({
  projects: { readFile: ipcCalls.track((...args: unknown[]) => readFile(...args)) },
});

const project = (id: string, name: string, hostPath: string) => ({
  id,
  name,
  hostPath,
  containerPath: `/opt/projects/${id}`,
  slug: id,
  kind: 'host-folder',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
});
const jobSearch = project('p1', 'Job Search', '/Users/ada/Documents/Job Search');
const site = project('p2', 'Landing site', '/Users/ada/code/site');
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const chat = (id: string, title: string, projectId: string | null, age: number) => ({
  id,
  title,
  source: 'boundary',
  agentSlug: 'assistant',
  kind: 'hermes',
  projectId,
  updatedAt: minutesAgo(age),
});
const ana = {
  slug: 'ana',
  displayName: 'Ana',
  handle: 'Ana',
  role: 'Launch researcher',
  builtIn: false,
  createdAt: '2026-09-22T00:00:00.000Z',
};

/** The ready shell's key handling, which turns ⌘K into the search command. */
const ShortcutKeys: React.FC = () => {
  useShortcutKeys();
  return null;
};
const pressSearchKey = () =>
  fireEvent.keyDown(window, isMacPlatform() ? { key: 'k', metaKey: true } : { key: 'k', ctrlKey: true });

const palette = () => screen.queryByRole('dialog', { name: 'Search and go to' });
const field = () => within(palette()!).getByRole('combobox');
const groupNames = () =>
  within(palette()!)
    .getAllByRole('group')
    .map((g) => {
      const label = g.querySelector('[data-slot="listbox-group-label"]');
      return (label?.querySelector('.wb-scope-name') ?? label)?.textContent;
    });
const options = (group: string) =>
  within(within(palette()!).getByRole('group', { name: group }))
    .getAllByRole('option')
    .map((o) => o.querySelector('[data-slot="menu-item-label"]')?.textContent);
const title = () => screen.getByTestId('thread-title').textContent?.trim();
const chip = () => screen.getByTestId('thread-title').parentElement!.querySelector('.wb-scope-chip');
const rail = () => document.querySelector('aside.wb-left');
const details = () => screen.queryByRole('complementary', { name: 'Details' });

/** A new install: both panels hidden. */
function startHidden() {
  window.localStorage.removeItem(LEFT_PANEL_STORAGE_KEY);
  resetLeftPanelPrefForTests();
  markLeftPanelNewInstall();
  resetLeftPanelPrefForTests();
  window.localStorage.removeItem(INSPECTOR_OPEN_STORAGE_KEY);
  resetInspectorOpenPrefForTests();
}

function expectPanelsHidden() {
  expect(rail()).toBeNull();
  expect(screen.queryByTestId('left-peek')).toBeNull();
  expect(details()).toBeNull();
}

async function typeQuery(text: string) {
  await act(async () => fireEvent.change(field(), { target: { value: text } }));
}

describe('search and Go to (ADR 0084 §8, quiet start spec decision 17)', () => {
  beforeEach(() => {
    setUpScreen();
    listProjects.mockResolvedValue({ success: true, activeId: 'p1', projects: [jobSearch, site] });
    listThreads.mockResolvedValue({
      success: true,
      threads: [
        chat('t-plan', 'Plan the launch', 'p1', 1),
        chat('t-home', 'Launch checklist', null, 2),
        chat('t-hero', 'Launch hero', 'p2', 3),
        chat('t-trip', 'Trip packing list', null, 4),
        { id: 'dm-ana', title: 'Ana', agentSlug: 'ana', kind: 'dm', projectId: null, updatedAt: minutesAgo(5) },
      ],
    });
    listAgents.mockResolvedValue({
      success: true,
      agents: [
        {
          slug: 'assistant',
          displayName: 'Hermes',
          handle: 'Hermes',
          role: 'Default agent on this machine.',
          builtIn: true,
          createdAt: '1970-01-01T00:00:00.000Z',
        },
        ana,
      ],
      standingDmByAgent: { ana: 'dm-ana' },
    });
    setKanbanSnapshotForTests({ available: true, checkedAt: 0, tasks: [] });
  });
  afterEach(async () => {
    vi.useRealTimers();
    setKanbanSnapshotForTests({ available: false, checkedAt: 0, tasks: [] });
    await tearDownScreen();
  });

  it('opens from ⌘K with the panels hidden: Recent in every scope, then Go to', async () => {
    startHidden();
    render(<ShortcutKeys />);
    await renderScreen();
    expect(title()).toBe('thread:Plan the launch');

    pressSearchKey();
    expect(palette()).toBeTruthy();
    expect(document.activeElement).toBe(field());
    expectPanelsHidden();
    expect(groupNames()).toEqual(['Recent', 'Go to']);
    // The newest conversations wherever they are, each with its scope.
    const recent = within(palette()!).getAllByRole('option').slice(0, 5);
    const line = (o: HTMLElement) =>
      ['label', 'description']
        .map((slot) => o.querySelector(`[data-slot="menu-item-${slot}"]`)?.textContent)
        .join(' · ');
    expect(recent.map(line)).toEqual([
      'Plan the launch · Job Search',
      'Launch checklist · Home',
      'Launch hero · Landing site',
      'Trip packing list · Home',
      'Ana · Direct message',
    ]);
    expect(options('Go to')).toEqual(['All chats', 'Mentions', 'Tasks']);

    // Escape puts it away and the panels stay hidden; ⌘K opens and closes it.
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(palette()).toBeNull();
    expectPanelsHidden();
    pressSearchKey();
    expect(palette()).toBeTruthy();
    pressSearchKey();
    expect(palette()).toBeNull();
    expect(title()).toBe('thread:Plan the launch');
  });

  it('opens from the search button after the scope header, and Go to opens each page', async () => {
    listMentions.mockResolvedValue({
      success: true,
      mentions: [
        {
          id: 'm1:ana',
          channelId: 'ch1',
          channelSlug: 'research',
          sessionId: 's-room',
          agentSlug: 'ana',
          text: '@Ana sources?',
          at: minutesAgo(10),
          status: 'replied',
          reply: { text: 'Three.', at: minutesAgo(9) },
          unseen: true,
        },
      ],
    });
    await renderScreen();
    const head = document.querySelector('.wb-left-head') as HTMLElement;
    expect(within(head).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual([
      'Home',
      'JJob Search▾',
      'Search and go to',
      'Hide sidebar',
    ]);
    // The panel has no All chats, Mentions or Tasks rows (spec phase 4).
    for (const name of ['All chats', /^Mentions/, /^Tasks/]) {
      expect(within(rail() as HTMLElement).queryByRole('button', { name })).toBeNull();
    }

    const open = (page: RegExp) => {
      fireEvent.click(within(head).getByRole('button', { name: 'Search and go to' }));
      fireEvent.click(within(palette()!).getByRole('option', { name: page }));
      expect(palette()).toBeNull();
    };

    fireEvent.click(within(head).getByRole('button', { name: 'Search and go to' }));
    expect(within(palette()!).getByRole('option', { name: /^Mentions/ }).textContent).toContain('1 new');
    fireEvent.keyDown(field(), { key: 'Escape' });

    open(/^Mentions/);
    expect(await screen.findByRole('list', { name: 'Mentions' })).toBeTruthy();
    await waitFor(() => expect(markMentionsSeen).toHaveBeenCalled());

    open(/^Tasks/);
    expect(screen.getByRole('heading', { name: 'Tasks' })).toBeTruthy();

    open(/^All chats/);
    const list = await screen.findByRole('list', { name: 'All chats' });
    // A scope filter, Home first, and a scope tag on each filed row (ADR 0024 §8 as amended).
    const scope = screen.getByRole('combobox', { name: 'Scope' }) as HTMLSelectElement;
    expect([...scope.options].map((o) => o.textContent)).toEqual([
      'Any scope',
      'Home',
      'Job Search',
      'Landing site',
    ]);
    const row = (name: string) =>
      within(list).getByText(name).closest('.wb-all-line') as HTMLElement;
    const tag = (name: string) => row(name).querySelector('.wb-scope-tag .wb-scope-name')?.textContent;
    expect(tag('Launch hero')).toBe('Landing site');
    expect(tag('Trip packing list')).toBe('Home');
    fireEvent.change(scope, { target: { value: 'none' } });
    expect(within(list).queryByText('Launch hero')).toBeNull();
    expect(within(list).getByText('Trip packing list')).toBeTruthy();
  });

  it('finds conversations in every scope under their scope, and opening one switches to it', async () => {
    startHidden();
    render(<ShortcutKeys />);
    await renderScreen();
    expect(chip()?.textContent).toContain('Job Search');

    pressSearchKey();
    await typeQuery('launch');
    // The scope shown first, then Home, then the other projects; agents, who are in every scope,
    // after them.
    expect(groupNames()).toEqual(['Job Search', 'Home', 'Landing site', 'Agents, in every scope']);
    expect(options('Landing site')).toEqual(['Launch hero']);
    expect(options('Agents, in every scope')).toEqual(['Ana']);
    expect(within(palette()!).getAllByText('launch', { selector: 'mark' }).length).toBeGreaterThan(0);

    // The keyboard picks it: down past Job Search's and Home's chats.
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(field().getAttribute('aria-activedescendant')).toBe(
      within(palette()!).getByRole('option', { name: /Launch hero/ }).id
    );
    fireEvent.keyDown(field(), { key: 'Enter' });

    await waitFor(() => expect(title()).toBe('thread:Launch hero'));
    expect(palette()).toBeNull();
    expect(chip()?.textContent).toContain('Landing site');
    expectPanelsHidden();
    // Following the conversation is navigation only, as opening one from All chats is.
    expect(selectProject).not.toHaveBeenCalled();

    // Nothing matching says so, and what search looks at.
    pressSearchKey();
    await typeQuery('zebra');
    expect(within(palette()!).queryAllByRole('option')).toHaveLength(0);
    expect(within(palette()!).getByRole('status').textContent).toContain('Nothing in any scope is called “zebra”.');
  });

  it("opens a file found in another project's folders in that scope's preview", async () => {
    inspectSources.mockImplementation(({ projectId }: { projectId: string }) =>
      Promise.resolve({
        success: true,
        inspect: {
          projectId,
          registryExists: false,
          stale: false,
          sources: [
            { id: 'project', path: '.', hostPath: '/x', retrieval: 'files', visibility: 'hub', isHub: true },
          ],
          index: [],
        },
      })
    );
    searchFiles.mockImplementation(({ projectId }: { projectId: string }) =>
      Promise.resolve({
        success: true,
        matches: projectId === 'p2' ? [{ sourceId: 'project', relPath: 'copy/hero.md', modifiedMs: null }] : [],
        total: projectId === 'p2' ? 1 : 0,
        truncated: false,
      })
    );
    readFile.mockResolvedValue({
      success: true,
      name: 'hero.md',
      size: 9,
      modifiedMs: null,
      preview: { kind: 'markdown', text: '# Hero' },
    });
    startHidden();
    render(<ShortcutKeys />);
    await renderScreen();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    pressSearchKey();
    await typeQuery('hero');
    expect(searchFiles).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    await ipcCalls.settle();
    expect(searchFiles).toHaveBeenCalledWith({ projectId: 'p1', query: 'hero' });
    expect(searchFiles).toHaveBeenCalledWith({ projectId: 'p2', query: 'hero' });
    expect(options('Landing site')).toEqual(['Launch hero', 'hero.md']);
    vi.useRealTimers();

    await act(async () => fireEvent.click(within(palette()!).getByRole('option', { name: /^hero/ })));
    await ipcCalls.settle();
    expect(chip()?.textContent).toContain('Landing site');
    expect(await screen.findByRole('region', { name: 'Preview hero.md' })).toBeTruthy();
    expect(readFile).toHaveBeenCalledWith({ projectId: 'p2', sourceId: 'project', relPath: 'copy/hero.md' });
  });
});
