import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { openMenu } from '@boundaryapp/ui/testing';
import { setStackCapabilitiesForTests } from '../../stackCapabilities';
import {
  countProjectSources,
  inspectRemoveProject,
  inspectSources,
  listProjects,
  listThreads,
  moveToProject,
  removeProject,
  renderScreen,
  selectProject,
  setUpScreen,
  tearDownScreen,
  undoProjectMove,
} from './workbenchChatScreenHarness';
import { goToPage } from './goToPage';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

const scopeHead = () => document.querySelector('.wb-scope-head') as HTMLElement;

describe('WorkbenchChatScreen chrome', () => {
  beforeEach(setUpScreen);
  afterEach(tearDownScreen);

  describe('chats belong to projects (ADR 0024)', () => {
    const p2 = {
      id: 'p2',
      name: 'Landing site',
      hostPath: '/Users/ada/code/site',
      containerPath: '/opt/projects/site',
      slug: 'site',
      kind: 'host-folder',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    beforeEach(() => {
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
          p2,
        ],
      });
      listThreads.mockResolvedValue({
        success: true,
        threads: [
          {
            id: 't-hermes',
            title: 'Plan the launch',
            agentSlug: 'assistant',
            kind: 'hermes',
            projectId: 'p1',
            updatedAt: new Date().toISOString(),
          },
          {
            id: 't-site',
            title: 'Hero rewrite',
            agentSlug: 'assistant',
            kind: 'hermes',
            projectId: 'p2',
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      });
    });

    it('switches scope from the header without moving the open chat (ADR 0084 §2)', async () => {
      await renderScreen();
      await screen.findByText('thread:Plan the launch');
      // The rail lists only the shown scope's chats.
      expect(screen.queryByRole('button', { name: 'Hero rewrite' })).toBeNull();

      fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Job Search' }));
      const options = within(screen.getByRole('listbox')).getAllByRole('option');
      expect(options.map((o) => o.textContent)).toEqual([
        expect.stringContaining('Home'),
        expect.stringContaining('Job Search'),
        expect.stringContaining('Landing site'),
      ]);
      expect(options[1].getAttribute('aria-selected')).toBe('true');
      expect(options[2].textContent).toContain('~/code/site');
      fireEvent.click(screen.getByRole('option', { name: /Landing site/ }));

      await waitFor(() => expect(selectProject).toHaveBeenCalledWith({ projectId: 'p2' }));
      for (const [payload] of selectProject.mock.calls) {
        expect(payload).not.toHaveProperty('sessionId');
      }
      // Nothing was open in Landing site yet: its empty composer.
      expect(await screen.findByText('thread:New chat')).toBeTruthy();
      expect(screen.getAllByRole('button', { name: 'Hero rewrite' }).length).toBeGreaterThan(0);
      expect(moveToProject).not.toHaveBeenCalled();

      // The house goes to Home; back in Job Search, its last chat opens again.
      fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Home' }));
      await waitFor(() => expect(selectProject).toHaveBeenLastCalledWith({ projectId: null }));
      expect(within(scopeHead()).queryAllByRole('button', { name: 'Home' })).toHaveLength(1);
      fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Home' }));
      fireEvent.click(screen.getByRole('option', { name: /Job Search/ }));
      expect(await screen.findByText('thread:Plan the launch')).toBeTruthy();
    });

    it('adds a coding folder to the open project, or starts a project from Home', async () => {
      const pickFolder = vi.mocked(window.electronAPI.projects.pickFolder);
      pickFolder.mockResolvedValue({ success: true, canceled: true });
      await renderScreen();
      await screen.findByText('thread:Plan the launch');
      fireEvent.click(screen.getByRole('button', { name: 'Get started: coding folder' }));
      const sheet = await screen.findByRole('dialog');
      expect(sheet.textContent).toContain('Add a folder to Job Search');
      expect(pickFolder).not.toHaveBeenCalled();
      fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));

      fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Home' }));
      await waitFor(() => expect(selectProject).toHaveBeenLastCalledWith({ projectId: null }));
      fireEvent.click(screen.getByRole('button', { name: 'Get started: coding folder' }));
      await waitFor(() => expect(pickFolder).toHaveBeenCalledTimes(1));
    });

    it('brings the rail to a chat opened from another project without selecting it in main', async () => {
      await renderScreen();
      await screen.findByText('thread:Plan the launch');
      goToPage('All chats');
      const list = await screen.findByRole('list', { name: 'All chats' });
      fireEvent.click(within(list).getByText('Hero rewrite'));
      expect(await screen.findByText('thread:Hero rewrite')).toBeTruthy();
      expect(await screen.findByRole('button', { name: 'All chats in Landing site…' })).toBeTruthy();
      // Following the open chat is navigation only: no projects.set_active, no picker reorder.
      expect(selectProject).not.toHaveBeenCalled();
    });

    it('moves selected chats from All chats, says what changes, and undoes', async () => {
      moveToProject.mockResolvedValue({
        success: true,
        moved: [{ sessionId: 't-site', fromProjectId: 'p2', toProjectId: null, markId: 'm1' }],
      });
      undoProjectMove.mockResolvedValue({ success: true, moved: [] });
      await renderScreen();
      await screen.findByText('thread:Plan the launch');
      goToPage('All chats');
      await screen.findByRole('list', { name: 'All chats' });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select Hero rewrite' }));
      fireEvent.click(screen.getByRole('button', { name: 'Move to project…' }));

      const dialog = await screen.findByRole('dialog', { name: /Move “Hero rewrite”/ });
      // The sheet reads a source count, never the full inspect that reads every file.
      await waitFor(() => expect(countProjectSources).toHaveBeenCalledWith({ projectId: 'p1' }));
      const inspectsBefore = inspectSources.mock.calls.length;
      fireEvent.click(within(dialog).getByRole('option', { name: /^Home/ }));
      expect(within(dialog).getByText(/works without a project folder/)).toBeTruthy();
      expect(inspectSources.mock.calls.length).toBe(inspectsBefore);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Move to Home' }));

      await waitFor(() =>
        expect(moveToProject).toHaveBeenCalledWith({ sessionIds: ['t-site'], projectId: null })
      );
      const toast = await screen.findByText('Moved to Home');
      fireEvent.click(within(toast).getByRole('button', { name: 'Undo' }));
      await waitFor(() =>
        expect(undoProjectMove).toHaveBeenCalledWith({
          moves: [{ sessionId: 't-site', fromProjectId: 'p2', toProjectId: null, markId: 'm1' }],
        })
      );
      expect(await screen.findByText('Move undone')).toBeTruthy();
    });
  });

  describe('removing a project (ADR 0067)', () => {
    it('removing the active project leaves the header on Home', async () => {
      inspectRemoveProject.mockResolvedValue({
        success: true,
        projectId: 'p1',
        name: 'Job Search',
        kind: 'host-folder',
        hostPath: '/Users/ada/Documents/Job Search',
        requiresTypedName: false,
      });
      const site = {
        id: 'p2',
        name: 'Landing site',
        hostPath: '/Users/ada/code/site',
        containerPath: '/opt/projects/site',
        slug: 'site',
        kind: 'host-folder',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      const listed = await listProjects.getMockImplementation()?.();
      listProjects.mockResolvedValue({
        success: true,
        activeId: 'p1',
        projects: [...(listed?.projects ?? []), site],
      });
      removeProject.mockResolvedValue({
        success: true,
        removed: true,
        projects: [site],
        activeId: null,
      });
      await renderScreen();
      await screen.findByText('thread:Plan the launch');
      expect(within(scopeHead()).getByRole('button', { name: 'Job Search' })).toBeTruthy();

      openMenu(screen.getByRole('button', { name: 'Project actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Remove project…' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Remove project' }));

      await waitFor(() => expect(removeProject).toHaveBeenCalledWith({ projectId: 'p1' }));
      await waitFor(() =>
        expect(within(scopeHead()).queryByRole('button', { name: 'Job Search' })).toBeNull()
      );
      // At Home the header is the one Home ▾ button, with no house before it.
      const home = within(scopeHead()).getByRole('button', { name: 'Home' });
      expect(home.getAttribute('aria-haspopup')).toBe('listbox');
      expect(screen.queryByRole('heading', { name: 'Remove Job Search?' })).toBeNull();
    });
  });

  describe('a stack on another computer (ADR 0062)', () => {
    afterEach(() => setStackCapabilitiesForTests({}));

    it('shows why there are no projects instead of an error', async () => {
      setStackCapabilitiesForTests({ hostFolders: false });
      listProjects.mockResolvedValue({ success: true, projects: [], activeId: null, connecting: false });
      await renderScreen();
      fireEvent.click(within(scopeHead()).getByRole('button', { name: 'Home' }));

      expect(
        await screen.findByText("Your agent runs on another computer, so it can't use folders on this one.")
      ).toBeTruthy();
      expect(screen.queryByText(/Could not load projects|no folder on this computer/)).toBeNull();
      expect(screen.queryByRole('button', { name: /New project…/ })).toBeNull();
    });
  });
});
