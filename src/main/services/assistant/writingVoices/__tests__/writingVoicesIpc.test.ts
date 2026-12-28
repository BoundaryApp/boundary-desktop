import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  openPath: vi.fn(),
  showItemInFolder: vi.fn(),
  handleResult: vi.fn(),
  dir: '',
}));

vi.mock('electron', () => ({
  dialog: { showOpenDialog: h.showOpenDialog },
  shell: { openPath: h.openPath, showItemInFolder: h.showItemInFolder },
}));
vi.mock('../../../dialogFolders', () => ({
  dialogStartFolder: () => '/Users/me/Documents',
  rememberDialogPick: vi.fn(),
}));
vi.mock('../../../../ipc', () => ({ handle: vi.fn(), handleResult: h.handleResult }));
vi.mock('../writingVoicePaths', () => ({ writingVoiceDir: () => h.dir }));
vi.mock('../writingVoices', () => ({ createWritingVoice: vi.fn() }));
vi.mock('../writingVoiceStore', () => ({ listWritingVoiceRecords: (): unknown[] => [] }));

import { pickWritingVoiceSamples, registerWritingVoiceHandlers } from '../writingVoicesIpc';

describe('pickWritingVoiceSamples', () => {
  beforeEach(() => h.showOpenDialog.mockReset());

  it('says when the picker was canceled', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await pickWritingVoiceSamples()).toEqual({ canceled: true });
  });

  it('returns the picked files and offers the text types first', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/a.md', '/b.txt'] });
    expect(await pickWritingVoiceSamples()).toEqual({ canceled: false, paths: ['/a.md', '/b.txt'] });
    const options = h.showOpenDialog.mock.calls[0][0];
    expect(options.properties).toEqual(['openFile', 'multiSelections']);
    expect(options.title).toBe('Add writing samples');
    expect(options.defaultPath).toBe('/Users/me/Documents');
    expect(options.filters[0]).toEqual({
      name: 'Writing',
      extensions: ['md', 'markdown', 'txt', 'rst', 'text'],
    });
    expect(options.filters[1]).toEqual({ name: 'All files', extensions: ['*'] });
  });
});

describe('opening a voice on this computer', () => {
  beforeEach(() => {
    h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-voice-'));
    for (const fn of [h.openPath, h.showItemInFolder, h.handleResult]) fn.mockReset();
    registerWritingVoiceHandlers();
  });
  afterEach(() => fs.rmSync(h.dir, { recursive: true, force: true }));

  const call = (channel: string): unknown => {
    const handler = h.handleResult.mock.calls.find(([name]) => name === channel)?.[1];
    return handler({}, 'ops');
  };

  it('opens STYLE.md, and returns why when the system could not', async () => {
    const style = path.join(h.dir, 'STYLE.md');
    fs.writeFileSync(style, '# Ops');
    h.openPath.mockResolvedValueOnce('');
    expect(await call('writing-voices:open-style')).toEqual({ success: true });
    expect(h.openPath).toHaveBeenCalledWith(style);
    h.openPath.mockResolvedValueOnce('No application can open this file.');
    expect(await call('writing-voices:open-style')).toEqual({
      success: false,
      error: 'No application can open this file.',
    });
  });

  it('refuses a file that is gone', async () => {
    expect(await call('writing-voices:open-style')).toEqual({
      success: false,
      error: 'That file is not there any more.',
    });
    expect(h.openPath).not.toHaveBeenCalled();
  });

  it('shows the folder', async () => {
    expect(await call('writing-voices:reveal')).toEqual({ success: true });
    expect(h.showItemInFolder).toHaveBeenCalledWith(h.dir);
  });
});
