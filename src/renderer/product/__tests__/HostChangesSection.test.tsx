import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import type {
  HostAccessView,
  HostChangeEntry,
  HostChangesListing,
  UndoResult,
} from '../../../shared/types/hostBridge';
import { HostChangesSection } from '../HostChangesSection';
import { requestChatOpen } from '../chat/chatOpenRequests';

vi.mock('../chat/chatOpenRequests', () => ({ requestChatOpen: vi.fn() }));
// jsdom isn't a Mac; pin the wording these tests check.
vi.mock('../thisHost', () => ({ THIS_HOST: 'this Mac', THIS_HOST_TITLE: 'This Mac' }));

function entry(overrides: Partial<HostChangeEntry> = {}): HostChangeEntry {
  return {
    id: 'e1',
    at: '2026-12-07T10:15:00.000Z',
    command: 'rm ~/Downloads/a.txt ~/Downloads/b.txt',
    cwd: '/Users/me',
    tool: 'host_run',
    sessionId: 'chat-1',
    turnKey: 't1',
    files: [
      { path: '/Users/me/Downloads/a.txt', op: 'delete', afterKind: 'absent', afterHash: null, afterSize: null, afterMtimeMs: null },
      { path: '/Users/me/Downloads/b.txt', op: 'delete', afterKind: 'absent', afterHash: null, afterSize: null, afterMtimeMs: null },
    ] as HostChangeEntry['files'],
    undoneAt: null,
    ...overrides,
  };
}

function view(overrides: Partial<HostAccessView> = {}): HostAccessView {
  const level = overrides.level ?? 'standard';
  return { available: true, level, effective: level, fullDiskAccess: null, unavailableReason: null, hidden: [], ...overrides };
}

let hostBridge: Record<string, ReturnType<typeof vi.fn>>;
let listing: HostChangesListing;
let pushChanged: (() => void) | null;
let pushAccess: ((next: HostAccessView) => void) | null;

beforeEach(() => {
  pushChanged = null;
  pushAccess = null;
  listing = { entries: [entry()], turns: [], copiedBytes: 240 * 1024 * 1024, capBytes: 10 * 1024 ** 3 };
  hostBridge = {
    getHostAccess: vi.fn(async () => view()),
    onHostAccess: vi.fn((cb: (next: HostAccessView) => void): (() => void) => {
      pushAccess = cb;
      return () => undefined;
    }),
    listChanges: vi.fn(async () => listing),
    undoEntry: vi.fn(async (): Promise<UndoResult> => ({ restored: ['/Users/me/Downloads/a.txt'], conflicts: [] })),
    onChanges: vi.fn((cb: () => void): (() => void) => {
      pushChanged = cb;
      return () => undefined;
    }),
  };
  stubElectronAPI({ hostBridge });
  vi.mocked(requestChatOpen).mockClear();
});

afterEach(() => vi.useRealTimers());

