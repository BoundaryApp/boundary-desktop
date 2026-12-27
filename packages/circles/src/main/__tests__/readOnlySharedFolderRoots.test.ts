import { expect, it, vi } from 'vitest';

vi.mock('electron-store', async () => ({ default: (await import('./memoryStore')).MemoryStore }));

import { saveSharedFolder } from '../circlesStore';
import { readOnlySharedFolderRoots } from '../sharedFoldersService';

it('names live folders this person can’t write in or whose role isn’t known, without Circles running', async () => {
  expect(await readOnlySharedFolderRoots()).toEqual([]);
  const save = (name: string, over: { writable?: boolean; ended?: number }) =>
    saveSharedFolder({ circle: 'c', name, root: `/Users/jordan/Circles/${name}`, secrets: { key: name, encryptionKey: 'e', namespace: 'n' }, ...over });
  await save('edited', { writable: true });
  await save('read', { writable: false });
  await save('new', {});
  await save('left', { writable: false, ended: 1 });
  expect((await readOnlySharedFolderRoots()).sort()).toEqual(['/Users/jordan/Circles/new', '/Users/jordan/Circles/read']);
});
