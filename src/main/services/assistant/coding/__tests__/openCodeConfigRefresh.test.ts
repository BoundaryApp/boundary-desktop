import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeStackFiles } from '../../../stackHost/fakeStackFiles';
import { resetFolderRemountQueueForTests } from '../../hermes/projectMountState';
import { refreshOpenCodeConfig, resetOpenCodeRefreshForTests, type OpenCodeRefreshDeps } from '../openCodeConfigRefresh';

const { folderContainersChanged } = vi.hoisted(() => ({ folderContainersChanged: vi.fn() }));
vi.mock('../folderContainersRuntime', () => ({ folderContainersChanged }));

const CONFIG = '{"model":"local/m"}\n';
const files = createFakeStackFiles({ 'stack:opencode/opencode.local.json': CONFIG });

function deps(seen: string | null = CONFIG) {
  return {
    readInContainer: vi.fn<OpenCodeRefreshDeps['readInContainer']>().mockResolvedValue(seen),
    busy: vi.fn<OpenCodeRefreshDeps['busy']>().mockResolvedValue(false),
    reload: vi.fn<OpenCodeRefreshDeps['reload']>().mockResolvedValue(undefined),
    recreate: vi.fn<OpenCodeRefreshDeps['recreate']>().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  resetOpenCodeRefreshForTests();
  resetFolderRemountQueueForTests();
});

describe('refreshOpenCodeConfig', () => {
  it('reloads open folders after a change, then leaves OpenCode alone until the next one', async () => {
    const d = deps();
    await refreshOpenCodeConfig(files, true, d);
    await refreshOpenCodeConfig(files, false, d);
    expect(d.reload).toHaveBeenCalledTimes(1);
    expect(d.readInContainer).toHaveBeenCalledTimes(1);
    await refreshOpenCodeConfig(files, true, d);
    expect(d.reload).toHaveBeenCalledTimes(2);
    expect(d.recreate).not.toHaveBeenCalled();
  });

  it('tells the folder containers about a change, also when `opencode` itself is busy', async () => {
    const d = deps();
    d.busy.mockResolvedValue(true);
    await refreshOpenCodeConfig(files, true, d);
    await refreshOpenCodeConfig(files, false, d);
    expect(folderContainersChanged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['cannot read the file', null],
    ['still has another file', '{"model":"local/old"}\n'],
  ])('recreates a container that %s, even when this apply changed nothing', async (_name, seen) => {
    const d = deps(seen);
    await refreshOpenCodeConfig(files, false, d);
    expect(d.recreate).toHaveBeenCalledTimes(1);
    expect(d.reload).not.toHaveBeenCalled();
    await refreshOpenCodeConfig(files, false, d);
    expect(d.recreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['reload', CONFIG],
    ['recreate', null],
  ] as const)('puts the %s off while a coding task runs, and does it on the next apply', async (step, seen) => {
    const d = deps(seen);
    d.busy.mockResolvedValue(true);
    await refreshOpenCodeConfig(files, true, d);
    expect(d[step]).not.toHaveBeenCalled();
    d.busy.mockResolvedValue(false);
    await refreshOpenCodeConfig(files, false, d);
    expect(d[step]).toHaveBeenCalledTimes(1);
  });

  it('does not recreate when a task started while it waited its turn', async () => {
    const d = deps(null);
    d.busy.mockResolvedValue(true).mockResolvedValueOnce(false);
    await refreshOpenCodeConfig(files, true, d);
    expect(d.recreate).not.toHaveBeenCalled();
  });

  it('never fails the apply, and tries again after a failure', async () => {
    const d = deps();
    d.readInContainer.mockRejectedValueOnce(new Error('not running'));
    await expect(refreshOpenCodeConfig(files, true, d)).resolves.toBeUndefined();
    await refreshOpenCodeConfig(files, false, d);
    expect(d.reload).toHaveBeenCalledTimes(1);
  });

  it('does nothing on a stack without the config', async () => {
    const d = deps();
    await refreshOpenCodeConfig(createFakeStackFiles(), true, d);
    expect(d.readInContainer).not.toHaveBeenCalled();
  });
});
