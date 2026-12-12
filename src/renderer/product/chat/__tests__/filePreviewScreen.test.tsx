import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import * as ipcCalls from './ipcCalls';
import {
  inspectSources,
  renderScreen,
  setInspectorBeside,
  setUpScreen,
  startInspectorClosed,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));
vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));

const readFile = vi.fn();
const listFolder = vi.fn();
const openFile = vi.fn();

stubElectronAPI({
  projects: {
    readFile: ipcCalls.track((...args: unknown[]) => readFile(...args)),
    listFolder: ipcCalls.track((...args: unknown[]) => listFolder(...args)),
    openFile: ipcCalls.track((...args: unknown[]) => openFile(...args)),
  },
});

const details = () => screen.queryByRole('complementary', { name: 'Details' });
const selectedTab = () =>
  within(details()!)
    .getAllByRole('button')
    .find((button) => button.classList.contains('is-on'))?.textContent;

/** The project's hub plus one added folder, as main lists them. */
function withExtraFolder() {
  inspectSources.mockResolvedValue({
    success: true,
    inspect: {
      projectId: 'p1',
      stale: false,
      sources: [
        {
          id: 'project',
          path: '.',
          hostPath: '/Users/ada/Documents/Job Search',
          retrieval: 'files',
          visibility: 'hub',
          isHub: true,
        },
        {
          id: 'reading',
          path: '/Users/ada/Reading',
          hostPath: '/Users/ada/Reading',
          retrieval: 'files',
          visibility: 'readonly',
          isHub: false,
        },
      ],
    },
  });
}

async function click(name: string | RegExp) {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })));
  await ipcCalls.settle();
}

/** Lists a folder's files: its row's name, titled by the source id. */
async function openFolder(sourceId: string) {
  await act(async () => fireEvent.click(screen.getByTitle(`Show files in ${sourceId}`)));
  await ipcCalls.settle();
}

beforeEach(() => {
  setUpScreen();
  readFile.mockImplementation(({ relPath }: { relPath: string }) =>
    Promise.resolve({
      success: true,
      name: relPath.split('/').pop(),
      size: 9,
      kindLabel: 'Markdown',
      modifiedMs: 0,
      preview: { kind: 'markdown', text: `# ${relPath}` },
    })
  );
  listFolder.mockImplementation(({ relPath }: { relPath: string }) =>
    Promise.resolve(
      relPath === ''
        ? {
            success: true,
            entries: [
              { name: 'letters', kind: 'dir', modifiedMs: null },
              { name: 'plan.md', kind: 'file', modifiedMs: null },
            ],
            hidden: 0,
            truncated: false,
          }
        : {
            success: true,
            entries: [{ name: 'acme.md', kind: 'file', modifiedMs: null }],
            hidden: 0,
            truncated: false,
          }
    )
  );
  openFile.mockResolvedValue({ success: true });
});

afterEach(tearDownScreen);

