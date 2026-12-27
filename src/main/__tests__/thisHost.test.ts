import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = process.platform;

/** Loads both copies as on that system: the words are fixed when the modules load. */
async function wordsOn(value: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { configurable: true, value });
  return {
    main: await import('../thisHost'),
    circles: await import('../../../packages/circles/src/main/thisHost'),
  };
}

describe('host wording in main and Circles', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    Object.defineProperty(process, 'platform', { configurable: true, value: platform });
    vi.resetModules();
  });

  it('names a Mac on macOS', async () => {
    const words = { THIS_HOST: 'this Mac', THIS_HOST_TITLE: 'This Mac' };
    const { main, circles } = await wordsOn('darwin');
    expect(main).toMatchObject({ ...words, TRASH: 'Trash', FILE_MANAGER: 'Finder' });
    expect(circles).toMatchObject({ ...words, HOST_KEYCHAIN_TITLE: 'This Mac’s keychain' });
  });

  it.each(['win32', 'linux'] as const)('names a computer on %s', async (value) => {
    const words = { THIS_HOST: 'this computer', THIS_HOST_TITLE: 'This computer' };
    const { main, circles } = await wordsOn(value);
    expect(main).toMatchObject({
      ...words,
      TRASH: value === 'win32' ? 'Recycle Bin' : 'Trash',
      FILE_MANAGER: value === 'win32' ? 'File Explorer' : 'your file manager',
    });
    expect(circles).toMatchObject({ ...words, HOST_KEYCHAIN_TITLE: 'Your system keychain' });
  });
});
