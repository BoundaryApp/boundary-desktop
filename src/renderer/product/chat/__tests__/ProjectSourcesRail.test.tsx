import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type {
  HermesProjectRecord,
  HermesProjectRemoveResult,
  HermesProjectSourcesInspect,
} from '../../../../shared/types/hermesProjectTypes';
import { replied } from '../../../__tests__/mockReplies';
import { ProjectSourcesRail } from '../ProjectSourcesRail';
import { resetCodingFoldersStoreForTests } from '../codingFoldersStore';
import { flushMenu, openMenu } from '../../../__tests__/openMenu';

const getStatus = vi.fn();
const listCodingFolders = vi.fn();
const codingAgentBusy = vi.fn();
const setProjectFolderCoding = vi.fn();
const restartHermes = vi.fn();
const inspectRemove = vi.fn();
const removeProject = vi.fn();
const listFolder = vi.fn();

stubElectronAPI({
  onboarding: {
    getStatus: (...args: unknown[]) => getStatus(...args),
  },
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

/** The rail for `project` with only its hub, every handler a no-op; `props` overrides any. */
const renderRail = (props: Partial<React.ComponentProps<typeof ProjectSourcesRail>> = {}) =>
  render(
    <ProjectSourcesRail
      project={project}
      inspect={inspect({})}
      onChangeFolder={noop}
      onChooseFolder={noop}
      onRevealHub={noop}
      onRevealSource={noop}
      onRefreshIndex={noop}
      onAddFolder={noop}
      onRemoveSource={noop}
      connecting={false}
      rpcAvailable
      role={null}
      {...props}
    />
  );

const bothConfigured = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'local' as const,
  slots: {
    local: {
      configured: true,
      modelId: 'qwen3:14b',
      health: 'reachable' as const,
    },
    openrouter: {
      configured: true,
      modelId: 'anthropic/claude-sonnet-4',
      health: 'reachable' as const,
    },
  },
};

/** The inspector's stack rows, first to last. */
const stackRows = () =>
  within(screen.getByRole('list', { name: /in order$/ }))
    .getAllByRole('listitem')
    .map((row) => row.textContent);

describe('ProjectSourcesRail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCodingFoldersStoreForTests();
    listCodingFolders.mockResolvedValue({ success: true, managed: true, grants: [] });
    codingAgentBusy.mockResolvedValue({ busy: false, sessions: [] });
    setProjectFolderCoding.mockResolvedValue({ success: true, managed: true, grants: [] });
    getStatus.mockResolvedValue(bothConfigured);
  });

  it('lists the hub source with Open and no files until a folder is opened', () => {
    renderRail();
    expect(screen.getByText('project')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(1);
    expect(screen.queryByText('Files')).toBeNull();
    expect(screen.queryByText('Index')).toBeNull();
    expect(screen.queryByText('scratch.md')).toBeNull();
    expect(screen.queryByText('notes/resume.md')).toBeNull();
    expect(screen.queryByText('Opens under the hub')).toBeNull();
  });

  it("opens a folder's files in place of the folder list, and Folders goes back (ADR 0078 §4)", async () => {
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
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();

    fireEvent.click(within(crumbs).getByRole('button', { name: 'Folders' }));
    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Folder path' })).toBeNull();
  });

  it('closes the file list when the project changes', async () => {
    listFolder.mockResolvedValue({ success: true, entries: [], hidden: 0, truncated: false });
    const view = renderRail();
    fireEvent.click(screen.getByTitle('Show files in project'));
    expect(await screen.findByText('This folder is empty.')).toBeTruthy();

    const rail = (shown: HermesProjectRecord) => (
      <ProjectSourcesRail
        project={shown}
        inspect={inspect({ projectId: shown.id })}
        onChangeFolder={noop}
        onChooseFolder={noop}
        onRevealHub={noop}
        onRevealSource={noop}
        onRefreshIndex={noop}
        onAddFolder={noop}
        onRemoveSource={noop}
        connecting={false}
        rpcAvailable
        role={null}
      />
    );
    view.rerender(rail({ ...project, id: 'p2', name: 'Taxes' }));
    view.rerender(rail(project));
    expect(screen.queryByRole('navigation', { name: 'Folder path' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy();
  });

  it('ends with the Inference footer, closed, which opens to the stack (ADR 0078 §8)', async () => {
    renderRail();
    const toggle = screen.getByRole('button', { name: /^Inference/ });
    await waitFor(() => expect(toggle.textContent).toBe('InferenceLocal · qwen3:14b'));
    const foot = screen.getByRole('region', { name: 'Inference' });
    expect(foot.parentElement?.lastElementChild).toBe(foot);
    fireEvent.click(toggle);
    expect(stackRows()).toEqual(['1Local · qwen3:14bOn this Mac']);
  });

  it('shows a quiet pin on the glyph when the project is pinned', () => {
    renderRail({
      project: {
        ...project,
        inference: { mode: 'local', modelId: 'qwen3:14b' },
      },
    });
    expect(document.querySelector('.wb-inf-pin.is-local')).toBeTruthy();
  });

  it('opens each source from its Open button and keeps Remove on extras only', () => {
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
        ],
      }),
      onRevealSource,
      onRemoveSource,
    });
    const opens = screen.getAllByRole('button', { name: 'Open' });
    expect(opens).toHaveLength(2);
    fireEvent.click(opens[0]);
    fireEvent.click(opens[1]);
    expect(onRevealSource).toHaveBeenNthCalledWith(1, 'project');
    expect(onRevealSource).toHaveBeenNthCalledWith(2, 'notes-vault');
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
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
    expect(screen.getByRole('menuitem', { name: 'Open in Finder' })).toBeTruthy();
  });

  it('closes the project actions menu on an outside click and on Escape', async () => {
    renderRail();
    const more = screen.getByRole('button', { name: 'Project actions' });
    openMenu(more);
    expect(screen.getByRole('menu')).toBeTruthy();
    // Radix listens for outside presses a tick after opening.
    await flushMenu();
    const outside = screen.getByText('project');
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
    fireEvent.click(screen.getByRole('button', { name: 'Add…' }));
    expect(onAddFolder).toHaveBeenCalledTimes(1);
    expect(onChangeFolder).not.toHaveBeenCalled();
  });

  it('shows a stale banner and Refresh index in the menu after a remounted extra', () => {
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
    expect(
      screen.getAllByText('Read-only').some((el) => el.closest('.wb-src'))
    ).toBe(true);
    expect(screen.getByText('Index is behind the files.')).toBeTruthy();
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

    it('allows coding on the project folder from a popover', async () => {
      renderRail({ inspect: withTokens() });
      fireEvent.click(await screen.findByRole('button', { name: 'Allow coding…' }));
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

    it('closes the allow-coding popover on Escape and returns focus to its button', async () => {
      renderRail({ inspect: withTokens() });
      const allow = await screen.findByRole('button', { name: 'Allow coding…' });
      fireEvent.click(allow);
      expect(screen.getByRole('dialog')).toBeTruthy();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(allow);
    });

    it('offers to wait when a coding task is running', async () => {
      codingAgentBusy.mockResolvedValue({ busy: true, sessions: ['Fix header layout'] });
      renderRail({ inspect: withTokens() });
      fireEvent.click(await screen.findByRole('button', { name: 'Allow coding…' }));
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
      fireEvent.click(await screen.findByRole('button', { name: 'Allow coding…' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Allow coding' }));
      await waitFor(() => expect(setProjectFolderCoding).toHaveBeenCalled());
      expect(await screen.findByRole('button', { name: 'Allow when it finishes' })).toBeTruthy();
      expect(screen.getByText(/Fix header layout/)).toBeTruthy();
    });

    it('hides Allow coding on a developer stack', async () => {
      listCodingFolders.mockResolvedValue({ success: false, managed: false, grants: [] });
      renderRail({ inspect: withTokens() });
      await replied(listCodingFolders);
      expect(screen.queryByRole('button', { name: 'Allow coding…' })).toBeNull();
    });
  });
});
