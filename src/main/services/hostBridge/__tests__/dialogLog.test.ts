import { describe, expect, it, vi } from 'vitest';
import { loggedDialog } from '../dialogLog';

describe('loggedDialog', () => {
  it('logs the dialog opening before it shows and closing with whether something was chosen', async () => {
    const log = vi.fn();
    const show = vi.fn(async () => {
      expect(log).toHaveBeenCalledTimes(1);
      return '/Users/me/Downloads/notes.txt';
    });
    const result = await loggedDialog(log, 'write_file', show, (target) => target !== null);
    expect(result).toBe('/Users/me/Downloads/notes.txt');
    expect(log.mock.calls).toEqual([
      ['host-bridge', 'dialog open', { tool: 'write_file' }],
      ['host-bridge', 'dialog closed', { tool: 'write_file', picked: true }],
    ]);
  });

  it('logs a cancelled dialog as nothing picked, with no path', async () => {
    const log = vi.fn();
    await loggedDialog(log, 'pick_files', async () => [] as string[], (paths) => paths.length > 0);
    expect(log).toHaveBeenLastCalledWith('host-bridge', 'dialog closed', { tool: 'pick_files', picked: false });
  });

  it('logs the close and passes the error on when the dialog throws', async () => {
    const log = vi.fn();
    await expect(
      loggedDialog(log, 'write_file', () => Promise.reject(new Error('no window')), () => true)
    ).rejects.toThrow('no window');
    expect(log).toHaveBeenLastCalledWith('host-bridge', 'dialog closed', { tool: 'write_file', picked: false });
  });
});
