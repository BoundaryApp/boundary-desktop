import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { dispatchAppCommand } from '../../useAppShortcuts';
import { requestChatOpen } from '../chatOpenRequests';
import { OPENED_FILES_STORAGE_KEY, resetOpenedFilesForTests } from '../openedFiles';
import { SEARCH_DELAY_MS } from '../ProjectFiles';
import * as ipcCalls from './ipcCalls';
import { setMockChatFiles } from './workbenchChatScreenMocks';
import {
  inspectSources,
  renderScreen,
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
const searchFiles = vi.fn();

stubElectronAPI({
  projects: {
    readFile: ipcCalls.track((...args: unknown[]) => readFile(...args)),
    listFolder: ipcCalls.track((...args: unknown[]) => listFolder(...args)),
    openFile: ipcCalls.track((...args: unknown[]) => openFile(...args)),
    searchFiles: ipcCalls.track((...args: unknown[]) => searchFiles(...args)),
  },
});

/** The left panel, pinned or peeking; Files is in it (quiet start decision 4). */
const panel = () => document.querySelector('aside.wb-left') as HTMLElement;
const peek = () => screen.queryByTestId('left-peek');
const view = (name: string) => within(panel()).getByRole('radio', { name });
const group = (name: string) => screen.queryByRole('list', { name });
const rowNames = (list: HTMLElement | null) =>
  list ? [...list.querySelectorAll('.wb-browse-row-main')].map((b) => b.textContent) : [];

/** Opens a file's preview from its row, whose name button is titled "Preview <name>". */
async function preview(name: string) {
  await act(async () => fireEvent.click(screen.getByTitle(`Preview ${name}`)));
  await ipcCalls.settle();
}

async function click(name: string | RegExp) {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })));
  await ipcCalls.settle();
}

beforeEach(() => {
  setUpScreen();
  setMockChatFiles([]);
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
  listFolder.mockResolvedValue({
    success: true,
    entries: [
      { name: 'plan.md', kind: 'file', modifiedMs: null },
      { name: 'notes.md', kind: 'file', modifiedMs: null },
    ],
    hidden: 0,
    truncated: false,
  });
  openFile.mockResolvedValue({ success: true });
  searchFiles.mockResolvedValue({ success: true, matches: [], total: 0, truncated: false });
});

afterEach(async () => {
  vi.useRealTimers();
  await tearDownScreen();
});