describe('File preview in the Project tab (ADR 0078 §6)', () => {
  it('opens over the folder level, and Back returns to that level', async () => {
    await renderScreen();
    await openFolder('project');
    await click('letters');
    await click('acme.md');

    const preview = screen.getByRole('region', { name: 'Preview acme.md' });
    expect(readFile).toHaveBeenCalledWith({ projectId: 'p1', sourceId: 'project', relPath: 'letters/acme.md' });
    expect(within(preview).getByText('# letters/acme.md')).toBeTruthy();
    expect(within(preview).getByText('Job Search/letters/acme.md')).toBeTruthy();
    expect(within(preview).queryByText('Changed in this chat')).toBeNull();
    expect(document.activeElement).toBe(within(preview).getByRole('button', { name: 'Back to files' }));

    // Escape belongs to the center pane while focus is there.
    const outside = screen.getByRole('switch', { name: 'Tools' });
    outside.focus();
    await act(async () => fireEvent.keyDown(outside, { key: 'Escape' }));
    expect(screen.getByRole('region', { name: 'Preview acme.md' })).toBeTruthy();

    await click('Back to files');
    expect(screen.queryByRole('region', { name: /^Preview/ })).toBeNull();
    // The browser stayed on the same level, without listing it again.
    const crumbs = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(crumbs).getByRole('button', { name: 'letters' }).getAttribute('aria-current')).toBe('location');
    expect(listFolder).toHaveBeenCalledTimes(2);
  });

  it('closes on Escape in the overlay inspector without closing the inspector', async () => {
    setInspectorBeside(false);
    startInspectorClosed();
    await renderScreen();
    await click('Show details');
    await openFolder('project');
    await click('plan.md');
    expect(screen.getByRole('region', { name: 'Preview plan.md' })).toBeTruthy();

    await act(async () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }));
    expect(screen.queryByRole('region', { name: /^Preview/ })).toBeNull();
    expect(details()).toBeTruthy();

    // With no preview, Escape closes the overlay as before.
    await act(async () => fireEvent.keyDown(document.body, { key: 'Escape' }));
    expect(details()).toBeNull();
  });

  it('adds a main-folder file to the chat from the preview', async () => {
    await renderScreen();
    await openFolder('project');
    await click('plan.md');
    await click('Add to chat');
    expect(screen.getByText('insert:plan.md#1')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Added plan.md to the message.');
  });

  it("has no Add to chat for an added folder's files", async () => {
    withExtraFolder();
    await renderScreen();
    await openFolder('reading');
    await click('plan.md');
    const preview = screen.getByRole('region', { name: 'Preview plan.md' });
    expect(within(preview).queryByRole('button', { name: 'Add to chat' })).toBeNull();
    expect(within(preview).getByText('reading/plan.md')).toBeTruthy();
  });

  it('opens a file in its app from the preview and shows a refusal', async () => {
    openFile.mockResolvedValue({ success: false, error: 'run.command could run a program.' });
    await renderScreen();
    await openFolder('project');
    await click('plan.md');
    await click('Open');
    expect(openFile).toHaveBeenCalledWith({ projectId: 'p1', sourceId: 'project', relPath: 'plan.md', reveal: false });
    expect(screen.getByText('run.command could run a program.')).toBeTruthy();
    await click('Show in Finder');
    expect(openFile).toHaveBeenLastCalledWith(expect.objectContaining({ reveal: true }));
  });

  it('shows name, size and kind for a file with no preview', async () => {
    readFile.mockResolvedValue({
      success: true,
      name: 'deck.pdf',
      size: 2048,
      kindLabel: 'PDF document',
      modifiedMs: 0,
      preview: null,
    });
    await renderScreen();
    await openFolder('project');
    await click('plan.md');
    const preview = screen.getByRole('region', { name: 'Preview plan.md' });
    expect(within(preview).getByText('PDF document')).toBeTruthy();
    expect(within(preview).getByText('2 KB')).toBeTruthy();
  });
});

describe('Files line names (ADR 0078 §7)', () => {
  it('open the inspector on the Project tab with the preview', async () => {
    startInspectorClosed();
    await renderScreen();
    expect(details()).toBeNull();

    await click('Files line: letters/acme.md');
    expect(details()).toBeTruthy();
    expect(selectedTab()).toBe('Project');
    const preview = screen.getByRole('region', { name: 'Preview acme.md' });
    expect(within(preview).getByText('Changed in this chat')).toBeTruthy();
    expect(readFile).toHaveBeenCalledWith({ projectId: 'p1', sourceId: 'project', relPath: 'letters/acme.md' });

    // A second name opens while the tab stays open.
    await click('Back to files');
    await click('Files line: letters/acme.md');
    expect(screen.getByRole('region', { name: 'Preview acme.md' })).toBeTruthy();

    // Back shows the folder list; the request doesn't open the preview again on a later mount.
    await click('Back to files');
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Hide details' })[0]));
    await click('Show details');
    expect(screen.queryByRole('region', { name: /^Preview/ })).toBeNull();
  });
});
