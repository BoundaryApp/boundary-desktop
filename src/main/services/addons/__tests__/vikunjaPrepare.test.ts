import { describe, expect, it, vi } from 'vitest';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { prepareVikunjaBeforeUp } from '../vikunjaPrepare';

const INSTANCES_MANIFEST = JSON.stringify({ hooks: { prepare: {} }, instances: {} });
const OLD_MANIFEST = JSON.stringify({ hooks: { prepare: {}, init: {} } });

describe('prepareVikunjaBeforeUp', () => {
  it('runs todo.sh ensure without --json on a stack with list stores, and logs only the exit code', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: '', stderrTail: ['[todo] Moved the account and both tokens from .env into instance main'] }));
    const log = vi.fn();
    await prepareVikunjaBeforeUp({ files: () => createFakeStackFiles({ 'stack:addons/vikunja/addon.json': INSTANCES_MANIFEST }), run, log });
    expect(run).toHaveBeenCalledWith(['ensure']);
    expect(log).toHaveBeenCalledWith('todo ensure', expect.objectContaining({ code: 0 }));
    expect(JSON.stringify(log.mock.calls)).not.toContain('Moved');
  });

  it('lets the start go on when ensure fails', async () => {
    const run = vi.fn(async () => ({ code: 4, stdout: '', stderrTail: [] }));
    const log = vi.fn();
    await expect(
      prepareVikunjaBeforeUp({ files: () => createFakeStackFiles({ 'stack:addons/vikunja/addon.json': INSTANCES_MANIFEST }), run, log })
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('todo ensure', expect.objectContaining({ code: 4 }));
  });

  it('runs nothing on an older stack', async () => {
    const run = vi.fn();
    await prepareVikunjaBeforeUp({ files: () => createFakeStackFiles({ 'stack:addons/vikunja/addon.json': OLD_MANIFEST }), run, log: vi.fn() });
    expect(run).not.toHaveBeenCalled();
  });
});
