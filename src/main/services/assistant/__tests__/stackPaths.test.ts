import { describe, expect, it } from 'vitest';
import { fitsStackList, hostPathForStack, stackPathForHost } from '../stackPaths';

describe('stackPathForHost', () => {
  it('keeps macOS and Linux paths as they are', () => {
    expect(stackPathForHost('/Users/a/My Project', 'darwin')).toBe('/Users/a/My Project');
    expect(stackPathForHost('/home/a/x', 'linux')).toBe('/home/a/x');
  });

  it('maps a Windows drive path under /mnt/<drive>', () => {
    expect(stackPathForHost('C:\\Users\\a\\My Project', 'win32')).toBe('/mnt/c/Users/a/My Project');
    expect(stackPathForHost('D:/work/', 'win32')).toBe('/mnt/d/work');
    expect(stackPathForHost('E:\\', 'win32')).toBe('/mnt/e');
  });

  it('round-trips through hostPathForStack', () => {
    for (const host of ['C:\\Users\\a\\proj', 'D:\\']) {
      expect(hostPathForStack(stackPathForHost(host, 'win32'), 'win32')).toBe(host);
    }
    expect(hostPathForStack('/opt/projects/x', 'win32')).toBe('/opt/projects/x');
    expect(hostPathForStack('/mnt/c/x', 'darwin')).toBe('/mnt/c/x');
  });
});

describe('fitsStackList', () => {
  it('judges the container path, so a Windows drive letter is fine', () => {
    expect(fitsStackList('C:\\Users\\a\\code', 'win32')).toBe(true);
    expect(fitsStackList('/Users/a/code', 'darwin')).toBe(true);
  });

  it('refuses a colon or line break left in the container path', () => {
    expect(fitsStackList('C:\\a:b', 'win32')).toBe(false);
    expect(fitsStackList('\\\\?\\C:\\a', 'win32')).toBe(false);
    expect(fitsStackList('C:\\a\nb', 'win32')).toBe(false);
    expect(fitsStackList('/a:b', 'darwin')).toBe(false);
    expect(fitsStackList('C:\\a', 'darwin')).toBe(false);
  });
});
