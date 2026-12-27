import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INSPECTOR_OPEN_STORAGE_KEY,
  resetInspectorOpenPrefForTests,
} from '../inspectorOpenPref';
import {
  LEFT_PANEL_STORAGE_KEY,
  markLeftPanelNewInstall,
  resetLeftPanelPrefForTests,
} from '../leftPanelPref';
import {
  createEmptyProject,
  listProjects,
  listThreads,
  renderScreen,
  selectProject,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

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

const rail = () => document.querySelector('aside.wb-left');
const peek = () => screen.queryByTestId('left-peek');
const scopeHead = () => document.querySelector('.wb-scope-head') as HTMLElement;
const details = () => screen.queryByRole('complementary', { name: 'Details' });
const title = () => screen.getByTestId('thread-title').textContent?.trim();
/** The scope chip in the chat's top bar (the stand-in thread draws the real one). */
const chip = () => screen.getByTestId('thread-title').parentElement!.querySelector('.wb-scope-chip');

/** A new install: both panels hidden. */
function startHidden() {
  window.localStorage.removeItem(LEFT_PANEL_STORAGE_KEY);
  resetLeftPanelPrefForTests();
  markLeftPanelNewInstall();
  resetLeftPanelPrefForTests();
  window.localStorage.removeItem(INSPECTOR_OPEN_STORAGE_KEY);
  resetInspectorOpenPrefForTests();
}

function switchWithChip(to: RegExp) {
  fireEvent.click(chip() as HTMLElement);
  fireEvent.click(screen.getByRole('option', { name: to }));
}

function expectPanelsHidden() {
  expect(rail()).toBeNull();
  expect(peek()).toBeNull();
  expect(details()).toBeNull();
  expect(window.localStorage.getItem(LEFT_PANEL_STORAGE_KEY)).toBe('hidden');
}

describe('switching scope (ADR 0084 §2, quiet start spec decision 5)', () => {
  beforeEach(() => {
    setUpScreen();
    listProjects.mockResolvedValue({ success: true, activeId: 'p1', projects: [jobSearch, site] });
    listThreads.mockResolvedValue({
      success: true,
      threads: [
        chat('t-hermes', 'Plan the launch', 'p1', 1),
        chat('t-home', 'Trip packing list', null, 2),
        chat('t-site', 'Hero rewrite', 'p2', 3),
      ],
    });
  });
  afterEach(tearDownScreen);

  it('keeps hidden panels hidden and opens the last conversation open in each scope', async () => {
    startHidden();
    await renderScreen();
    expect(title()).toBe('thread:Plan the launch');
    expect(chip()?.textContent).toContain('Job Search');
    expectPanelsHidden();

    // Nothing was open at Home yet: its empty composer.
    switchWithChip(/^Home/);
    await waitFor(() => expect(selectProject).toHaveBeenLastCalledWith({ projectId: null }));
    expect(title()).toBe('thread:New chat');
    expect(chip()?.textContent).toContain('Home');
    expectPanelsHidden();

    // Open a Home chat from a peek, which puts the panel away again.
    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
    fireEvent.click(within(peek()!).getByText('Trip packing list'));
    await waitFor(() => expect(title()).toBe('thread:Trip packing list'));
    expectPanelsHidden();

    switchWithChip(/Landing site/);
    expect(title()).toBe('thread:New chat');
    expect(chip()?.textContent).toContain('Landing site');
    expectPanelsHidden();

    switchWithChip(/Job Search/);
    expect(title()).toBe('thread:Plan the launch');
    switchWithChip(/^Home/);
    expect(title()).toBe('thread:Trip packing list');
    expectPanelsHidden();
  });

  it('puts a peeking panel away when the switch is made from its header', async () => {
    startHidden();
    await renderScreen();

    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
    fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Job Search' }));
    fireEvent.click(screen.getByRole('option', { name: /Landing site/ }));

    await waitFor(() => expect(selectProject).toHaveBeenLastCalledWith({ projectId: 'p2' }));
    expect(title()).toBe('thread:New chat');
    expectPanelsHidden();
  });

  it('keeps a pinned panel pinned, listing the new scope', async () => {
    await renderScreen();
    expect(within(rail() as HTMLElement).queryByText('Hero rewrite')).toBeNull();

    fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Job Search' }));
    fireEvent.click(screen.getByRole('option', { name: /Landing site/ }));

    expect(within(rail() as HTMLElement).getByText('Hero rewrite')).toBeTruthy();
    expect(within(rail() as HTMLElement).queryByText('Plan the launch')).toBeNull();
    expect(within(scopeHead()).getByRole('button', { name: 'Landing site' })).toBeTruthy();
  });
});

describe('the scope chip arrives with the first project (spec decision 6)', () => {
  const created = {
    ...project('p-new', 'Trip planning', '/data/projects/trip-planning'),
    kind: 'empty',
  };

  beforeEach(() => {
    setUpScreen();
    listProjects.mockResolvedValue({ success: true, activeId: null, projects: [] });
    listThreads.mockResolvedValue({
      success: true,
      threads: [chat('t-home', 'Trip packing list', null, 1)],
    });
    createEmptyProject.mockResolvedValue({
      success: true,
      project: created,
      projects: [created],
      activeId: 'p-new',
    });
  });
  afterEach(tearDownScreen);

  /** The panel's rows and section heads, by kind and order: text may change, rows may not. */
  const railShape = () =>
    [...(rail() as HTMLElement).querySelectorAll('.wb-nav-scroll :is(.wb-row, .wb-sect, .wb-link-row)')].map(
      (el) => el.className.split(' ')[0]
    );

  it('has no chip before the first project, then one after the title, and Home gains no row', async () => {
    await renderScreen();
    expect(title()).toBe('thread:Trip packing list');
    expect(chip()).toBeNull();
    const homeShape = railShape();

    fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Home' }));
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Start one with no folder' }));
    fireEvent.change(screen.getByPlaceholderText('Trip planning'), {
      target: { value: 'Trip planning' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(createEmptyProject).toHaveBeenCalledWith({ name: 'Trip planning' }));

    // Inside the new project, on its empty composer, with the chip after the title.
    await waitFor(() => expect(chip()).toBeTruthy());
    expect(title()).toBe('thread:New chat');
    expect(chip()?.textContent).toContain('Trip planning');
    const titleEl = screen.getByTestId('thread-title');
    expect(titleEl.compareDocumentPosition(chip()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Back at Home, its list is what it was.
    switchWithChip(/^Home/);
    expect(title()).toBe('thread:Trip packing list');
    expect(railShape()).toEqual(homeShape);
    expect(within(rail() as HTMLElement).queryByText('Trip planning')).toBeNull();
  });
});
