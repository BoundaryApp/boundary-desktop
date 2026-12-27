import '../../__tests__/asMac';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOn } from '../../__tests__/loadOn';
import type { ChatHistoryState, ChatHistoryStatus } from '../../../shared/types/chatHistory';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { ChatHistorySection, importLine } from '../ChatHistorySection';
import { FILE_MANAGER } from '../thisHost';

const status = vi.fn<() => Promise<ChatHistoryStatus>>();
const exportHistory = vi.fn();
const importHistory = vi.fn();
const importAgain = vi.fn();
const importStart = vi.fn();
const closeReview = vi.fn();
const cancel = vi.fn();
const reveal = vi.fn();
let send: (state: ChatHistoryState) => void = () => undefined;

stubElectronAPI({
  chatHistory: {
    status: () => status(),
    export: () => exportHistory(),
    import: () => importHistory(),
    importAgain: () => importAgain(),
    importStart: (choices: unknown) => importStart(choices),
    closeReview: () => closeReview(),
    cancel: () => cancel(),
    reveal: (folder: string) => reveal(folder),
    onChanged: (listener: (state: ChatHistoryState) => void) => {
      send = listener;
      return (): void => undefined;
    },
  },
});

beforeEach(() => {
  status.mockReset().mockResolvedValue({ state: { phase: 'idle' }, unavailable: null });
  exportHistory.mockReset().mockResolvedValue({ success: true, started: true });
  importHistory.mockReset().mockResolvedValue({ success: true, started: true });
  importAgain.mockReset().mockResolvedValue({ success: true, started: true });
  importStart.mockReset().mockResolvedValue({ success: true, started: true });
  closeReview.mockReset().mockResolvedValue(undefined);
  cancel.mockReset().mockResolvedValue(true);
  reveal.mockReset().mockResolvedValue({ success: true });
});

