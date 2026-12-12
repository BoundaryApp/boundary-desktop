import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localStackFiles } from '../../stackHost/localStackHost';
import type { DesiredHermesProfile } from '../hermesConfigApply';

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../stackLifecycle', () => ({ emitProgress: vi.fn() }));

const { writeHermesConfig } = await import('../hermesConfigWrite');
const { persistDebugLog } = await import('../../../persistDebugLog');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.mocked(persistDebugLog).mockClear();
});

/**
 * A stack whose default profile holds what Hermes v0.3.18 stores after
 * `hermes config set model.api_key <value>`: the reference in config.yaml, the value in `.env`.
 */
function stackWith(env: string | null) {
  const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-config-write-'));
  dirs.push(stackRoot);
  const home = path.join(stackRoot, 'data', 'hermes');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), 'model:\n  default: m\n  api_key: ${HERMES_MODEL_API_KEY}\n');
  if (env !== null) fs.writeFileSync(path.join(home, '.env'), env);
  const composeWithInput = vi.fn(async () => ({
    stdout: 'HERMES_CONFIG_APPLY {"profiles": [{"profile": "", "written": 1}]}\n',
    stderr: '',
    code: 0,
  }));
  const files = localStackFiles({ stackRoot, userContentRoot: () => path.join(stackRoot, 'data') });
  return { target: { files, composeWithInput }, composeWithInput };
}

const desired: DesiredHermesProfile[] = [
  {
    profile: '',
    set: [
      ['model.default', 'm'],
      ['model.api_key', 'local-llm'],
    ],
  },
];

describe('writeHermesConfig with a secret reference', () => {
  it('runs nothing and restarts nothing when .env holds the wanted value', async () => {
    const { target, composeWithInput } = stackWith('HERMES_MODEL_API_KEY=local-llm\n');
    expect(await writeHermesConfig(target, desired, { required: [''], quiet: true })).toEqual({
      restart: false,
      profiles: [],
    });
    expect(composeWithInput).not.toHaveBeenCalled();
  });

  it.each([
    ['holds another value', 'HERMES_MODEL_API_KEY=real-key\n'],
    ['lacks the name', 'OTHER=local-llm\n'],
    ['is missing', null],
  ])('writes the key and restarts when .env %s', async (_case, env) => {
    const { target, composeWithInput } = stackWith(env);
    expect(await writeHermesConfig(target, desired, { required: [''], quiet: true })).toEqual({
      restart: true,
      profiles: [''],
    });
    expect(composeWithInput).toHaveBeenCalledOnce();
    // The log names keys, never values.
    const logged = JSON.stringify(vi.mocked(persistDebugLog).mock.calls);
    expect(logged).toContain('model.api_key');
    expect(logged).not.toContain('local-llm');
    expect(logged).not.toContain('real-key');
  });
});

describe('writeHermesConfig and the cron fence', () => {
  afterEach(async () => {
    (await import('../hermesCronFence')).cronFenceTestHooks.reset();
  });

  function stackWithServers(servers: string) {
    const { target } = stackWith(null);
    fs.writeFileSync(path.join(dirs.at(-1)!, 'data', 'hermes', 'config.yaml'), `mcp_servers:\n${servers}`);
    return target;
  }

  it('marks a profile that gains an MCP server', async () => {
    const target = stackWithServers('  todos:\n    url: http://todos/mcp\n');
    await writeHermesConfig(target, [{ profile: '', set: [['mcp_servers.boundary.url', 'http://b/mcp']] }], {
      required: [''],
      quiet: true,
    });
    expect((await import('../hermesCronFence')).cronFenceTestHooks.owed()).toEqual(['']);
  });

  it('leaves the fence alone when only an existing server changes', async () => {
    const target = stackWithServers('  boundary:\n    url: http://old/mcp\n');
    await writeHermesConfig(target, [{ profile: '', set: [['mcp_servers.boundary.url', 'http://new/mcp']] }], {
      required: [''],
      quiet: true,
    });
    expect((await import('../hermesCronFence')).cronFenceTestHooks.owed()).toEqual([]);
  });
});