describe('HostChangesSection', () => {
  it('shows nothing while the level is Off or the flag is off', async () => {
    hostBridge.getHostAccess.mockImplementation(async () => view({ level: 'off' }));
    const { container, unmount } = render(<HostChangesSection />);
    await act(async () => undefined);
    expect(container.innerHTML).toBe('');
    unmount();
    hostBridge.getHostAccess.mockImplementation(async () => view({ available: false }));
    const second = render(<HostChangesSection />);
    await act(async () => undefined);
    expect(second.container.innerHTML).toBe('');
  });

  it('shows the copied size against the cap in the header', async () => {
    render(<HostChangesSection />);
    expect(await screen.findByText('Originals kept: 240 MB of 10 GB copied')).toBeTruthy();
  });

  it('lists newest first with Boundary’s label, file count and a link to the chat', async () => {
    listing = {
      ...listing,
      entries: [
        entry({ id: 'new', command: 'rm ~/x.txt', files: entry().files.slice(0, 1) }),
        entry({ id: 'old', command: 'touch ~/y.txt' }),
      ],
    };
    render(<HostChangesSection />);
    const rows = await screen.findAllByTestId('host-change-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText(/Removed/)).toBeTruthy();
    expect(within(rows[0]).getByText(/1 file\b/)).toBeTruthy();
    expect(within(rows[1]).getByText(/Created/)).toBeTruthy();
    expect(within(rows[1]).getByText(/2 files/)).toBeTruthy();
    fireEvent.click(within(rows[0]).getByRole('button', { name: /^Open chat/ }));
    expect(requestChatOpen).toHaveBeenCalledWith('chat-1');
  });

  it('opens the chat by the entry’s stored session id, as the chat list rows do', async () => {
    listing = { ...listing, entries: [entry({ sessionId: '20261207_101500_ab12cd' })] };
    render(<HostChangesSection />);
    fireEvent.click(await screen.findByRole('button', { name: /^Open chat/ }));
    expect(requestChatOpen).toHaveBeenCalledWith('20261207_101500_ab12cd');
  });

  it('labels a saved file by its path and says when the chat is not known', async () => {
    listing = {
      ...listing,
      entries: [entry({ tool: 'write_file', command: '~/notes/todo.md', sessionId: null })],
    };
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    expect(within(row).getByText('Saved ~/notes/todo.md')).toBeTruthy();
    expect(within(row).getByText(/Chat not known/)).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /^Open chat/ })).toBeNull();
  });

  it('shows Undone and no button for an undone row', async () => {
    listing = { ...listing, entries: [entry({ undoneAt: '2026-12-07T11:00:00.000Z' })] };
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    expect(within(row).getByText('Undone')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /^Undo/ })).toBeNull();
  });

  it('undoes an entry and reloads the list', async () => {
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
    });
    expect(hostBridge.undoEntry).toHaveBeenCalledWith('e1', undefined);
    expect(hostBridge.listChanges.mock.calls.length).toBeGreaterThan(1);
  });

  it('asks before restoring over a file that changed, then forces just that path', async () => {
    hostBridge.undoEntry
      .mockResolvedValueOnce({ restored: [], conflicts: [{ path: '/Users/me/Downloads/a.txt', why: 'changed-since', op: 'modify', canForce: true }] })
      .mockResolvedValueOnce({ restored: ['/Users/me/Downloads/a.txt'], conflicts: [] });
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
    });
    expect(screen.getByText(/changed after this turn/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore anyway' }));
    });
    expect(hostBridge.undoEntry).toHaveBeenLastCalledWith('e1', ['/Users/me/Downloads/a.txt']);
    expect(screen.queryByRole('button', { name: 'Restore anyway' })).toBeNull();
  });

  it('keeps the file when the person picks Keep it', async () => {
    hostBridge.undoEntry.mockResolvedValueOnce({
      restored: [],
      conflicts: [{ path: '/Users/me/Downloads/a.txt', why: 'missing', op: 'modify', canForce: true }],
    });
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
    });
    expect(screen.getByText(/is gone/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('button', { name: 'Restore anyway' })).toBeNull();
    expect(hostBridge.undoEntry).toHaveBeenCalledTimes(1);
  });

  it('offers only Keep it when the folder moved after the call', async () => {
    hostBridge.undoEntry.mockResolvedValueOnce({
      restored: [],
      conflicts: [{ path: '/Users/me/Downloads/a.txt', why: 'moved', op: 'modify', canForce: false }],
    });
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
    });
    expect(screen.getByText(/in a folder that moved or changed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restore anyway' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('says a call is still running when Undo is pending', async () => {
    hostBridge.undoEntry.mockResolvedValueOnce({ restored: [], conflicts: [], pending: true });
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
    });
    expect(within(row).getByText(/Still running/)).toBeTruthy();
  });

  it('names what will appear when there are no changes', async () => {
    listing = { entries: [], turns: [], copiedBytes: 0, capBytes: 10 * 1024 ** 3 };
    render(<HostChangesSection />);
    expect(await screen.findByText(/Files .+ changes on this Mac will be listed here/)).toBeTruthy();
    expect(screen.queryByTestId('host-change-row')).toBeNull();
  });

  it('refreshes when the ledger changes and when the level drops to Off', async () => {
    render(<HostChangesSection />);
    await screen.findByTestId('host-change-row');
    listing = { ...listing, entries: [entry({ id: 'e2', command: 'touch ~/z' }), entry()] };
    await act(async () => pushChanged?.());
    expect(await screen.findAllByTestId('host-change-row')).toHaveLength(2);
    await act(async () => pushAccess?.(view({ level: 'off' })));
    expect(screen.queryByTestId('host-change-row')).toBeNull();
  });

  it('shows the newest 50 rows and counts the older ones', async () => {
    listing = {
      ...listing,
      entries: Array.from({ length: 53 }, (_, i) => entry({ id: `e${i}` })),
    };
    render(<HostChangesSection />);
    expect(await screen.findAllByTestId('host-change-row')).toHaveLength(50);
    expect(screen.getByText('3 older changes')).toBeTruthy();
  });

  it('shows why an undo failed, inside the conflict confirm too', async () => {
    hostBridge.undoEntry
      .mockResolvedValueOnce({ restored: [], conflicts: [{ path: '/Users/me/Downloads/a.txt', why: 'changed-since', op: 'modify', canForce: true }] })
      .mockRejectedValueOnce(new Error('Disk is read-only'));
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore anyway' }));
    });
    expect(within(screen.getByRole('alertdialog')).getByText(/Disk is read-only/)).toBeTruthy();
  });

  it('clears Still running when the ledger changes', async () => {
    hostBridge.undoEntry.mockResolvedValueOnce({ restored: [], conflicts: [], pending: true });
    render(<HostChangesSection />);
    const row = await screen.findByTestId('host-change-row');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
    });
    expect(within(row).getByText(/Still running/)).toBeTruthy();
    await act(async () => pushChanged?.());
    expect(screen.queryByText(/Still running/)).toBeNull();
  });

  it('hides the copied size when there is nothing to show', async () => {
    listing = { entries: [], turns: [], copiedBytes: 0, capBytes: 10 * 1024 ** 3 };
    render(<HostChangesSection />);
    await screen.findByText(/will be listed here/);
    expect(screen.queryByText(/Originals kept/)).toBeNull();
  });

  it('drops a listing that arrives after a newer one was asked for', async () => {
    let first: (value: HostChangesListing) => void = () => undefined;
    hostBridge.listChanges
      .mockImplementationOnce(() => new Promise<HostChangesListing>((resolve) => (first = resolve)))
      .mockImplementation(async () => ({ ...listing, entries: [entry({ id: 'fresh', command: 'touch ~/f' })] }));
    render(<HostChangesSection />);
    await act(async () => undefined);
    await act(async () => pushChanged?.());
    expect(await screen.findByText(/Created/)).toBeTruthy();
    await act(async () => first({ ...listing, entries: [entry({ id: 'stale', command: 'rm ~/s' })] }));
    expect(screen.queryByText(/Removed/)).toBeNull();
  });

  it('forgets the list once the level drops to Off', async () => {
    render(<HostChangesSection />);
    await screen.findByTestId('host-change-row');
    await act(async () => pushAccess?.(view({ level: 'off' })));
    await act(async () => pushAccess?.(view({ level: 'standard' })));
    // Back on: the list is fetched again, not shown from before.
    expect(hostBridge.listChanges.mock.calls.length).toBeGreaterThan(1);
  });
});