describe("Recent in the project's panel (ADR 0078 §3)", () => {
  it('opens on All files when this chat changed nothing and nothing was opened', async () => {
    await renderScreen();
    expect(view('All files').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTitle('Show files in project')).toBeTruthy();
    await act(async () => fireEvent.click(view('Recent')));
    expect(group('From this chat')).toBeNull();
    expect(group('You opened')).toBeNull();
    expect(within(panel()).getByText('Files the agents change and the files you open show up here.')).toBeTruthy();
  });

  it("lists this chat's changed files newest first, and opens them with the Changed line", async () => {
    setMockChatFiles(['notes/themes.md', 'drafts/synthesis-v2.md']);
    await renderScreen();
    expect(view('Recent').getAttribute('aria-checked')).toBe('true');
    const chat = group('From this chat');
    expect(rowNames(chat)).toEqual(['themes.mdnotes', 'synthesis-v2.mddrafts']);
    expect(within(chat!).getAllByText('Changed')).toHaveLength(2);

    await preview('themes.md');
    const shown = screen.getByRole('region', { name: 'Preview themes.md' });
    expect(within(shown).getByText('Changed in this chat')).toBeTruthy();
    expect(readFile).toHaveBeenCalledWith({ projectId: 'p1', sourceId: 'project', relPath: 'notes/themes.md' });

    // Back returns to Recent; the file stays under From this chat and isn't repeated.
    await click("‹ Who's here");
    expect(rowNames(group('From this chat'))).toHaveLength(2);
    expect(group('You opened')).toBeNull();
  });

  it('shows eight rows and a count of the rest', async () => {
    setMockChatFiles(Array.from({ length: 11 }, (_, i) => `file-${i}.md`));
    await renderScreen();
    expect(rowNames(group('From this chat'))).toHaveLength(8);
    await click('Show 3 more');
    expect(rowNames(group('From this chat'))).toHaveLength(11);
  });

  it('keeps the last five files opened from the panel, newest first, across a reload', async () => {
    await renderScreen();
    await act(async () => fireEvent.click(screen.getByTitle('Show files in project')));
    await ipcCalls.settle();
    await preview('plan.md');
    await click("‹ Who's here");
    await click('Add notes.md to chat');

    await act(async () => fireEvent.click(view('Recent')));
    expect(rowNames(group('You opened'))).toEqual(['notes.md', 'plan.md']);

    // Kept in this Mac's storage: a new screen reads it back and opens on Recent.
    cleanup();
    resetOpenedFilesForTests();
    await renderScreen();
    expect(view('Recent').getAttribute('aria-checked')).toBe('true');
    expect(rowNames(group('You opened'))).toEqual(['notes.md', 'plan.md']);

    // A preview from Recent counts as opening it again; the list keeps five.
    await preview('plan.md');
    await click("‹ Who's here");
    expect(rowNames(group('You opened'))).toEqual(['plan.md', 'notes.md']);
    const stored = JSON.parse(window.localStorage.getItem(OPENED_FILES_STORAGE_KEY) ?? '{}');
    expect(stored.p1.map((row: { relPath: string }) => row.relPath)).toEqual(['plan.md', 'notes.md']);
  });

  it("drops one chat's files when another chat opens", async () => {
    setMockChatFiles(['plan.md'], 't-hermes');
    setMockChatFiles(['notes.md'], 't-webui');
    await act(async () => requestChatOpen('t-hermes'));
    await renderScreen();
    expect(rowNames(group('From this chat'))).toEqual(['plan.md']);
    await act(async () => requestChatOpen('t-webui'));
    await ipcCalls.settle();
    expect(rowNames(group('From this chat'))).toEqual(['notes.md']);
  });

  it('keeps the picked view for the project after the panel closes', async () => {
    setMockChatFiles(['plan.md']);
    await renderScreen();
    await act(async () => fireEvent.click(view('All files')));
    await click('Hide sidebar');
    expect(panel()).toBeNull();
    await click('Show sidebar');
    expect(peek()).toBeTruthy();
    expect(view('All files').getAttribute('aria-checked')).toBe('true');
  });

  it('counts a file opened in its app, and not one that was refused', async () => {
    await renderScreen();
    await act(async () => fireEvent.click(screen.getByTitle('Show files in project')));
    await ipcCalls.settle();
    openFile.mockResolvedValueOnce({ success: false, error: 'notes.md could run a program.' });
    await click('Open notes.md');
    await click('Open plan.md');
    await act(async () => fireEvent.click(view('Recent')));
    expect(rowNames(group('You opened'))).toEqual(['plan.md']);
  });

  it("marks a browsed file this chat changed, and not one it didn't", async () => {
    setMockChatFiles(['plan.md']);
    await renderScreen();
    await act(async () => fireEvent.click(view('All files')));
    await act(async () => fireEvent.click(screen.getByTitle('Show files in project')));
    await ipcCalls.settle();
    await preview('plan.md');
    expect(within(screen.getByRole('region', { name: 'Preview plan.md' })).getByText('Changed in this chat')).toBeTruthy();
    await click("‹ Who's here");
    await preview('notes.md');
    expect(within(screen.getByRole('region', { name: 'Preview notes.md' })).queryByText('Changed in this chat')).toBeNull();
  });
});

