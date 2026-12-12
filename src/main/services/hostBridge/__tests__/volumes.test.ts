import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseMountinfo, parseMountOutput, resetVolumeCache, volumeOf } from '../volumes';

describe('parseMountOutput', () => {
  it('reads the mount point and type from each line', () => {
    const text = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)',
      '//u@nas/home on /Volumes/home (smbfs, nodev, nosuid, mounted by u)',
      '/dev/disk9 on /Volumes/My Disk (on) (exfat, local, nodev)',
      'devfs on /dev (devfs, local, nobrowse)',
      'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
    ].join('\n');
    expect(parseMountOutput(text)).toEqual([
      { mountPoint: '/', fsType: 'apfs' },
      { mountPoint: '/System/Volumes/Data', fsType: 'apfs' },
      { mountPoint: '/Volumes/home', fsType: 'smbfs' },
      { mountPoint: '/Volumes/My Disk (on)', fsType: 'exfat' },
      { mountPoint: '/dev', fsType: 'devfs' },
      { mountPoint: '/System/Volumes/Data/home', fsType: 'autofs' },
    ]);
  });
});

describe('parseMountinfo', () => {
  it('reads the mount point after unescaping and the type after the dash', () => {
    const text = [
      '22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw',
      '45 22 0:41 / /home rw,relatime shared:30 - btrfs /dev/sda2 rw,subvol=/home',
      '61 22 0:52 / /mnt/My\\040Share rw,relatime - cifs //nas/share rw,vers=3.1.1',
      '62 22 0:53 / /mnt/nfs rw,relatime shared:5 master:2 - nfs4 nas:/export rw',
      '63 22 0:54 / /mnt/box rw,nosuid,nodev - fuse.sshfs me@box: rw',
      'broken line',
    ].join('\n');
    expect(parseMountinfo(text)).toEqual([
      { mountPoint: '/', fsType: 'ext4' },
      { mountPoint: '/home', fsType: 'btrfs' },
      { mountPoint: '/mnt/My Share', fsType: 'cifs' },
      { mountPoint: '/mnt/nfs', fsType: 'nfs4' },
      { mountPoint: '/mnt/box', fsType: 'fuse.sshfs' },
    ]);
  });

  it('treats Linux network mounts as network volumes', async () => {
    resetVolumeCache();
    const devs: Record<string, number> = { '/': 1, '/mnt/share': 2, '/mnt/share/doc.txt': 2 };
    const info = await volumeOf('/mnt/share/doc.txt', {
      platform: 'linux',
      runMount: async () => ['22 1 259:2 / / rw - ext4 /dev/x rw', '61 22 0:52 / /mnt/share rw - cifs //nas/s rw'].join('\n'),
      stat: async (p) => ({ dev: devs[p] }),
    });
    expect(info).toEqual({ mountPoint: '/mnt/share', fsType: 'cifs', network: true, dev: 2 });
    resetVolumeCache();
  });
});

describe.runIf(process.platform === 'darwin')('volumeOf (real mount table)', () => {
  let dir: string;
  beforeEach(async () => {
    resetVolumeCache();
    dir = await mkdtemp(path.join(os.tmpdir(), 'volumes-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reports the dev of the path and an apfs temp folder', async () => {
    const info = await volumeOf(dir);
    expect(info.dev).toBe((await stat(dir)).dev);
    expect(info.fsType).toBe('apfs');
    expect(info.network).toBe(false);
  });

  it('uses the nearest existing ancestor for a path that does not exist yet', async () => {
    const info = await volumeOf(path.join(dir, 'new', 'deeper', 'file.txt'));
    expect(info.dev).toBe((await stat(dir)).dev);
  });
});

describe('volumeOf with a stale mount', () => {
  beforeEach(() => {
    resetVolumeCache();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetVolumeCache();
  });

  const runMount = async () =>
    ['/dev/disk3s5 on / (apfs, local)', '//u@nas/home on /Volumes/stale (smbfs, nodev)'].join('\n');

  it('skips a mount point whose stat never resolves and treats an unmatched dev as network', async () => {
    const stat = (p: string): Promise<{ dev: number }> => {
      if (p === '/Volumes/stale') return new Promise(() => undefined);
      return Promise.resolve({ dev: p === '/' ? 1 : 2 });
    };
    const pending = volumeOf('/Volumes/stale/doc.txt', { stat, runMount, platform: 'darwin', statTimeoutMs: 2000 });
    await vi.advanceTimersByTimeAsync(2000);
    // The path itself reports dev 2, which no answering mount has.
    expect(await pending).toMatchObject({ dev: 2, network: true, fsType: 'unknown' });
  });

  it('still finds a local path while another mount hangs', async () => {
    const stat = (p: string): Promise<{ dev: number }> =>
      p === '/Volumes/stale' ? new Promise(() => undefined) : Promise.resolve({ dev: 1 });
    const pending = volumeOf('/Users/x/file', { stat, runMount, platform: 'darwin', statTimeoutMs: 2000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toMatchObject({ dev: 1, fsType: 'apfs', network: false });
  });
});
