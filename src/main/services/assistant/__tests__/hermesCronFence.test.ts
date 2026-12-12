import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const { addsMcpServer, changesCronFence, cronFenceArgs, cronFenceTestHooks, mcpServerNames, noteCronFenceOwed, runOwedCronFence } =
  await import('../hermesCronFence');
const { persistDebugLog } = await import('../../../persistDebugLog');

afterEach(() => {
  cronFenceTestHooks.reset();
  vi.mocked(persistDebugLog).mockClear();
});

/** A stack with or without `scripts/cron-fence.sh`, whose run exits with `code`. */
function access({ script = true, code = 0 }: { script?: boolean; code?: number | Error } = {}) {
  const runScript = vi.fn(async (_script: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => {
    if (code instanceof Error) throw code;
    return code;
  });
  const exists = vi.fn(async (location: string, rel: string) => script && location === 'stack' && rel === 'scripts/cron-fence.sh');
  return { runScript, exists, access: { files: { exists }, scriptEnv: async () => ({ COMPOSE_PROJECT_NAME: 'x' }), runScript } };
}

describe('cronFenceArgs', () => {
  it('names one profile, the default one as "default"', () => {
    expect(cronFenceArgs(['researcher'])).toEqual(['--profile', 'researcher']);
    expect(cronFenceArgs([''])).toEqual(['--profile', 'default']);
  });

  it('fences every profile when several changed', () => {
    expect(cronFenceArgs(['', 'researcher'])).toEqual([]);
  });
});

describe('addsMcpServer', () => {
  it('finds server names in set keys and entry keys', () => {
    expect(mcpServerNames(['mcp_servers.boundary.url', 'mcp_servers.boundary.timeout', 'mcp_servers.todos', 'model.default'])).toEqual([
      'boundary',
      'todos',
    ]);
  });

  it('is true for a server the profile lacks', () => {
    expect(addsMcpServer({ mcp_servers: { todos: {} } }, ['mcp_servers.boundary.url'])).toBe(true);
    expect(addsMcpServer({}, ['mcp_servers.calendar-mac'])).toBe(true);
  });

  it('is false when every server is there already or no server is written', () => {
    expect(addsMcpServer({ mcp_servers: { boundary: { url: 'a' } } }, ['mcp_servers.boundary.url'])).toBe(false);
    expect(addsMcpServer({}, ['model.default', 'browser.cdp_url'])).toBe(false);
  });

  it('counts an unreadable config as adding one', () => {
    expect(addsMcpServer(null, ['mcp_servers.boundary.url'])).toBe(true);
  });
});

describe('changesCronFence', () => {
  const current = { mcp_servers: { 'calendar-mac': { url: 'u', cron_fence: 'fenced' }, 'calendar-p': { url: 'u' } } };

  it('sees a whole entry whose mark differs, including one gaining or losing it', () => {
    expect(changesCronFence(current, [['mcp_servers.calendar-p', { url: 'u', cron_fence: 'allowed' }]])).toBe(true);
    expect(changesCronFence(current, [['mcp_servers.calendar-mac', { url: 'u' }]])).toBe(true);
  });

  it('sees a set of the mark key alone', () => {
    expect(changesCronFence(current, [['mcp_servers.calendar-p.cron_fence', 'fenced']])).toBe(true);
    expect(changesCronFence(current, [['mcp_servers.calendar-mac.cron_fence', 'fenced']])).toBe(false);
  });

  it('ignores writes that keep the mark or touch other keys', () => {
    expect(changesCronFence(current, [['mcp_servers.calendar-mac', { url: 'v', cron_fence: 'fenced' }]])).toBe(false);
    expect(changesCronFence(current, [['mcp_servers.calendar-mac.url', 'v']])).toBe(false);
    expect(changesCronFence(current, [['model.default', 'x']])).toBe(false);
  });
});

describe('runOwedCronFence', () => {
  it('logs the fence\'s cron_fence warnings and nothing else it prints', async () => {
    const stack = access();
    stack.runScript.mockImplementationOnce(async (_s, _a, options) => {
      const out = (options as unknown as { onStdout: (line: string) => void }).onStdout;
      out('pinned cron toolsets on research: boundary');
      out('WARNING: cron_fence: allowed refused for inbox on research: it is at a mail or Messages address; it stays out of cron');
      return 0;
    });
    noteCronFenceOwed('research');
    await runOwedCronFence(stack.access);
    expect(persistDebugLog).toHaveBeenCalledWith('assistant-stack', 'cron fence', expect.objectContaining({
      warnings: ['WARNING: cron_fence: allowed refused for inbox on research: it is at a mail or Messages address; it stays out of cron'],
    }));
  });

  it('runs nothing when no profile is owed', async () => {
    const stack = access();
    await runOwedCronFence(stack.access);
    expect(stack.exists).not.toHaveBeenCalled();
    expect(stack.runScript).not.toHaveBeenCalled();
  });

  it('runs the script once for the profiles owed, then nothing more', async () => {
    const stack = access();
    noteCronFenceOwed('researcher');
    noteCronFenceOwed('researcher');
    await runOwedCronFence(stack.access);
    expect(stack.runScript).toHaveBeenCalledOnce();
    expect(stack.runScript.mock.calls[0]!.slice(0, 2)).toEqual(['scripts/cron-fence.sh', ['--profile', 'researcher']]);
    expect(stack.runScript.mock.calls[0]![2]).toMatchObject({ env: { COMPOSE_PROJECT_NAME: 'x' } });
    await runOwedCronFence(stack.access);
    expect(stack.runScript).toHaveBeenCalledOnce();
  });

  it('fences every profile in one run when several are owed', async () => {
    const stack = access();
    noteCronFenceOwed('');
    noteCronFenceOwed('researcher');
    await runOwedCronFence(stack.access);
    expect(stack.runScript.mock.calls[0]![1]).toEqual([]);
  });

  it('leaves a stack without the script to its next bootstrap', async () => {
    const stack = access({ script: false });
    noteCronFenceOwed('researcher');
    await runOwedCronFence(stack.access);
    expect(stack.runScript).not.toHaveBeenCalled();
    expect(cronFenceTestHooks.owed()).toEqual([]);
  });

  it('keeps the profiles owed when the bootstrap container fails or the run never starts', async () => {
    for (const code of [1, 124, new Error('ssh')]) {
      cronFenceTestHooks.reset();
      noteCronFenceOwed('researcher');
      await expect(runOwedCronFence(access({ code }).access)).resolves.toBeUndefined();
      expect(cronFenceTestHooks.owed()).toEqual(['researcher']);
    }
  });

  it('drops a profile the script says is gone (exit 3)', async () => {
    noteCronFenceOwed('gone');
    await runOwedCronFence(access({ code: 3 }).access);
    expect(cronFenceTestHooks.owed()).toEqual([]);
    expect(vi.mocked(persistDebugLog)).toHaveBeenCalledWith('assistant-stack', 'cron fence', expect.objectContaining({ code: 3, profiles: ['gone'] }));
  });

  it('runs one fence at a time, a later call picking up profiles marked during a run', async () => {
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const runScript = vi
      .fn()
      .mockImplementationOnce(() => {
        started();
        return new Promise<number>((resolve) => (release = () => resolve(0)));
      })
      .mockResolvedValue(0);
    const stackAccess = { files: { exists: async () => true }, scriptEnv: async () => ({}), runScript };
    noteCronFenceOwed('a');
    const first = runOwedCronFence(stackAccess);
    await running;
    noteCronFenceOwed('b');
    const second = runOwedCronFence(stackAccess);
    expect(runScript).toHaveBeenCalledOnce();
    release();
    await Promise.all([first, second]);
    expect(runScript.mock.calls.map((call) => call[1])).toEqual([
      ['--profile', 'a'],
      ['--profile', 'b'],
    ]);
  });
});