describe('Name search (ADR 0078 §5)', () => {
  const search = () => screen.getByRole('searchbox', { name: 'Find a file in Job Search' }) as HTMLInputElement;

  async function type(text: string) {
    await act(async () => fireEvent.change(search(), { target: { value: text } }));
    await act(async () => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    await ipcCalls.settle();
  }

  it('searches every folder after a pause and lists matches with their folder', async () => {
    inspectSources.mockResolvedValue({
      success: true,
      inspect: {
        projectId: 'p1',
        stale: false,
        sources: [
          { id: 'project', path: '.', hostPath: '/Users/ada/Documents/Job Search', retrieval: 'files', visibility: 'hub', isHub: true },
          { id: 'reading', path: '/Users/ada/Reading', hostPath: '/Users/ada/Reading', retrieval: 'files', visibility: 'readonly', isHub: false },
        ],
      },
    });
    searchFiles.mockResolvedValue({
      success: true,
      matches: [
        { sourceId: 'project', relPath: 'notes/themes.md', modifiedMs: null },
        { sourceId: 'reading', relPath: 'themes-2025.md', modifiedMs: null },
      ],
      total: 20,
      truncated: false,
    });
    await renderScreen();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    await act(async () => fireEvent.change(search(), { target: { value: 'the' } }));
    await act(async () => fireEvent.change(search(), { target: { value: 'them' } }));
    expect(searchFiles).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    await ipcCalls.settle();
    expect(searchFiles).toHaveBeenCalledTimes(1);
    expect(searchFiles).toHaveBeenCalledWith({ projectId: 'p1', query: 'them' });

    const results = screen.getByRole('list', { name: 'Matching files' });
    expect(rowNames(results)).toEqual(['themes.mdnotes', 'themes-2025.mdreading']);
    expect(screen.getByText('20 matches')).toBeTruthy();
    expect(screen.getByText('Top 2')).toBeTruthy();
    // The views are hidden while searching.
    expect(screen.queryByRole('radio', { name: 'Recent' })).toBeNull();
    // Only main-folder files can go into a message.
    expect(within(results).queryByRole('button', { name: 'Add themes-2025.md to chat' })).toBeNull();
    expect(within(results).getByRole('button', { name: 'Add themes.md to chat' })).toBeTruthy();

    await preview('themes-2025.md');
    const shown = screen.getByRole('region', { name: 'Preview themes-2025.md' });
    expect(within(shown).getByText('reading/themes-2025.md')).toBeTruthy();
    await click("‹ Who's here");
    expect(search().value).toBe('them');

    // Escape clears the search and leaves the panel as it was.
    await act(async () => fireEvent.keyDown(search(), { key: 'Escape' }));
    expect(search().value).toBe('');
    expect(panel()).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Recent' })).toBeTruthy();
  });

  it('clears on Escape in a peeking panel without hiding it, then hides it', async () => {
    await renderScreen();
    await click('Hide sidebar');
    await act(async () => dispatchAppCommand('find-file'));
    await ipcCalls.settle();
    expect(peek()).toBeTruthy();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await type('plan');
    await act(async () => fireEvent.keyDown(search(), { key: 'Escape' }));
    expect(search().value).toBe('');
    expect(peek()).toBeTruthy();
    // With the search empty, Escape hides the panel again.
    await act(async () => fireEvent.keyDown(search(), { key: 'Escape' }));
    expect(peek()).toBeNull();
  });

  it('keeps the last results on screen while the next search runs', async () => {
    searchFiles.mockResolvedValue({
      success: true,
      matches: [{ sourceId: 'project', relPath: 'plan.md', modifiedMs: null }],
      total: 1,
      truncated: false,
    });
    await renderScreen();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await type('pla');
    await act(async () => fireEvent.change(search(), { target: { value: 'plan' } }));
    expect(rowNames(screen.getByRole('list', { name: 'Matching files' }))).toEqual(['plan.md']);
    expect(screen.queryByText('Searching…')).toBeNull();
  });

  it('ignores an answer to an older query that arrives late', async () => {
    let answerFirst: (value: unknown) => void = () => {};
    searchFiles
      .mockImplementationOnce(() => ipcCalls.hold(new Promise((resolve) => (answerFirst = resolve))))
      .mockResolvedValueOnce({
        success: true,
        matches: [{ sourceId: 'project', relPath: 'notes.md', modifiedMs: null }],
        total: 1,
        truncated: false,
      });
    await renderScreen();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await type('pla');
    await type('notes');
    await act(async () =>
      answerFirst({ success: true, matches: [{ sourceId: 'project', relPath: 'plan.md', modifiedMs: null }], total: 1, truncated: false })
    );
    expect(rowNames(screen.getByRole('list', { name: 'Matching files' }))).toEqual(['notes.md']);
  });

  it('says when no name matches', async () => {
    await renderScreen();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await type('zzz');
    expect(screen.getByText(/No file name contains “zzz”/)).toBeTruthy();
  });

  it('⌘P shows a hidden left panel and focuses its search, leaving a preview open', async () => {
    startInspectorClosed();
    setMockChatFiles(['plan.md']);
    await renderScreen();
    await click('Hide sidebar');
    expect(panel()).toBeNull();

    await act(async () => dispatchAppCommand('find-file'));
    await ipcCalls.settle();
    expect(peek()).toBeTruthy();
    expect(document.activeElement).toBe(search());
    // The right panel stays closed: Files is on the left now (ADR 0084 §8).
    expect(screen.queryByRole('complementary', { name: 'Details' })).toBeNull();

    await preview('plan.md');
    expect(screen.getByRole('region', { name: 'Preview plan.md' })).toBeTruthy();
    // The panel kept its place while the preview opened on the right.
    expect(peek()).toBeTruthy();
    await act(async () => dispatchAppCommand('find-file'));
    await ipcCalls.settle();
    expect(screen.getByRole('region', { name: 'Preview plan.md' })).toBeTruthy();
    expect(document.activeElement).toBe(search());
  });

  it('⌘P does nothing at Home, which has no Files', async () => {
    await renderScreen();
    await click('Home');
    await ipcCalls.settle();
    expect(screen.queryByRole('searchbox')).toBeNull();
    await act(async () => dispatchAppCommand('find-file'));
    expect(screen.queryByRole('searchbox')).toBeNull();
  });
});
