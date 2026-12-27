import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildHermesConfigApplyInput,
  type DesiredHermesProfile,
  type HermesProfileWrites,
  parseHermesConfigApplyOutput,
  planHermesProfileWrites,
  readHermesProfileConfig,
} from '../hermesConfigApply';
import { hasPython3, NO_PYTHON3, runPython } from './fixtures/runPython';
import { localStackFiles } from '../../stackHost/localStackHost';
import type { StackFiles } from '../../stackHost/types';

/**
 * Runs the settings program Boundary pipes into the hermes container, with stand-ins for
 * `hermes_cli`, `hermes_constants`, `utils` and `yaml` (fixtures/hermes-python). The stack data
 * root is a temp directory; its `hermes/` folder is HERMES_HOME, as /opt/data is in the container.
 */

const STANDINS = path.join(import.meta.dirname, 'fixtures', 'hermes-python');
const BOUNDARY_CDP = 'ws://host.docker.internal:47002/devtools/browser/boundary?token=made-up-token';

let stackRoot: string;
let dataRoot: string;
let files: StackFiles;

beforeEach(() => {
  stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-apply-py-'));
  dataRoot = path.join(stackRoot, 'data');
  files = localStackFiles({ stackRoot, userContentRoot: () => dataRoot });
});

afterEach(() => {
  fs.rmSync(stackRoot, { recursive: true, force: true });
});

function home(profile: string): string {
  return profile === '' ? path.join(dataRoot, 'hermes') : path.join(dataRoot, 'hermes', 'profiles', profile);
}

/** A profile folder, with a config.yaml (JSON is valid YAML) unless `config` is undefined. */
function makeProfile(profile: string, config?: Record<string, unknown>): void {
  fs.mkdirSync(home(profile), { recursive: true });
  if (config) fs.writeFileSync(path.join(home(profile), 'config.yaml'), JSON.stringify(config));
}

/** Plans each profile against its config on disk, as writeHermesConfig does. */
async function plan(desired: DesiredHermesProfile[]): Promise<HermesProfileWrites[]> {
  const writes: HermesProfileWrites[] = [];
  for (const want of desired) {
    writes.push(planHermesProfileWrites(want, (await readHermesProfileConfig(files, want.profile)) ?? null));
  }
  return writes;
}

function apply(writes: HermesProfileWrites[], env: Record<string, string> = {}) {
  const run = runPython(buildHermesConfigApplyInput(writes), STANDINS, {
    HERMES_HOME: path.join(dataRoot, 'hermes'),
    ...env,
  });
  return { ...run, results: parseHermesConfigApplyOutput(run.stdout) };
}

const config = (profile: string) => readHermesProfileConfig(files, profile);

