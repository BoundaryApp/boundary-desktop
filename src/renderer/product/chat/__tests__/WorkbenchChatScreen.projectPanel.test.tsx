import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ipcCalls from './ipcCalls';
import {
  inspectSources,
  listProjects,
  renderScreen,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

const panel = () => document.querySelector('aside.wb-left') as HTMLElement | null;
const sections = () =>
  within(panel()!)
    .queryAllByRole('region')
    .map((region) => region.getAttribute('aria-label'));

async function click(name: string | RegExp) {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })));
  await ipcCalls.settle();
}

const hub = (hostPath: string) => ({
  id: 'project',
  path: '.',
  hostPath,
  retrieval: 'files',
  visibility: 'hub',
  isHub: true,
});

/** A project made a moment ago: no chats, only its own folder. */
function withNewProject() {
  listProjects.mockResolvedValue({
    success: true,
    activeId: 'p1',
    projects: [
      {
        id: 'p1',
        name: 'Job Search',
        hostPath: '/Users/ada/Documents/Job Search',
        containerPath: '/opt/projects/job-search',
        slug: 'job-search',
        kind: 'host-folder',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'p2',
        name: 'Trip planning',
        hostPath: '/Users/ada/Documents/Trip planning',
        containerPath: '/opt/projects/trip-planning',
        slug: 'trip-planning',
        kind: 'host-folder',
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      },
    ],
  });
  inspectSources.mockImplementation(({ projectId }: { projectId: string }) =>
    Promise.resolve({
      success: true,
      inspect: {
        projectId,
        registryExists: false,
        stale: false,
        sources: [hub(projectId === 'p2' ? '/Users/ada/Documents/Trip planning' : '/Users/ada/Documents/Job Search')],
        index: [],
      },
    })
  );
}

/** The project with one extra folder the agents can't see yet. */
function withUnmountedExtra() {
  inspectSources.mockResolvedValue({
    success: true,
    inspect: {
      projectId: 'p1',
      registryExists: true,
      stale: false,
      sources: [
        hub('/Users/ada/Documents/Job Search'),
        {
          id: 'notes-vault',
          path: '/Users/ada/Notes/this-project',
          hostPath: '/Users/ada/Notes/this-project',
          retrieval: 'files',
          visibility: 'unmounted',
          isHub: false,
        },
      ],
      index: [],
      nextStep: {
        tone: 'deny',
        title: 'notes-vault isn’t visible yet.',
        body: 'Remount from this screen, then Refresh index.',
      },
    },
  });
}

beforeEach(setUpScreen);
afterEach(tearDownScreen);

describe("The project's panel on the left (quiet start phase 5)", () => {
  it("shows a new project's Chats, Files, Folders and model footer, with a line where each is empty", async () => {
    withNewProject();
    await renderScreen();
    // Opening the newest chat puts the screen in its project; switch to the new one.
    const head = document.querySelector('.wb-scope-head') as HTMLElement;
    await act(async () => fireEvent.click(within(head).getByRole('button', { name: 'Job Search' })));
    await act(async () => fireEvent.click(screen.getByRole('option', { name: /Trip planning/ })));
    await ipcCalls.settle();

    expect(sections()).toEqual(['Chats', 'Files', 'Folders', 'Inference']);
    const left = panel()!;
    expect(within(left).getByText(/^No chats in Trip planning yet\./)).toBeTruthy();
    // Nothing recent yet, so Files opens on All files: the project's own folder.
    expect(within(left).getByRole('radio', { name: 'All files' }).getAttribute('aria-checked')).toBe('true');
    expect(within(left).getByTitle('Show files in project')).toBeTruthy();
    fireEvent.click(within(left).getByRole('radio', { name: 'Recent' }));
    expect(within(left).getByText('Files the agents change and the files you open show up here.')).toBeTruthy();
    expect(within(within(left).getByTestId('folder-project')).getByText('Can edit')).toBeTruthy();

    // The model footer sits under the scrolling list, not inside it.
    const foot = within(left).getByRole('region', { name: 'Inference' });
    expect(left.querySelector('.wb-nav-scroll')?.contains(foot)).toBe(false);
    // The built-in agent's section is the project's Chats here.
    expect(within(left).queryByRole('button', { name: /^New .+ chat$/ })).toBeNull();
  });

  it('has no Files, Folders or footer at Home', async () => {
    await renderScreen();
    expect(sections()).toEqual(['Chats', 'Files', 'Folders', 'Inference']);
    await click('Home');
    expect(sections()).toEqual([]);
    expect(within(panel()!).queryByRole('region', { name: 'Inference' })).toBeNull();
  });

  it('leaves the inspector without a Project tab', async () => {
    await renderScreen();
    const details = screen.getByRole('complementary', { name: 'Details' });
    expect(within(details).queryByRole('button', { name: 'Project' })).toBeNull();
    expect(within(details).queryByText('Folders')).toBeNull();
  });

  it('shows a folder warning above Folders, and on the sidebar button while the panel is hidden', async () => {
    withUnmountedExtra();
    await renderScreen();

    const banner = within(panel()!).getByText('notes-vault isn’t visible yet.');
    const folders = within(panel()!).getByRole('region', { name: 'Folders' });
    expect(banner.compareDocumentPosition(folders) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Pinned, the panel shows the banner itself; the inspector toggle never carries the dot now.
    expect(screen.queryByTestId('left-warning-dot')).toBeNull();
    expect(document.querySelector('.wb-insp-toggle .wb-insp-toggle-dot')).toBeNull();

    await click('Hide sidebar');
    const show = screen.getByRole('button', { name: 'Show sidebar: notes-vault isn’t visible yet.' });
    expect(within(show).getByTestId('left-warning-dot')).toBeTruthy();
    expect(show.getAttribute('title')).toContain('notes-vault isn’t visible yet.');

    // Shown again, the panel has the banner and the button is gone.
    await click('Show sidebar: notes-vault isn’t visible yet.');
    expect(within(screen.getByTestId('left-peek')).getByText('notes-vault isn’t visible yet.')).toBeTruthy();
  });

  it('has no dot on the sidebar button without a warning', async () => {
    await renderScreen();
    await click('Hide sidebar');
    const show = screen.getByRole('button', { name: 'Show sidebar' });
    expect(within(show).queryByTestId('left-warning-dot')).toBeNull();
  });
});
