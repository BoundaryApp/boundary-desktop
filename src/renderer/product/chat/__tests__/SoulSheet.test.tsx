import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import { SoulSheet } from '../SoulSheet';

const readSoul = vi.fn();
const saveSoul = vi.fn();

const scout: AgentProfile = {
  slug: 'scout',
  displayName: 'Scout',
  handle: 'scout',
  role: 'Finds things.',
  builtIn: false,
  createdAt: '2026-12-04T00:00:00.000Z',
};

beforeEach(() => {
  readSoul.mockReset();
  saveSoul.mockReset();
  stubElectronAPI({
    agents: {
      readSoul: (...a: unknown[]) => readSoul(...a),
      saveSoul: (...a: unknown[]) => saveSoul(...a),
    },
  });
});

const file = (text: string, extra: Record<string, unknown> = {}) => ({
  success: true,
  text,
  hash: `h:${text}`,
  missing: false,
  legacyRules: false,
  ...extra,
});

const editor = () => screen.getByLabelText('SOUL.md') as HTMLTextAreaElement;

describe('SoulSheet (ADR 0075 §4)', () => {
  it('loads the soul and saves edits', async () => {
    readSoul.mockResolvedValue(file('# Scout\n\nFinds things.\n'));
    saveSoul.mockResolvedValue({ success: true, hash: 'new' });
    const onSaved = vi.fn();
    render(<SoulSheet agent={scout} onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByText('Scout’s soul')).toBeTruthy();
    expect(screen.getByText('Changes apply to new chats.')).toBeTruthy();
    await waitFor(() => expect(editor().value).toBe('# Scout\n\nFinds things.\n'));
    expect(readSoul).toHaveBeenCalledWith({ slug: 'scout' });
    fireEvent.change(editor(), { target: { value: '# Scout\n\nNew.\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(saveSoul).toHaveBeenCalledWith({ slug: 'scout', text: '# Scout\n\nNew.\n', baseHash: 'h:# Scout\n\nFinds things.\n' });
  });

  it('refuses to save an empty soul', async () => {
    readSoul.mockResolvedValue(file('# Scout\n'));
    render(<SoulSheet agent={scout} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(editor().value).toBe('# Scout\n'));
    fireEvent.change(editor(), { target: { value: '  \n' } });
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(saveSoul).not.toHaveBeenCalled();
  });

  it('shows Overwrite and Reload on conflict', async () => {
    readSoul.mockResolvedValueOnce(file('# Scout\n\nOld.\n')).mockResolvedValueOnce(file('# Scout\n\nTheirs.\n'));
    saveSoul.mockResolvedValueOnce({ success: true, conflict: true }).mockResolvedValueOnce({ success: true, hash: 'n' });
    const onSaved = vi.fn();
    render(<SoulSheet agent={scout} onClose={vi.fn()} onSaved={onSaved} />);
    await waitFor(() => expect(editor().value).toBe('# Scout\n\nOld.\n'));
    fireEvent.change(editor(), { target: { value: '# Scout\n\nMine.\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('SOUL.md changed since you opened it.')).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(editor().value).toBe('# Scout\n\nTheirs.\n'));
    expect(screen.queryByText('SOUL.md changed since you opened it.')).toBeNull();
    expect(readSoul).toHaveBeenCalledTimes(2);
  });

  it('Overwrite resends with force', async () => {
    readSoul.mockResolvedValue(file('# Scout\n\nOld.\n'));
    saveSoul.mockResolvedValueOnce({ success: true, conflict: true }).mockResolvedValueOnce({ success: true, hash: 'n' });
    const onSaved = vi.fn();
    render(<SoulSheet agent={scout} onClose={vi.fn()} onSaved={onSaved} />);
    await waitFor(() => expect(editor().value).toBe('# Scout\n\nOld.\n'));
    fireEvent.change(editor(), { target: { value: '# Scout\n\nMine.\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Overwrite' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(saveSoul).toHaveBeenLastCalledWith({
      slug: 'scout',
      text: '# Scout\n\nMine.\n',
      baseHash: 'h:# Scout\n\nOld.\n',
      force: true,
    });
  });

  it('shows the stock-identity note when missing', async () => {
    readSoul.mockResolvedValue({ success: true, text: '', hash: '', missing: true, legacyRules: false });
    render(<SoulSheet agent={{ ...scout, slug: 'assistant', builtIn: true }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('There’s no SOUL.md yet, so Hermes uses its stock identity.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the old-rules note when legacyRules', async () => {
    readSoul.mockResolvedValue(file('# Scout\n\n## Memory\n', { legacyRules: true }));
    render(<SoulSheet agent={scout} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(
      await screen.findByText('This soul may still hold rules that now come from the app. You can delete them here.')
    ).toBeTruthy();
  });

  it('initialText fills the editor but keeps the file’s hash', async () => {
    readSoul.mockResolvedValue(file('# Scout\n\nOld.\n'));
    saveSoul.mockResolvedValue({ success: true, hash: 'n' });
    render(<SoulSheet agent={scout} initialText={'# Scout\n\nProposed.'} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(readSoul).toHaveBeenCalled());
    await waitFor(() => expect(editor().value).toBe('# Scout\n\nProposed.'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(saveSoul).toHaveBeenCalledWith({ slug: 'scout', text: '# Scout\n\nProposed.', baseHash: 'h:# Scout\n\nOld.\n' })
    );
  });

  it('shows a failed read and saves nothing', async () => {
    readSoul.mockResolvedValue({ success: false, error: 'Stack is not running.' });
    render(<SoulSheet agent={scout} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('Stack is not running.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
