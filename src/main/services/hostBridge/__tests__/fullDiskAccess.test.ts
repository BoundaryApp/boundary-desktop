import { describe, expect, it, vi } from 'vitest';
import { checkFullDiskAccess, FULL_DISK_ACCESS_URL } from '../fullDiskAccess';

const USER_TCC = '/Users/me/Library/Application Support/com.apple.TCC/TCC.db';
const SYSTEM_TCC = '/Library/Application Support/com.apple.TCC/TCC.db';

function refuse(code: string): never {
  throw Object.assign(new Error(code), { code });
}

describe('checkFullDiskAccess', () => {
  it('is granted when the user TCC file opens', () => {
    const open = vi.fn();
    expect(checkFullDiskAccess('/Users/me', open)).toBe('granted');
    expect(open).toHaveBeenCalledWith(USER_TCC);
  });

  it('tries the system TCC file when the user one is refused', () => {
    const open = vi.fn((p: string) => {
      if (p === USER_TCC) refuse('EPERM');
    });
    expect(checkFullDiskAccess('/Users/me', open)).toBe('granted');
    expect(open).toHaveBeenNthCalledWith(2, SYSTEM_TCC);
  });

  it('is missing when both are refused or absent', () => {
    let calls = 0;
    expect(checkFullDiskAccess('/Users/me', () => refuse(calls++ === 0 ? 'EPERM' : 'ENOENT'))).toBe('missing');
    expect(checkFullDiskAccess('/Users/me', () => refuse('ENOENT'))).toBe('missing');
    expect(checkFullDiskAccess('/Users/me', () => refuse('EACCES'))).toBe('missing');
  });

  it('opens the Full Disk Access pane', () => {
    expect(FULL_DISK_ACCESS_URL).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
  });
});
