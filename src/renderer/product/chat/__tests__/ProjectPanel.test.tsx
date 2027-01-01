import '../../../__tests__/asMac';
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type {
  HermesProjectRecord,
  HermesProjectRemoveResult,
  HermesProjectSourcesInspect,
} from '../../../../shared/types/hermesProjectTypes';
import { replied } from '../../../__tests__/mockReplies';
import { ProjectPanel } from '../ProjectPanel';
import { resetCodingFoldersStoreForTests } from '../codingFoldersStore';
import { resetFilesViewChoicesForTests, resetOpenedFilesForTests } from '../openedFiles';
import { flushMenu, openMenu } from '@boundaryapp/ui/testing';
import { FILE_MANAGER } from '../../thisHost';

const listCodingFolders = vi.fn();
const codingAgentBusy = vi.fn();
const setProjectFolderCoding = vi.fn();
const restartHermes = vi.fn();
const inspectRemove = vi.fn();
const removeProject = vi.fn();
const listFolder = vi.fn();

stubElectronAPI({
  projects: {
    inspectRemove: (...args: unknown[]) => inspectRemove(...args),
    remove: (...args: unknown[]) => removeProject(...args),
    listFolder: (...args: unknown[]) => listFolder(...args),
  },
  codingFolders: {
    list: (...args: unknown[]) => listCodingFolders(...args),
    busy: (...args: unknown[]) => codingAgentBusy(...args),
    setProjectFolder: (...args: unknown[]) => setProjectFolderCoding(...args),
    restartHermes: (...args: unknown[]) => restartHermes(...args),
    onProgress: () => () => {},
  },
});

