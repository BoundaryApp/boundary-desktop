import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  rememberDialogPick: vi.fn(),
}));

vi.mock('electron', () => ({ dialog: { showOpenDialog: h.showOpenDialog } }));
vi.mock('../dialogFolders', () => ({
  dialogStartFolder: () => '/Users/me/Documents',
  rememberDialogPick: h.rememberDialogPick,
}));

import { pickPaths } from '../openDialog';

describe('pickPaths', () => {
  beforeEach(() => {
    h.showOpenDialog.mockReset();
    h.rememberDialogPick.mockReset();
  });

  it('returns null and remembers nothing when canceled', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await pickPaths(null, { properties: ['openFile'] })).toBeNull();
    expect(h.rememberDialogPick).not.toHaveBeenCalled();
  });

  it('returns null when the dialog closes with no paths', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [] });
    expect(await pickPaths(null, { properties: ['openFile'] })).toBeNull();
    expect(h.rememberDialogPick).not.toHaveBeenCalled();
  });

  it('starts in the remembered folder and remembers the first pick', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/a/one.md', '/a/two.md'] });
    expect(await pickPaths(null, { title: 'Pick', properties: ['openFile', 'multiSelections'] })).toEqual([
      '/a/one.md',
      '/a/two.md',
    ]);
    expect(h.showOpenDialog).toHaveBeenCalledWith({
      title: 'Pick',
      properties: ['openFile', 'multiSelections'],
      defaultPath: '/Users/me/Documents',
    });
    expect(h.rememberDialogPick).toHaveBeenCalledWith('/a/one.md');
  });

  it('keeps a given defaultPath and can skip remembering', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/home/.ssh/id'] });
    expect(await pickPaths(null, { defaultPath: '/home/.ssh' }, { remember: false })).toEqual(['/home/.ssh/id']);
    expect(h.showOpenDialog.mock.calls[0][0].defaultPath).toBe('/home/.ssh');
    expect(h.rememberDialogPick).not.toHaveBeenCalled();
  });

  it('opens over the parent window when there is one', async () => {
    const win = { id: 1 };
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/x'] });
    await pickPaths(win as never, { properties: ['openFile'] });
    expect(h.showOpenDialog.mock.calls[0][0]).toBe(win);
  });
});
