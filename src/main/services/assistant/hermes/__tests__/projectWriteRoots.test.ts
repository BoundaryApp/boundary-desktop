import { beforeEach, describe, expect, it, vi } from 'vitest';

const readOnlyRoots = vi.hoisted(() => vi.fn<() => Promise<string[]>>());
const hostFolders = vi.hoisted(() => vi.fn<() => boolean>());
vi.mock('@boundary/circles/main', () => ({ readOnlySharedFolderRoots: readOnlyRoots }));
vi.mock('../../../stackHost/capabilities', () => ({ hasStackCapability: hostFolders }));

import { currentProjectWriteRoots, projectWriteRoots } from '../projectWriteRoots';

const folder = (hostPath: string, containerPath = hostPath) => ({ kind: 'host-folder' as const, hostPath, containerPath });

describe('projectWriteRoots', () => {
  it('lists folder projects bound at their own path, and nothing under /opt/projects', () => {
    expect(
      projectWriteRoots([
        folder('/Users/ada/Notes'),
        folder('/srv/site', '/opt/projects/site'),
        { kind: 'empty', hostPath: '/data/projects/draft', containerPath: '/opt/projects/draft' },
      ])
    ).toEqual(['/Users/ada/Notes']);
  });

  it('uses the container path, which on Windows isn’t the host path', () => {
    expect(projectWriteRoots([folder('C:\\Users\\ada\\Notes', '/mnt/c/Users/ada/Notes')])).toEqual(['/mnt/c/Users/ada/Notes']);
  });

  it('drops duplicates and paths inside another, in an order that ignores the store’s', () => {
    const projects = [
      folder('/Users/ada/b'),
      folder('/Users/ada/a/deep/er'),
      folder('/Users/ada/a/'),
      folder('/Users/ada/ab'),
      folder('/Users/ada/b'),
    ];
    expect(projectWriteRoots(projects)).toEqual(['/Users/ada/a', '/Users/ada/ab', '/Users/ada/b']);
    expect(projectWriteRoots([...projects].reverse())).toEqual(projectWriteRoots(projects));
  });

  it('skips a path that would split the list', () => {
    expect(projectWriteRoots([folder('/Users/ada/a:b'), folder('/Users/ada/a\nb'), folder('/Users/ada/c')])).toEqual(['/Users/ada/c']);
  });

  it('leaves out a project at or inside a read-only folder', () => {
    expect(
      projectWriteRoots(
        [folder('/Users/ada/Circles/Studio/Art'), folder('/Users/ada/Circles/Studio/Art/covers'), folder('/Users/ada/Circles/Studio/Art 2')],
        ['/Users/ada/Circles/Studio/Art']
      )
    ).toEqual(['/Users/ada/Circles/Studio/Art 2']);
  });
});

describe('currentProjectWriteRoots', () => {
  beforeEach(() => {
    readOnlyRoots.mockReset().mockResolvedValue([]);
    hostFolders.mockReset().mockReturnValue(true);
  });

  it('is empty on a host that can’t bind this computer’s folders', async () => {
    hostFolders.mockReturnValue(false);
    expect(await currentProjectWriteRoots([folder('/Users/ada/Notes')])).toEqual([]);
  });

  it('leaves out a viewer’s copy of a shared folder', async () => {
    readOnlyRoots.mockResolvedValue(['/Users/ada/Circles/Studio/Art']);
    expect(await currentProjectWriteRoots([folder('/Users/ada/Circles/Studio/Art'), folder('/Users/ada/Notes')])).toEqual(['/Users/ada/Notes']);
  });

  it('lists nothing when the shared folders can’t be read', async () => {
    readOnlyRoots.mockRejectedValue(new Error('keychain'));
    expect(await currentProjectWriteRoots([folder('/Users/ada/Notes')])).toEqual([]);
  });

  it('doesn’t read the shared folders with no folder project', async () => {
    expect(await currentProjectWriteRoots([])).toEqual([]);
    expect(readOnlyRoots).not.toHaveBeenCalled();
  });
});