describe('ChatHistorySection (ADR 0070)', () => {
  it('offers Export and Import', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Export history…' }));
    expect(exportHistory).toHaveBeenCalledOnce();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Import history…' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Import history…' }));
    expect(importHistory).toHaveBeenCalledOnce();
  });

  it('shows each profile as it imports, with Cancel, then the counts and Import again after a failure', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    const zero = { imported: 0, skipped: 0, renamed: 0, refused: 0, tooLarge: 0, invalid: 0, failed: 0 };
    const hob = { profile: 'default', label: 'Marlow', sessions: 6, missing: false, ...zero, imported: 3, renamed: 1, skipped: 1, tooLarge: 1, failed: 1 };
    const writer = { profile: 'writer', label: null as string | null, sessions: 2, missing: true, ...zero };
    act(() => send({ phase: 'importing', folder: '/x/h', profiles: [hob], cancelling: false }));
    expect(screen.getByText('Marlow: 3 imported (1 renamed), 1 already here, 1 too large to import, 1 failed')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Export history…' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalledOnce();

    act(() =>
      send({
        phase: 'imported',
        folder: '/x/h',
        profiles: [hob, writer],
        olderStack: false,
        agentsCreated: ['Coder'],
        agentsNotCreated: [{ name: 'Writer', error: 'gateway down' }],
        reapplied: { sessions: 4, rooms: 1, writingVoices: 0, projectsNotFound: ['Site', 'Notes'] },
      })
    );
    expect(screen.getByText('Created Coder from the export.')).toBeTruthy();
    expect(screen.getByText(/Writer couldn’t be created, so its chats didn’t move: gateway down/)).toBeTruthy();
    expect(screen.getByText('Also brought across projects, rooms and other details for 4 chats and 1 room.')).toBeTruthy();
    expect(screen.getByText(/Site and Notes aren’t projects on this Mac, so their chats are at Home/)).toBeTruthy();
    expect(screen.queryByText(/aren’t applied yet/)).toBeNull();
    expect(screen.getByText(/Imported 3 chats; 1 chat was already here\. Some chats didn’t move/)).toBeTruthy();
    expect(screen.getByText(/writer: 2 chats not moved, because this install has no such agent/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Import again' }));
    expect(importAgain).toHaveBeenCalledOnce();
  });

  it('offers no Import again when everything moved, and warns about an older stack', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    const zero = { imported: 0, skipped: 0, renamed: 0, refused: 0, tooLarge: 0, invalid: 0, failed: 0 };
    act(() =>
      send({
        phase: 'imported',
        folder: '/x/h',
        profiles: [{ profile: 'default', label: 'Marlow', sessions: 2, missing: false, ...zero, imported: 2 }],
        olderStack: true,
        agentsCreated: [],
        agentsNotCreated: [],
        reapplied: null,
      })
    );
    expect(screen.getByText(/no Boundary records, so imported chats show under their agent/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Import again' })).toBeNull();
    expect(screen.getByText(/older than the one Boundary expects/)).toBeTruthy();
  });

  it('reviews the export, offers to create missing agents and imports with the choices', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    act(() =>
      send({
        phase: 'review',
        folder: '/x/h',
        boundaryFile: 'ok',
        profiles: [
          { profile: 'default', label: 'Marlow', sessions: 4, here: true, create: null },
          { profile: 'writer', label: 'Writer', sessions: 2, here: false, create: { displayName: 'Writer', role: 'Drafts posts.' } },
          { profile: 'editor', label: 'Editor', sessions: 1, here: false, create: { displayName: 'Editor', role: 'Edits.' } },
          { profile: 'ghost', label: null, sessions: 3, here: false, create: null },
        ],
      })
    );
    expect(screen.getByText('Marlow: 4 chats')).toBeTruthy();
    expect(screen.getByText('Writer: 2 chats. This install doesn’t have this agent.')).toBeTruthy();
    expect(screen.getByText('ghost: 3 chats, not moved, because this install has no such agent.')).toBeTruthy();
    expect(screen.getByText(/model and tools start at this install’s defaults/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Import history…' }) as HTMLButtonElement).disabled).toBe(true);
    const editor = screen.getByRole('checkbox', { name: /Create Editor first/ }) as HTMLInputElement;
    expect(editor.checked).toBe(true);
    fireEvent.click(editor);
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(importStart).toHaveBeenCalledWith({ createAgents: ['writer'] });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(closeReview).toHaveBeenCalledOnce();
  });

  it('says a folder without boundary.json imports without projects and rooms', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    act(() => send({ phase: 'review', folder: '/x/h', boundaryFile: 'missing', profiles: [{ profile: 'default', label: 'Marlow', sessions: 1, here: true, create: null }] }));
    expect(screen.getByText(/no Boundary records, so chats arrive without their projects and rooms/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('says a cancelled import keeps what it imported', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    act(() => send({ phase: 'cancelled', action: 'import' }));
    expect(screen.getByText(/Import cancelled\. Chats imported before you cancelled stay/)).toBeTruthy();
  });

  it('writes refused, unreadable and missing-profile lines', () => {
    const zero = { imported: 0, skipped: 0, renamed: 0, refused: 0, tooLarge: 0, invalid: 0, failed: 0 };
    expect(importLine({ profile: 'p', label: null, sessions: 3, missing: false, ...zero, refused: 2, invalid: 1 })).toBe(
      'p: 0 imported, 2 deleted on this install, 1 unreadable'
    );
    expect(importLine({ profile: 'p', label: 'Pat', sessions: 1, missing: true, ...zero })).toMatch(/^Pat: 1 chat not moved/);
  });

  it('shows each profile as it exports, with Cancel, then the result and the backup note', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    const profiles = [{ profile: 'coder', label: 'Coder', sessions: 2, messages: 7 }];
    act(() => send({ phase: 'exporting', folder: '/x/Boundary history 2026-11-20', profiles, cancelling: false }));
    expect(screen.getByText('Coder: 2 chats, 7 messages')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalledOnce();

    act(() => send({ phase: 'exported', folder: '/x/Boundary history 2026-11-20', profiles, sessions: 2, messages: 7 }));
    expect(screen.getByText('/x/Boundary history 2026-11-20')).toBeTruthy();
    expect(screen.getByText(/holds your whole chats, unencrypted/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Show in ${FILE_MANAGER}` }));
    expect(reveal).toHaveBeenCalledWith('/x/Boundary history 2026-11-20');
  });

  it('disables both actions on a remote stack host, with the reason', async () => {
    status.mockResolvedValue({ state: { phase: 'idle' }, unavailable: 'Your agent runs on another computer.' });
    render(<ChatHistorySection />);
    expect(await screen.findByText('Your agent runs on another computer.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Export history…' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Import history…' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a failed export’s error', async () => {
    render(<ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    act(() => send({ phase: 'failed', error: 'The agent isn’t running.' }));
    expect(screen.getByText('The agent isn’t running.')).toBeTruthy();
  });

  it('names a computer in the import result off macOS', async () => {
    const other = await loadOn('windows', () => import('../ChatHistorySection'));
    render(<other.ChatHistorySection />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    act(() =>
      send({
        phase: 'imported',
        folder: '/x/h',
        profiles: [],
        olderStack: false,
        agentsCreated: [],
        agentsNotCreated: [],
        reapplied: { sessions: 0, rooms: 0, writingVoices: 0, projectsNotFound: ['Site'] },
      })
    );
    expect(screen.getByText('Site isn’t a project on this computer, so its chats are at Home.')).toBeTruthy();
  });
});