const project: HermesProjectRecord = {
  id: 'p1',
  name: 'Job Search',
  hostPath: '/Users/ada/Documents/Job Search',
  containerPath: '/opt/projects/job-search',
  slug: 'job-search',
  kind: 'host-folder',
  inference: { mode: 'inherit' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

function inspect(
  partial: Partial<HermesProjectSourcesInspect>
): HermesProjectSourcesInspect {
  return {
    projectId: 'p1',
    stale: false,
    sources: [
      {
        id: 'project',
        path: '.',
        hostPath: project.hostPath,
        retrieval: 'files',
        visibility: 'hub',
        isHub: true,
      },
    ],
    ...partial,
  };
}

const noop = () => {};

const noChats: React.ComponentProps<typeof ProjectPanel>['chats'] = {
  chats: [],
  activeThreadId: null,
  sameChat: (a: string | null | undefined, b: string | null | undefined) => a === b,
  loading: false,
  onOpenThread: noop,
  onNewChat: noop,
  onOpenAllChats: noop,
};

/** The panel for `project` with only its hub, every handler a no-op; `props` overrides any. */
const renderRail = (props: Partial<React.ComponentProps<typeof ProjectPanel>> = {}) =>
  render(
    <ProjectPanel
      project={project}
      inspect={inspect({})}
      chats={noChats}
      onPreview={noop}
      onChangeFolder={noop}
      onRevealHub={noop}
      onRevealSource={noop}
      onRefreshIndex={noop}
      onAddFolder={noop}
      onRemoveSource={noop}
      connecting={false}
      rpcAvailable
      {...props}
    />
  );


describe('ProjectPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCodingFoldersStoreForTests();
    resetFilesViewChoicesForTests();
    resetOpenedFilesForTests();
    listCodingFolders.mockResolvedValue({ success: true, managed: true, grants: [] });
    codingAgentBusy.mockResolvedValue({ busy: false, sessions: [] });
    setProjectFolderCoding.mockResolvedValue({ success: true, managed: true, grants: [] });
  });

  it('shows Chats, Files and Folders, each with a line where it has nothing (quiet start decision 4)', () => {
    renderRail();
    const sections = screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'));
    expect(sections).toEqual(['Chats', 'Files', 'Folders']);
    expect(screen.getByText(/^No chats in Job Search yet\./)).toBeTruthy();
    // Files opens on All files with nothing recent: the project's folders, to list.
    expect(screen.getByRole('radio', { name: 'All files' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTitle('Show files in project')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Recent' }));
    expect(screen.getByText('Files the agents change and the files you open show up here.')).toBeTruthy();
    // The main folder with its access tag.
    const row = screen.getByTestId('folder-project');
    expect(within(row).getByText('Can edit')).toBeTruthy();
  });

  it('says so when a project has no folders yet', () => {
    renderRail({ inspect: inspect({ sources: [] }) });
    expect(screen.getByText('No folders yet.')).toBeTruthy();
    expect(screen.getByText('No folders to list yet.')).toBeTruthy();
  });

  it('lists the project chats newest first and opens one', () => {
    const onOpenThread = vi.fn();
    const onNewChat = vi.fn();
    renderRail({
      chats: {
        ...noChats,
        chats: [
          { id: 't1', title: 'Plan the launch', kind: 'hermes', updatedAt: '2026-01-02T00:00:00.000Z' },
          { id: 't2', title: '', kind: 'hermes', updatedAt: '2026-01-01T00:00:00.000Z' },
        ] as never,
        activeThreadId: 't1',
        onOpenThread,
        onNewChat,
      },
    });
    const chats = screen.getByRole('region', { name: 'Chats' });
    const rows = within(chats).getAllByRole('button').filter((b) => b.classList.contains('wb-row'));
    expect(rows.map((b) => b.textContent)).toEqual(['Plan the launch', 'New chat']);
    expect(rows[0].className).toContain('is-on');
    fireEvent.click(rows[1]);
    expect(onOpenThread).toHaveBeenCalledWith('t2');
    fireEvent.click(within(chats).getByRole('button', { name: 'New chat in Job Search' }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('lists five chats and links to the rest, with none marked while no conversation is open', () => {
    const onOpenAllChats = vi.fn();
    const chats = [1, 2, 3, 4, 5, 6].map((i) => ({ id: `t${i}`, title: `Chat ${i}`, kind: 'hermes' as const }));
    renderRail({ chats: { ...noChats, chats, onOpenAllChats } });
    const section = screen.getByRole('region', { name: 'Chats' });
    const rows = within(section).getAllByRole('button', { name: /^Chat \d/ });
    expect(rows.map((row) => row.textContent)).toEqual(['Chat 1', 'Chat 2', 'Chat 3', 'Chat 4', 'Chat 5']);
    expect(rows.some((row) => row.classList.contains('is-on'))).toBe(false);
    const link = within(section).getByRole('button', { name: 'All chats in Job Search…' });
    expect(link.title).toBe('All chats in Job Search');
    fireEvent.click(link);
    expect(onOpenAllChats).toHaveBeenCalledTimes(1);
  });

  it("lists a folder's files under All files, and Folders goes back (ADR 0078 §4)", async () => {
    listFolder.mockResolvedValue({
      success: true,
      entries: [{ name: 'resume.md', kind: 'file', modifiedMs: null }],
      hidden: 0,
      truncated: false,
    });
    renderRail();

    fireEvent.click(screen.getByTitle('Show files in project'));

    expect(await screen.findByRole('button', { name: 'Open resume.md' })).toBeTruthy();
    expect(listFolder).toHaveBeenCalledWith({
      projectId: 'p1',
      sourceId: 'project',
      relPath: '',
      includeHidden: false,
    });
    const crumbs = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(crumbs).getByRole('button', { name: 'Job Search' }).getAttribute('aria-current')).toBe(
      'location'
    );
    expect(screen.queryByTitle('Show files in project')).toBeNull();

    fireEvent.click(within(crumbs).getByRole('button', { name: 'Folders' }));
    expect(screen.getByTitle('Show files in project')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Folder path' })).toBeNull();
  });

  it('closes the file list when the project changes', async () => {
    listFolder.mockResolvedValue({ success: true, entries: [], hidden: 0, truncated: false });
    const view = renderRail();
    fireEvent.click(screen.getByTitle('Show files in project'));
    expect(await screen.findByText('This folder is empty.')).toBeTruthy();

    const rail = (shown: HermesProjectRecord) => (
      <ProjectPanel
        project={shown}
        inspect={inspect({ projectId: shown.id })}
        chats={noChats}
        onPreview={noop}
        onChangeFolder={noop}
        onRevealHub={noop}
        onRevealSource={noop}
        onRefreshIndex={noop}
        onAddFolder={noop}
        onRemoveSource={noop}
        connecting={false}
        rpcAvailable
      />
    );
    view.rerender(rail({ ...project, id: 'p2', name: 'Taxes' }));
    view.rerender(rail(project));
    expect(screen.queryByRole('navigation', { name: 'Folder path' })).toBeNull();
    expect(screen.getByTitle('Show files in project')).toBeTruthy();
  });

  it('tags each folder with its access and keeps Open in Finder and Remove in its menu', () => {
    const onRevealSource = vi.fn();
    const onRemoveSource = vi.fn();
    renderRail({
      inspect: inspect({
        sources: [
          {
            id: 'project',
            path: '.',
            hostPath: project.hostPath,
            retrieval: 'files',
            visibility: 'hub',
            isHub: true,
          },
          {
            id: 'notes-vault',
            path: '/Users/ada/Notes/this-project',
            hostPath: '/Users/ada/Notes/this-project',
            retrieval: 'files',
            visibility: 'readonly',
            isHub: false,
          },
          {
            id: 'archive',
            path: '/Volumes/Archive',
            hostPath: '/Volumes/Archive',
            retrieval: 'files',
            visibility: 'unmounted',
            isHub: false,
          },
        ],
      }),
      onRevealSource,
      onRemoveSource,
    });
    expect(within(screen.getByTestId('folder-project')).getByText('Can edit')).toBeTruthy();
    expect(within(screen.getByTestId('folder-notes-vault')).getByText('Read only')).toBeTruthy();
    expect(within(screen.getByTestId('folder-archive')).getByText('Not visible')).toBeTruthy();

    openMenu(screen.getByRole('button', { name: 'project actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: `Open in ${FILE_MANAGER}` }));
    expect(onRevealSource).toHaveBeenCalledWith('project');

    openMenu(screen.getByRole('button', { name: 'notes-vault actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
    expect(onRemoveSource).toHaveBeenCalledWith('notes-vault');
  });

  it('marks a project folder that is shared with a Circle, and says who gets what is written', async () => {
    stubElectronAPI({
      circles: {
        foldersOnMac: async () => ({
          success: true,
          folders: [
            {
              key: 'k',
              circle: 'c',
              circleName: 'Studio',
              name: 'Job Search',
              root: `${project.hostPath}/`,
              role: 'editor',
              defaultRole: 'editor',
              people: 4,
              managers: ['Maya'],
              ended: null as number | null,
            },
          ],
        }),
      },
    });
    renderRail();
    expect(await screen.findByText('Shared · Studio')).toBeTruthy();
    expect(
      screen.getByText(
        'Everyone in Studio can edit. Anything you or Hermes writes here goes to all 4 people in it. If you allow coding, the coding agent’s changes sync too.'
      )
    ).toBeTruthy();
  });

  it('names a renamed built-in agent in the folder and shared-folder lines', async () => {
    const changed = new Set<() => void>();
    let name = 'Hermes';
    // The stub stays on the shared fake, so a later test would see the renamed agent.
    const { list, onChanged } = window.electronAPI.agents;
    onTestFinished(() => void stubElectronAPI({ agents: { list, onChanged } }));
    stubElectronAPI({
      agents: {
        list: async () => ({
          success: true,
          agents: [{ slug: 'assistant', displayName: name, handle: name, role: '', builtIn: true, createdAt: '' }],
        }),
        onChanged: (listener: () => void) => {
          changed.add(listener);
          return () => changed.delete(listener);
        },
      },
      circles: {
        foldersOnMac: async () => ({
          success: true,
          folders: [
            {
              key: 'k',
              circle: 'c',
              circleName: 'Studio',
              name: 'Job Search',
              root: `${project.hostPath}/`,
              role: 'reader',
              defaultRole: 'reader',
              people: 4,
              managers: ['Maya'],
              ended: null as number | null,
            },
          ],
        }),
      },
    });
    renderRail();
    expect(await screen.findByText('Maya manages it. Hermes can read it; changes made here stay on this Mac.')).toBeTruthy();
    name = 'Wren';
    act(() => changed.forEach((listener) => listener()));
    expect(await screen.findByText('Maya manages it. Wren can read it; changes made here stay on this Mac.')).toBeTruthy();
    expect(screen.queryByText(/Hermes can/)).toBeNull();
  });

  it('offers Check a file… in the project menu when the screen can show a check', () => {
    const onCheckFile = vi.fn();
    renderRail({ onCheckFile });
    openMenu(screen.getByRole('button', { name: 'Project actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Check a file…' }));
    expect(onCheckFile).toHaveBeenCalledTimes(1);
  });

  it('opens every project’s coding folders from the project menu', () => {
    const opened = vi.fn();
    const listener = (event: Event) => opened((event as CustomEvent).detail);
    window.addEventListener('boundary:open-settings', listener);
    renderRail();
    openMenu(screen.getByRole('button', { name: 'Project actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'All coding folders…' }));
    window.removeEventListener('boundary:open-settings', listener);
    expect(opened).toHaveBeenCalledWith({ tab: 'coding' });
  });

  it('has no Check a file… without a place to show it', () => {
    renderRail();
    openMenu(screen.getByRole('button', { name: 'Project actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Check a file…' })).toBeNull();
  });

  it('the menu has Remove project… and it opens the sheet', async () => {
    inspectRemove.mockResolvedValue({
      success: true,
      projectId: 'p1',
      name: 'Job Search',
      kind: 'host-folder',
      hostPath: project.hostPath,
      requiresTypedName: false,
    });
    const result: HermesProjectRemoveResult = { success: true, removed: true, projects: [], activeId: null };
    removeProject.mockResolvedValue(result);
    const onProjectRemoved = vi.fn();
    renderRail({ onProjectRemoved });
    openMenu(screen.getByRole('button', { name: 'Project actions' }));
    const items = screen.getAllByRole('menuitem');
    expect(items.at(-1)?.textContent).toBe('Remove project…');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove project…' }));

    expect(await screen.findByRole('heading', { name: 'Remove Job Search?' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove project' }));

    await waitFor(() => expect(onProjectRemoved).toHaveBeenCalledWith(result));
    expect(screen.queryByRole('heading', { name: 'Remove Job Search?' })).toBeNull();
  });

  it('the Remove project… item is disabled while connecting', () => {
    renderRail({ connecting: true });
    openMenu(screen.getByRole('button', { name: 'Project actions' }));
    expect(screen.getByRole('menuitem', { name: 'Remove project…' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('hides Refresh index for hub-only', () => {
    renderRail();
    openMenu(screen.getByRole('button', { name: 'Project actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Refresh index' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Change folder' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: `Open in ${FILE_MANAGER}` })).toBeTruthy();
  });

  it('closes the project actions menu on an outside click and on Escape', async () => {
    renderRail();
    const more = screen.getByRole('button', { name: 'Project actions' });
    openMenu(more);
    expect(screen.getByRole('menu')).toBeTruthy();
    // Radix listens for outside presses a tick after opening.
    await flushMenu();
    const outside = screen.getByText('Folders');
    fireEvent.pointerDown(outside);
    fireEvent.click(outside);
    expect(screen.queryByRole('menu')).toBeNull();

    openMenu(more);
    await flushMenu();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    await flushMenu();
    expect(document.activeElement).toBe(more);
  });

  it('keeps Add separate from Change folder', () => {
    const onAddFolder = vi.fn();
    const onChangeFolder = vi.fn();
    renderRail({ onChangeFolder, onAddFolder });
    fireEvent.click(screen.getByRole('button', { name: 'Add a folder' }));
    expect(onAddFolder).toHaveBeenCalledTimes(1);
    expect(onChangeFolder).not.toHaveBeenCalled();
  });

  it('shows a stale banner above Folders and Refresh index in the menu after a remounted extra', () => {
    renderRail({
      inspect: inspect({
        stale: true,
        sources: [
          {
            id: 'project',
            path: '.',
            hostPath: project.hostPath,
            retrieval: 'files',
            visibility: 'hub',
            isHub: true,
          },
          {
            id: 'notes-vault',
            path: '/Users/ada/Notes/this-project',
            hostPath: '/Users/ada/Notes/this-project',
            retrieval: 'files',
            visibility: 'readonly',
            isHub: false,
          },
        ],
        nextStep: {
          tone: 'ok',
          title: 'Index is behind the files.',
          body: 'Refresh rewrites INDEX.md from this Mac.',
        },
      }),
    });
    expect(within(screen.getByTestId('folder-notes-vault')).getByText('Read only')).toBeTruthy();
    const banner = screen.getByText('Index is behind the files.');
    // Decision 19: the banner sits above the Folders section.
    const folders = screen.getByRole('region', { name: 'Folders' });
    expect(banner.compareDocumentPosition(folders) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(folders.contains(banner)).toBe(false);
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
    openMenu(screen.getByRole('button', { name: 'Project actions' }));
    expect(screen.getByRole('menuitem', { name: 'Refresh index' })).toBeTruthy();
  });

  describe('coding folders (ADR 0028)', () => {
    const tokens = '/Users/ada/Code/design-tokens';
    const withTokens = () =>
      inspect({
        sources: [
          {
            id: 'project',
            path: '.',
            hostPath: project.hostPath,
            retrieval: 'files',
            visibility: 'hub',
            isHub: true,
          },
          {
            id: 'design-tokens',
            path: tokens,
            hostPath: tokens,
            retrieval: 'files',
            visibility: 'writable',
            isHub: false,
          },
        ],
      });

    it('shows a granted folder as Coding, says Hermes waits, and offers a Hermes restart', async () => {
      listCodingFolders.mockResolvedValue({
        success: true,
        managed: true,
        grants: [
          {
            capability: 'coding',
            resource: tokens,
            createdAt: '2026-10-07T00:00:00.000Z',
            expiresAt: null,
            projectId: 'p1',
            origin: 'add',
            createdByBoundary: false,
            state: 'ready',
            hermesPending: true,
          },
        ],
      });
      renderRail({ inspect: withTokens() });
      expect(
        await screen.findByText('Coding agent can edit · Hermes after its next restart')
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Restart Hermes now' })).toBeTruthy();
      // The 0013 writable warning is for folders inside someone else's grant, not this one.
      expect(screen.queryByText('This extra folder is writable.')).toBeNull();
    });

    const pendingGrant = {
      capability: 'coding' as const,
      resource: tokens,
      createdAt: '2026-10-07T00:00:00.000Z',
      expiresAt: null as string | null,
      projectId: 'p1',
      origin: 'add' as const,
      createdByBoundary: false,
      state: 'ready' as const,
      hermesPending: true,
    };

    it('shows the error when Restart Hermes now fails', async () => {
      listCodingFolders.mockResolvedValue({ success: true, managed: true, grants: [pendingGrant] });
      restartHermes.mockResolvedValue({
        success: false,
        managed: true,
        grants: [pendingGrant],
        error: 'Hermes didn’t restart.',
      });
      renderRail({ inspect: withTokens() });
      fireEvent.click(await screen.findByRole('button', { name: 'Restart Hermes now' }));
      expect((await screen.findByRole('alert')).textContent).toContain('Hermes didn’t restart.');
      expect(screen.getByRole('button', { name: 'Restart Hermes now' })).toBeTruthy();
    });

    it('applies the grants a successful Hermes restart returns', async () => {
      listCodingFolders.mockResolvedValue({ success: true, managed: true, grants: [pendingGrant] });
      restartHermes.mockResolvedValue({
        success: true,
        managed: true,
        grants: [{ ...pendingGrant, hermesPending: false }],
      });
      renderRail({ inspect: withTokens() });
      fireEvent.click(await screen.findByRole('button', { name: 'Restart Hermes now' }));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: /Restart Hermes now|Restarting…/ })).toBeNull()
      );
      expect(screen.queryByRole('alert')).toBeNull();
      expect(restartHermes).toHaveBeenCalledTimes(1);
    });

    const allowCoding = async () => {
      await replied(listCodingFolders);
      openMenu(screen.getByRole('button', { name: 'project actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Allow coding…' }));
    };

    it('allows coding on the project folder from a popover', async () => {
      renderRail({ inspect: withTokens() });
      await allowCoding();
      expect(screen.getByText('Let the coding agent work in Job Search?')).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: 'Allow coding' }));
      await waitFor(() =>
        expect(setProjectFolderCoding).toHaveBeenCalledWith({
          projectId: 'p1',
          enabled: true,
          stopRunningTask: false,
        })
      );
    });

    it('closes the allow-coding popover on Escape and returns focus to the row menu', async () => {
      renderRail({ inspect: withTokens() });
      await allowCoding();
      expect(screen.getByRole('dialog')).toBeTruthy();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'project actions' }));
    });

    it('offers to wait when a coding task is running', async () => {
      codingAgentBusy.mockResolvedValue({ busy: true, sessions: ['Fix header layout'] });
      renderRail({ inspect: withTokens() });
      await allowCoding();
      expect(await screen.findByRole('button', { name: 'Allow when it finishes' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Stop task and allow' })).toBeTruthy();
      expect(screen.getByText(/Fix header layout/)).toBeTruthy();
    });

    it('offers the wait or stop choice again when a task started after the check', async () => {
      setProjectFolderCoding.mockResolvedValue({
        success: false,
        managed: true,
        grants: [],
        error: 'A coding task is running.',
        busy: { busy: true, sessions: ['Fix header layout'] },
      });
      renderRail({ inspect: withTokens() });
      await allowCoding();
      fireEvent.click(await screen.findByRole('button', { name: 'Allow coding' }));
      await waitFor(() => expect(setProjectFolderCoding).toHaveBeenCalled());
      expect(await screen.findByRole('button', { name: 'Allow when it finishes' })).toBeTruthy();
      expect(screen.getByText(/Fix header layout/)).toBeTruthy();
    });

    it('hides Allow coding on a developer stack', async () => {
      listCodingFolders.mockResolvedValue({ success: false, managed: false, grants: [] });
      renderRail({ inspect: withTokens() });
      await replied(listCodingFolders);
      openMenu(screen.getByRole('button', { name: 'project actions' }));
      expect(screen.queryByRole('menuitem', { name: 'Allow coding…' })).toBeNull();
    });
  });
});
