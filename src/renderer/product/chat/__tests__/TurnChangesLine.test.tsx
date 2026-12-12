import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TurnChangesLine } from '../TurnChangesLine';
import { turnLineTime } from '../useHostChanges';
import type { HostTurnChanges, UndoResult } from '../../../../shared/types/hostBridge';

afterEach(cleanup);

function turn(over: Partial<HostTurnChanges> = {}): HostTurnChanges {
  return {
    sessionId: 's1',
    turnKey: 'r1',
    endedAt: '2026-12-07T10:00:00.000Z',
    fileCount: 3,
    undoneAt: null,
    undoneCount: null,
    running: false,
    ...over,
  };
}

const done = (restored: string[], conflicts: UndoResult['conflicts'] = []): UndoResult => ({ restored, conflicts });

describe('TurnChangesLine', () => {
  it('counts files with the right noun', () => {
    const { rerender } = render(<TurnChangesLine turn={turn()} onUndo={vi.fn()} />);
    expect(screen.getByText('Changed 3 files')).toBeTruthy();
    rerender(<TurnChangesLine turn={turn({ fileCount: 1 })} onUndo={vi.fn()} />);
    expect(screen.getByText('Changed 1 file')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  it('becomes the marker after Undo', async () => {
    const onUndo = vi.fn(async () => done(['/a', '/b', '/c']));
    render(<TurnChangesLine turn={turn()} onUndo={onUndo} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Undid 3 changes')).toBeTruthy();
    expect(onUndo).toHaveBeenCalledWith(undefined);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('says change for one', async () => {
    render(<TurnChangesLine turn={turn({ fileCount: 1 })} onUndo={async () => done(['/a'])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Undid 1 change')).toBeTruthy();
  });

  it('renders the marker from the ledger after a reload', () => {
    render(<TurnChangesLine turn={turn({ undoneAt: '2026-12-07T10:05:00.000Z', undoneCount: 3 })} onUndo={vi.fn()} />);
    expect(screen.getByText('Undid 3 changes')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('asks per conflict and forces the path on Restore anyway', async () => {
    const onUndo = vi
      .fn<(force?: string[]) => Promise<UndoResult>>()
      .mockResolvedValueOnce(done(['/a'], [{ path: '/b', why: 'changed-since', op: 'modify', canForce: true }]))
      .mockResolvedValueOnce(done(['/b']));
    render(<TurnChangesLine turn={turn({ fileCount: 2 })} onUndo={onUndo} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('/b');
    fireEvent.click(screen.getByRole('button', { name: 'Restore anyway' }));
    expect(await screen.findByText('Undid 2 changes')).toBeTruthy();
    expect(onUndo).toHaveBeenLastCalledWith(['/b']);
  });

  it('Keep it closes the confirm and leaves Undo available', async () => {
    const onUndo = vi.fn(async () => done([], [{ path: '/b', why: 'missing', op: 'modify', canForce: true }]));
    render(<TurnChangesLine turn={turn()} onUndo={onUndo} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  it('offers only Keep it for a path whose folder moved', async () => {
    const onUndo = vi.fn(async () => done([], [{ path: '/b/x', why: 'moved', op: 'modify', canForce: false }]));
    render(<TurnChangesLine turn={turn()} onUndo={onUndo} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('is in a folder that moved or changed after this turn');
    expect(screen.queryByRole('button', { name: 'Restore anyway' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('asks to delete something the turn created, and offers only Keep it for a folder that gained files', async () => {
    const onUndo = vi
      .fn<(force?: string[]) => Promise<UndoResult>>()
      .mockResolvedValueOnce(
        done([], [
          { path: '/new.txt', op: 'create', why: 'changed-since', canForce: true },
          { path: '/out', op: 'create-dir', why: 'changed-since', canForce: false },
        ])
      )
      .mockResolvedValueOnce(done(['/new.txt']));
    render(<TurnChangesLine turn={turn({ fileCount: 1 })} onUndo={onUndo} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toBe('/new.txt changed after this turn. Delete it anyway?Keep itDelete anyway');
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    const second = await screen.findByRole('alertdialog');
    expect(second.textContent).toContain('/out holds files added after this turn, so it can’t be deleted.');
    expect(screen.queryByRole('button', { name: 'Delete anyway' })).toBeNull();
  });

  it('says nothing changed when Undo had nothing to put back', async () => {
    const { unmount } = render(<TurnChangesLine turn={turn()} onUndo={async () => done([])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Undo changed nothing: the files were already as before')).toBeTruthy();
    unmount();
    render(<TurnChangesLine turn={turn({ undoneAt: '2026-12-07T10:05:00.000Z', undoneCount: null })} onUndo={vi.fn()} />);
    expect(screen.getByText('Undo changed nothing: the files were already as before')).toBeTruthy();
    expect(screen.queryByText(/Undid/)).toBeNull();
  });

  it('says Still running when a call is not finished', async () => {
    render(<TurnChangesLine turn={turn()} onUndo={async () => ({ restored: [], conflicts: [], pending: true })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Still running')).toBeTruthy();
  });
});

describe('TurnChangesLine, later behaviour', () => {
  it('does not ask again about a path the person kept', async () => {
    const onUndo = vi
      .fn<(force?: string[]) => Promise<UndoResult>>()
      .mockResolvedValueOnce(done(['/a'], [{ path: '/b', why: 'changed-since', op: 'modify', canForce: true }]))
      .mockResolvedValueOnce(done([], [{ path: '/b', why: 'changed-since', op: 'modify', canForce: true }]));
    render(<TurnChangesLine turn={turn({ fileCount: 2 })} onUndo={onUndo} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(await screen.findByText(/Put back 1 file, kept the rest/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(onUndo).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('ignores a second click while an Undo is in flight', async () => {
    let release: (value: UndoResult) => void = () => undefined;
    const onUndo = vi.fn(() => new Promise<UndoResult>((resolve) => (release = resolve)));
    render(<TurnChangesLine turn={turn()} onUndo={onUndo} />);
    const button = screen.getByRole('button', { name: 'Undo' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onUndo).toHaveBeenCalledTimes(1);
    release(done(['/a']));
    await screen.findByText(/Undid/);
  });

  it('clears Still running when the ledger changes', async () => {
    const t = turn();
    const { rerender } = render(
      <TurnChangesLine turn={t} onUndo={async () => ({ restored: [], conflicts: [], pending: true })} />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await screen.findByText('Still running');
    rerender(<TurnChangesLine turn={{ ...t }} onUndo={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText('Still running')).toBeNull());
  });

  it('prefers the ledger count for the marker', async () => {
    const { rerender } = render(<TurnChangesLine turn={turn()} onUndo={async () => done(['/a'])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await screen.findByText('Undid 1 change');
    rerender(<TurnChangesLine turn={turn({ undoneAt: '2026-12-07T10:05:00.000Z', undoneCount: 3 })} onUndo={vi.fn()} />);
    expect(screen.getByText('Undid 3 changes')).toBeTruthy();
  });

  it('announces itself politely', () => {
    const { container } = render(<TurnChangesLine turn={turn()} onUndo={vi.fn()} />);
    expect(container.querySelector('[aria-live="polite"]')).toBeTruthy();
  });
});

describe('turnLineTime', () => {
  const t = (s: string): number => Date.parse(`2026-12-07T${s}.000Z`);
  const msgs = [
    { role: 'user', ms: t('09:00:00') },
    { role: 'assistant', ms: t('09:00:30') },
    { role: 'user', ms: t('10:00:00') },
    { role: 'assistant', ms: t('10:01:00') },
  ];

  it('places the line just before the next user message', () => {
    const at = turnLineTime(turn({ endedAt: '2026-12-07T09:00:20.000Z' }), msgs, false);
    expect(at).toBe(new Date(t('10:00:00') - 1).toISOString());
  });

  it('places the last turn after the last message, and hides it while streaming', () => {
    const last = turn({ endedAt: '2026-12-07T10:00:20.000Z' });
    expect(turnLineTime(last, msgs, false)).toBe(new Date(t('10:01:00')).toISOString());
    expect(turnLineTime(last, msgs, true)).toBeNull();
  });

  it('uses the first user message when the turn’s own row is stamped after its changes', () => {
    const early = turn({ endedAt: '2026-12-07T08:59:59.000Z' });
    expect(turnLineTime(early, msgs, false)).toBe(new Date(t('10:00:00') - 1).toISOString());
  });

  it('hides the last turn while a turn is in flight but keeps earlier turns', () => {
    expect(turnLineTime(turn({ endedAt: '2026-12-07T10:00:20.000Z' }), msgs, true)).toBeNull();
    expect(turnLineTime(turn({ endedAt: '2026-12-07T09:00:20.000Z' }), msgs, true)).not.toBeNull();
  });

  it('skips a turn that is still running', () => {
    expect(turnLineTime(turn({ running: true, endedAt: '2026-12-07T09:00:20.000Z' }), msgs, false)).toBeNull();
  });
});
