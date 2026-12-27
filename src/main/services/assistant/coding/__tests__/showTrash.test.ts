import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawn, openPath } = vi.hoisted(() => ({ spawn: vi.fn(), openPath: vi.fn(async () => '') }));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn }));
vi.mock('electron', async (original) => ({ ...(await original<object>()), shell: { openPath } }));

import { showTrash } from '../codingFolderActions';

describe('showTrash', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spawn.mockReturnValue({ on: vi.fn(), unref: vi.fn() });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('opens the user’s Trash folder on macOS', async () => {
    await showTrash('darwin');
    expect(openPath).toHaveBeenCalledExactlyOnceWith(path.join(os.homedir(), '.Trash'));
    expect(spawn).not.toHaveBeenCalled();
  });

  it('asks Explorer for the Recycle Bin on Windows', async () => {
    vi.stubEnv('SystemRoot', 'D:\\Windows');
    await showTrash('win32');
    expect(spawn).toHaveBeenCalledExactlyOnceWith('D:\\Windows\\explorer.exe', ['shell:RecycleBinFolder'], expect.anything());
    expect(openPath).not.toHaveBeenCalled();
  });

  it('opens the home Trash on Linux, under XDG_DATA_HOME when it is set', async () => {
    vi.stubEnv('XDG_DATA_HOME', '');
    await showTrash('linux');
    expect(openPath).toHaveBeenLastCalledWith(path.join(os.homedir(), '.local/share/Trash/files'));
    vi.stubEnv('XDG_DATA_HOME', '/data');
    await showTrash('linux');
    expect(openPath).toHaveBeenLastCalledWith('/data/Trash/files');
  });
});