describe.skipIf(!hasPython3)(`settings program on python3 (${hasPython3 ? 'run' : NO_PYTHON3})`, () => {
  it('writes every key and entry to each profile and keeps values out of its output', async () => {
    makeProfile('', { model: { default: 'old' } });
    makeProfile('worker', {});
    const header = { url: 'http://host.docker.internal:47001/mcp', headers: { Authorization: 'Bearer made-up-secret' } };
    const writes = await plan([
      {
        profile: '',
        set: [
          ['model.default', 'new-model'],
          ['agent.max_turns', '180'],
          ['display.streaming', 'true'],
        ],
        entries: [['mcp_servers.boundary', header]],
        browserCdpUrl: BOUNDARY_CDP,
      },
      { profile: 'worker', set: [['model.default', 'worker-model']] },
    ]);

    const run = apply(writes);

    expect(run.status).toBe(0);
    expect(run.results).toEqual([
      { profile: '', written: 5 },
      { profile: 'worker', written: 1 },
    ]);
    expect(await config('')).toEqual({
      model: { default: 'new-model' },
      agent: { max_turns: 180 },
      display: { streaming: true },
      browser: { cdp_url: BOUNDARY_CDP },
      mcp_servers: { boundary: header },
    });
    expect(await config('worker')).toEqual({ model: { default: 'worker-model' } });
    // set_config_value prints each value; the program swallows that, so only the result line shows.
    expect(run.stdout).not.toContain('made-up');
    expect(run.stdout.trim().split('\n')).toHaveLength(1);
  });

  it('reports a key Hermes refuses with sys.exit(1), writes the other profiles and exits 0', async () => {
    makeProfile('', {});
    makeProfile('worker', {});
    const writes = await plan([
      {
        profile: '',
        set: [
          ['model.default', 'new-model'],
          ['agent.platform_hints.boundary', 'made-up hint'],
          ['agent.max_turns', '90'],
        ],
      },
      { profile: 'worker', set: [['model.default', 'worker-model']] },
    ]);

    const run = apply(writes, { STANDIN_REFUSE_KEYS: 'agent.platform_hints.boundary' });

    expect(run.status).toBe(0);
    expect(run.results).toEqual([
      { profile: '', written: 2, error: 'SystemExit', key: 'agent.platform_hints.boundary' },
      { profile: 'worker', written: 1 },
    ]);
    // Keys on both sides of the refused one are written.
    expect(await config('')).toEqual({ model: { default: 'new-model' }, agent: { max_turns: 90 } });
    // The home override was reset, so the next profile's write lands in its own folder.
    expect(await config('worker')).toEqual({ model: { default: 'worker-model' } });
  });

  it('reports a write that raises by exception type and key, never the value', async () => {
    makeProfile('', {});
    makeProfile('worker', {});
    const writes = await plan([
      { profile: '', set: [['browser.cdp_url', BOUNDARY_CDP]] },
      { profile: 'worker', set: [['model.default', 'worker-model']] },
    ]);

    const run = apply(writes, { STANDIN_FAIL_KEYS: 'browser.cdp_url' });

    expect(run.status).toBe(0);
    expect(run.results).toEqual([
      { profile: '', written: 0, error: 'PermissionError', key: 'browser.cdp_url' },
      { profile: 'worker', written: 1 },
    ]);
    expect(run.stdout).not.toContain('made-up-token');
    expect(await config('worker')).toEqual({ model: { default: 'worker-model' } });
  });

  it('reports a profile whose folder is missing, without a key, and writes the rest', async () => {
    makeProfile('', {});
    // Planned against an unreadable config, as when the folder disappears after planning.
    const writes = [
      planHermesProfileWrites({ profile: 'gone', set: [['model.default', 'm']] }, null),
      ...(await plan([{ profile: '', set: [['model.default', 'default-model']] }])),
    ];

    const run = apply(writes);

    expect(run.status).toBe(0);
    expect(run.results).toEqual([
      { profile: 'gone', written: 0, error: 'FileNotFoundError' },
      { profile: '', written: 1 },
    ]);
    expect(fs.existsSync(home('gone'))).toBe(false);
    expect(await config('')).toEqual({ model: { default: 'default-model' } });
  });

  it('writes entries to a profile folder that has no config.yaml yet', async () => {
    makeProfile('worker');
    const header = { url: 'http://host.docker.internal:47001/mcp' };
    const writes = await plan([{ profile: 'worker', set: [], entries: [['mcp_servers.boundary', header]] }]);

    const run = apply(writes);

    expect(run.status).toBe(0);
    expect(run.results).toEqual([{ profile: 'worker', written: 1 }]);
    expect(await config('worker')).toEqual({ mcp_servers: { boundary: header } });
  });

  it('writes a list entry and keeps the other keys beside it', async () => {
    makeProfile('juniper', { skills: { disabled: ['x'] } });
    const writes = await plan([
      { profile: 'juniper', set: [], listIncludes: [['skills.external_dirs', '/opt/skills']] },
    ]);

    const run = apply(writes);

    expect(run.status).toBe(0);
    expect(await config('juniper')).toEqual({ skills: { disabled: ['x'], external_dirs: ['/opt/skills'] } });
  });

  it('adds to the list in the file, not the one it planned from', async () => {
    const KEY = 'tools.tool_search.always_include';
    const want = (profile: string): DesiredHermesProfile => ({ profile, set: [], listIncludes: [[KEY, 'mine']] });
    const pins = (...names: string[]) => ({ tools: { tool_search: { always_include: names } } });
    makeProfile('', pins('a'));
    makeProfile('worker', pins('a', 'b'));
    makeProfile('done', pins('a'));
    const writes = [
      ...(await plan([want('')])),
      // Boundary couldn't read this one.
      planHermesProfileWrites(want('worker'), null),
      ...(await plan([want('done')])),
    ];
    // The stack's bootstrap adds pins between the plan and the write.
    makeProfile('', pins('a', 'late'));
    makeProfile('done', pins('a', 'mine'));

    const run = apply(writes);

    expect(run.status).toBe(0);
    expect(await config('')).toEqual(pins('a', 'late', 'mine'));
    expect(await config('worker')).toEqual(pins('a', 'b', 'mine'));
    expect(await config('done')).toEqual(pins('a', 'mine'));
  });

  it('writes setIfUnset only where the profile has no value, and clears Boundary’s browser URL', async () => {
    makeProfile('', { model: { max_tokens: 4096 }, browser: { cdp_url: BOUNDARY_CDP } });
    makeProfile('worker', { browser: { cdp_url: 'ws://elsewhere.example.com:9222/devtools/browser/x' } });
    const desired = (profile: string): DesiredHermesProfile => ({
      profile,
      set: [],
      setIfUnset: [['model.max_tokens', '8192']],
      browserCdpUrl: '',
    });
    const writes = await plan([desired(''), desired('worker')]);

    const run = apply(writes);

    expect(run.status).toBe(0);
    expect(run.results).toEqual([
      { profile: '', written: 1 },
      { profile: 'worker', written: 1 },
    ]);
    // The default profile keeps its own max_tokens; Boundary's URL is cleared.
    expect(await config('')).toEqual({ model: { max_tokens: 4096 }, browser: { cdp_url: '' } });
    // The worker gets the default max_tokens; someone else's browser URL is kept.
    expect(await config('worker')).toEqual({
      model: { max_tokens: 8192 },
      browser: { cdp_url: 'ws://elsewhere.example.com:9222/devtools/browser/x' },
    });
  });

  it('removes managed entries before writing, and a missing key is no error', async () => {
    makeProfile('ana', { mcp_servers: { todos: { url: 'http://vikunja:3456/api/v2/mcp' }, searxng: { url: 'http://searxng-mcp:8000/mcp' } } });
    const writes = await plan([{ profile: 'ana', set: [], removeEntries: ['mcp_servers.todos', 'mcp_servers.todos-gone'] }]);
    const run = apply([{ ...writes[0], remove: ['mcp_servers.todos', 'mcp_servers.todos-gone'] }]);
    expect(run.status).toBe(0);
    expect(run.results).toEqual([{ profile: 'ana', written: 1 }]);
    expect(await config('ana')).toEqual({ mcp_servers: { searxng: { url: 'http://searxng-mcp:8000/mcp' } } });
  });

  it('writes nothing for removals alone when the profile has no config.yaml', async () => {
    makeProfile('ana');
    const run = apply([{ profile: 'ana', set: [], entries: [], remove: ['mcp_servers.todos'] }]);
    expect(run.status).toBe(0);
    expect(run.results).toEqual([{ profile: 'ana', written: 0 }]);
    expect(fs.existsSync(path.join(home('ana'), 'config.yaml'))).toBe(false);
  });
});
