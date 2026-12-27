import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type {
  HermesProjectFolderEntry,
  HermesProjectFolderPayload,
} from '../../../../shared/types/hermesProjectTypes';
import { FolderBrowser, FOLDER_ROWS_SHOWN } from '../FolderBrowser';
import { changedLabel } from '../ProjectFileRow';
import { FILE_MANAGER } from '../../thisHost';

const listFolder = vi.fn();
const openFile = vi.fn();

stubElectronAPI({
  projects: {
    listFolder: (...args: unknown[]) => listFolder(...args),
    openFile: (...args: unknown[]) => openFile(...args),
  },
});

const interviews = Array.from({ length: 214 }, (_, i): HermesProjectFolderEntry => ({
  name: `interview-${String(i + 1).padStart(3, '0')}.md`,
  kind: 'file',
  modifiedMs: null,
}));

/** A fake folder: the top level, `interviews`, and hidden entries on request. */
function fakeListing({ relPath, includeHidden }: HermesProjectFolderPayload) {
  if (relPath === 'interviews') {
    return Promise.resolve({ success: true, entries: interviews, hidden: 0, truncated: false });
  }
  if (relPath === '') {
    const entries: HermesProjectFolderEntry[] = [
      { name: 'interviews', kind: 'dir', modifiedMs: null },
      { name: 'plan.md', kind: 'file', modifiedMs: null },
    ];
    return Promise.resolve(
      includeHidden
        ? { success: true, entries: [{ name: '.git', kind: 'dir' as const, modifiedMs: null }, ...entries], hidden: 0 }
        : { success: true, entries, hidden: 3, truncated: false }
    );
  }
  return Promise.resolve({ success: false, error: `Not found: ${relPath}` });
}

const onExit = vi.fn();
const onPreview = vi.fn();
const renderBrowser = (onAddToChat?: (relPath: string) => void) =>
  render(
    <FolderBrowser
      projectId="p1"
      sourceId="project"
      label="Field notes"
      onExit={onExit}
      onPreview={onPreview}
      onAddToChat={onAddToChat}
    />
  );

const rows = () => within(screen.getByRole('list')).getAllByRole('listitem');

describe('FolderBrowser (ADR 0078 §4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listFolder.mockImplementation(fakeListing);
    openFile.mockResolvedValue({ success: true });
  });

  it('lists the top level and counts hidden entries', async () => {
    renderBrowser();
    expect(await screen.findByRole('button', { name: 'interviews' })).toBeTruthy();
    expect(rows()).toHaveLength(2);
    expect(screen.getByText(/3 hidden items/)).toBeTruthy();
  });

  it('shows hidden entries on Show and leaves them out again on Hide', async () => {
    renderBrowser();
    fireEvent.click(await screen.findByRole('button', { name: 'Show' }));
    expect(await screen.findByRole('button', { name: '.git' })).toBeTruthy();
    expect(listFolder).toHaveBeenLastCalledWith(expect.objectContaining({ includeHidden: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '.git' })).toBeNull());
  });

  it('opens a subfolder in place, caps it at 40 rows, and the breadcrumbs go back', async () => {
    renderBrowser();
    fireEvent.click(await screen.findByRole('button', { name: 'interviews' }));
    expect(await screen.findByRole('button', { name: 'Open interview-001.md' })).toBeTruthy();
    expect(rows()).toHaveLength(FOLDER_ROWS_SHOWN);

    fireEvent.click(screen.getByRole('button', { name: 'Show 174 more' }));
    expect(rows()).toHaveLength(214);

    const crumbs = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(crumbs).getByRole('button', { name: 'interviews' }).getAttribute('aria-current')).toBe(
      'location'
    );
    fireEvent.click(within(crumbs).getByRole('button', { name: 'Field notes' }));
    expect(await screen.findByRole('button', { name: 'interviews' })).toBeTruthy();
    fireEvent.click(within(crumbs).getByRole('button', { name: 'Folders' }));
    expect(onExit).toHaveBeenCalled();
  });

  it('opens a file in its default app and shows it in Finder', async () => {
    renderBrowser();
    fireEvent.click(await screen.findByRole('button', { name: 'interviews' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open interview-002.md' }));
    expect(openFile).toHaveBeenCalledWith({
      projectId: 'p1',
      sourceId: 'project',
      relPath: 'interviews/interview-002.md',
      reveal: false,
    });
    fireEvent.click(screen.getByRole('button', { name: `Show interview-002.md in ${FILE_MANAGER}` }));
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ relPath: 'interviews/interview-002.md', reveal: true })
    );
  });

  it("previews a file from its name and adds it to chat from the row (ADR 0078 §6)", async () => {
    const onAddToChat = vi.fn();
    renderBrowser(onAddToChat);
    fireEvent.click(await screen.findByRole('button', { name: 'interviews' }));
    fireEvent.click(await screen.findByRole('button', { name: 'interview-002.md' }));
    expect(onPreview).toHaveBeenCalledWith('interviews/interview-002.md');
    expect(openFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Add interview-002.md to chat' }));
    expect(onAddToChat).toHaveBeenCalledWith('interviews/interview-002.md');
    expect(screen.getByRole('status').textContent).toBe('Added interview-002.md to the message.');
  });

  it('has no Add to chat without a composer to add to', async () => {
    renderBrowser();
    expect(await screen.findByRole('button', { name: 'Open plan.md' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add plan.md to chat' })).toBeNull();
  });

  it("says why a file didn't open", async () => {
    openFile.mockResolvedValue({ success: false, error: 'No app opens .xyz files.' });
    renderBrowser();
    fireEvent.click(await screen.findByRole('button', { name: 'Open plan.md' }));
    expect(await screen.findByText('No app opens .xyz files.')).toBeTruthy();
  });

  it("shows the listing's error", async () => {
    listFolder.mockResolvedValue({ success: false, error: 'This stack has no host folders.' });
    renderBrowser();
    expect(await screen.findByText('This stack has no host folders.')).toBeTruthy();
  });
});

describe('changedLabel', () => {
  const now = new Date(2026, 11, 8, 15, 0);
  it('shows a time today, a day this year and a full date before that', () => {
    expect(changedLabel(null, now)).toBe('');
    expect(changedLabel(new Date(2026, 11, 8, 9, 5).getTime(), now)).toMatch(/9:05/);
    expect(changedLabel(new Date(2026, 10, 3).getTime(), now)).toMatch(/Nov 3/);
    expect(changedLabel(new Date(2025, 10, 3).getTime(), now)).toMatch(/2025/);
  });
});
