import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localStackFiles } from '../../stackHost/localStackHost';
import { afterEach, describe, expect, it } from 'vitest';
import { loadYaml } from '../../loadYaml';
import { hostBridgeCdpUrl, hostBridgeHermesConfigSets, toolCatalogFingerprint } from '../../hostBridge/hermesProvision';
import {
  buildHermesConfigApplyInput,
  type DesiredHermesProfile,
  HERMES_CONFIG_APPLY_ARGS,
  hasHermesWrites,
  hermesEnvRefNames,
  hermesWritesNeedRestart,
  parseHermesEnv,
  parseHermesConfigApplyOutput,
  planHermesProfileWrites,
  readHermesProfileConfig,
} from '../hermesConfigApply';

const BRIDGE_ENTRY = `
mcp_servers:
  searxng:
    url: http://searxng-mcp:8000/mcp
  boundary:
    url: http://host.docker.internal:47001/mcp
    headers:
      Authorization: Bearer \${BOUNDARY_BRIDGE_TOKEN}
      X-Boundary-Tool-Catalog: ${toolCatalogFingerprint()}
    timeout: 180
    connect_timeout: 60
    keepalive_interval: 15
    parked_retry_interval: 15
`;

const parsed = (yaml: string) => loadYaml(yaml) as Record<string, unknown>;
const bridgeKeys = (yaml: string, port = 47001) =>
  planHermesProfileWrites({ profile: '', set: hostBridgeHermesConfigSets(port) }, parsed(yaml)).set.map(([key]) => key);

describe('planHermesProfileWrites', () => {
  it('appends to a list once and keeps what is there', () => {
    const include = (current: Record<string, unknown> | null) =>
      planHermesProfileWrites(
        { profile: 'juniper', set: [], listIncludes: [['skills.external_dirs', '/opt/skills']] },
        current
      ).entries;
    expect(include({})).toEqual([['skills.external_dirs', ['/opt/skills']]]);
    expect(include({ skills: { external_dirs: ['/Users/me/skills'] } })).toEqual([
      ['skills.external_dirs', ['/Users/me/skills', '/opt/skills']],
    ]);
    expect(include({ skills: { external_dirs: ['/opt/skills'] } })).toEqual([]);
    expect(include({ skills: { external_dirs: '/odd' } })).toEqual([['skills.external_dirs', ['/opt/skills']]]);
    expect(include(null)).toEqual([['skills.external_dirs', ['/opt/skills']]]);
  });

  it('adds two values to the same list in one write', () => {
    const entries = planHermesProfileWrites(
      {
        profile: 'scout',
        set: [],
        listIncludes: [
          ['skills.external_dirs', '/opt/skills'],
          ['skills.external_dirs', '/opt/data/boundary-skills'],
          ['skills.auto_load', 'boundary-app'],
        ],
      },
      { skills: { external_dirs: ['/Users/me/skills'], auto_load: ['mine'] } }
    ).entries;
    expect(entries).toEqual([
      ['skills.external_dirs', ['/Users/me/skills', '/opt/skills', '/opt/data/boundary-skills']],
      ['skills.auto_load', ['mine', 'boundary-app']],
    ]);
  });

  it('writes nothing for a bridge entry that already matches, numbers included', () => {
    expect(bridgeKeys(BRIDGE_ENTRY)).toEqual([]);
  });

  it('writes only the bridge keys that differ', () => {
    expect(bridgeKeys(BRIDGE_ENTRY, 47002)).toEqual(['mcp_servers.boundary.url']);
    expect(bridgeKeys(BRIDGE_ENTRY.replace('timeout: 180', 'timeout: 30'))).toEqual(['mcp_servers.boundary.timeout']);
    // Entries written before the stack's wake support.
    expect(bridgeKeys(BRIDGE_ENTRY.replace('    parked_retry_interval: 15\n', ''))).toEqual([
      'mcp_servers.boundary.parked_retry_interval',
    ]);
    // A changed tool list needs rewriting, which restarts Hermes so it lists the tools again.
    expect(bridgeKeys(BRIDGE_ENTRY.replace(toolCatalogFingerprint(), 'tools-000000000000'))).toEqual([
      'mcp_servers.boundary.headers.X-Boundary-Tool-Catalog',
    ]);
    expect(bridgeKeys('model:\n  default: x\n')).toHaveLength(7);
  });

  it('writes every set to an unreadable config, but no max_tokens and no clear', () => {
    const writes = planHermesProfileWrites(
      {
        profile: 'x',
        set: [['model.default', 'm']],
        setIfUnset: [['model.max_tokens', '16384']],
        browserCdpUrl: '',
      },
      null
    );
    expect(writes.set).toEqual([['model.default', 'm']]);
  });

  it('writes max_tokens only where a profile has none', () => {
    const want: DesiredHermesProfile = { profile: 'browser', set: [], setIfUnset: [['model.max_tokens', '16384']] };
    expect(planHermesProfileWrites(want, { model: { max_tokens: 1024 } }).set).toEqual([]);
    expect(planHermesProfileWrites(want, { model: {} }).set).toEqual([['model.max_tokens', '16384']]);
    expect(planHermesProfileWrites(want, {}).set).toEqual([['model.max_tokens', '16384']]);
  });

  it('sets browser.cdp_url where it differs and clears only Boundary’s own URL', () => {
    const ours = hostBridgeCdpUrl(47002);
    const on = (current: unknown) =>
      planHermesProfileWrites({ profile: '', set: [], browserCdpUrl: ours }, { browser: { cdp_url: current } }).set;
    const off = (current: unknown) =>
      planHermesProfileWrites({ profile: '', set: [], browserCdpUrl: '' }, { browser: { cdp_url: current } }).set;
    expect(on(ours)).toEqual([]);
    expect(on('http://127.0.0.1:9222')).toEqual([['browser.cdp_url', ours]]);
    expect(off(ours)).toEqual([['browser.cdp_url', '']]);
    expect(off('http://127.0.0.1:9222')).toEqual([]);
    expect(off('')).toEqual([]);
  });

  it('replaces a mapping entry only when it differs, including one stored as a string', () => {
    const entry = { url: 'http://vikunja:3456/api/v2/mcp', headers: { Authorization: 'Bearer t' } };
    const want: DesiredHermesProfile = { profile: 'ana', set: [], entries: [['mcp_servers.todos', entry]] };
    expect(planHermesProfileWrites(want, { mcp_servers: { todos: { ...entry } } }).entries).toEqual([]);
    expect(planHermesProfileWrites(want, { mcp_servers: { todos: JSON.stringify(entry) } }).entries).toHaveLength(1);
    expect(planHermesProfileWrites(want, {}).entries).toHaveLength(1);
  });
});

// Hermes v0.3.18 stores a credential set through `hermes config set` as a reference
// (hermes_cli/config_secret_refs.py): `model.api_key` lands in the profile's `.env` as
// HERMES_MODEL_API_KEY and config.yaml holds `${HERMES_MODEL_API_KEY}`.
describe('secret references', () => {
  const want: DesiredHermesProfile = {
    profile: '',
    set: [
      ['model.default', 'm'],
      ['model.api_key', 'local-llm'],
    ],
  };
  const stored = { model: { default: 'm', api_key: '${HERMES_MODEL_API_KEY}' } };

  it('writes nothing when the referenced .env value matches', () => {
    expect(hermesEnvRefNames(want, stored)).toEqual(['HERMES_MODEL_API_KEY']);
    expect(planHermesProfileWrites(want, stored, { HERMES_MODEL_API_KEY: 'local-llm' }).set).toEqual([]);
  });

  it('writes the key when .env holds another value, lacks the name, or was not read', () => {
    const planned = (env?: Record<string, string>) => planHermesProfileWrites(want, stored, env).set;
    expect(planned({ HERMES_MODEL_API_KEY: 'real-key' })).toEqual([['model.api_key', 'local-llm']]);
    expect(planned({ OTHER: 'local-llm' })).toEqual([['model.api_key', 'local-llm']]);
    expect(planned()).toEqual([['model.api_key', 'local-llm']]);
  });

  it('names no reference for literal values, partial templates or an unreadable config', () => {
    expect(hermesEnvRefNames(want, { model: { api_key: 'local-llm' } })).toEqual([]);
    expect(hermesEnvRefNames(want, { model: { api_key: 'Bearer ${TOKEN}' } })).toEqual([]);
    expect(hermesEnvRefNames(want, null)).toEqual([]);
  });

  it('reads .env as Hermes does, including the quoting save_env_value writes', () => {
    const env = parseHermesEnv(
      [
        '\uFEFF# comment',
        'HERMES_MODEL_API_KEY=local-llm',
        'export SPACED = "a b # c"',
        'ESCAPED="say \\"hi\\" \\\\ done"',
        "SINGLE='x # y'",
        'TRAILING=value # note',
        'HASH=foo#bar',
        'QUOTED_NOTE="q" # note',
        'not a line',
      ].join('\n')
    );
    expect(env).toEqual({
      HERMES_MODEL_API_KEY: 'local-llm',
      SPACED: 'a b # c',
      ESCAPED: 'say "hi" \\ done',
      SINGLE: 'x # y',
      TRAILING: 'value',
      HASH: 'foo#bar',
      QUOTED_NOTE: 'q',
    });
  });
});

describe('removing entries', () => {
  it('removes a key only when the profile has it, and a removal alone needs a restart', () => {
    const current = parsed('mcp_servers:\n  todos:\n    url: http://vikunja:3456/api/v2/mcp\n  searxng:\n    url: http://searxng\n');
    const writes = planHermesProfileWrites(
      { profile: 'ana', set: [], removeEntries: ['mcp_servers.todos', 'mcp_servers.todos-gone'] },
      current
    );
    expect(writes.remove).toEqual(['mcp_servers.todos']);
    expect(hasHermesWrites(writes)).toBe(true);
    expect(hermesWritesNeedRestart([writes])).toBe(true);
    const none = planHermesProfileWrites({ profile: 'ana', set: [], removeEntries: ['mcp_servers.todos-gone'] }, current);
    expect(none.remove).toEqual([]);
    expect(hasHermesWrites(none)).toBe(false);
    // An unreadable config removes nothing: Boundary can't tell what's there.
    expect(planHermesProfileWrites({ profile: 'ana', set: [], removeEntries: ['mcp_servers.todos'] }, null).remove).toEqual([]);
  });
});

describe('hermesWritesNeedRestart', () => {
  it('restarts for start-up settings but not for browser.cdp_url', () => {
    const write = (set: Array<[string, string]>, entries: Array<[string, Record<string, unknown>]> = []) => [
      { profile: '', set, entries, remove: [] as string[] },
    ];
    expect(hermesWritesNeedRestart(write([['browser.cdp_url', '']]))).toBe(false);
    expect(hermesWritesNeedRestart(write([['model.default', 'm']]))).toBe(true);
    expect(hermesWritesNeedRestart(write([], [['mcp_servers.todos', { url: 'u' }]]))).toBe(true);
    expect(hermesWritesNeedRestart([])).toBe(false);
    // Read on each request, so a first fallback restarts nothing (ADR 0033 §9).
    expect(hermesWritesNeedRestart(write([], [['providers.boundary-chain', { base_url: 'u' }]]))).toBe(false);
    // Read when a session's prompt is built (agent/system_prompt.py _auto_load_parts), by file signature.
    const lists = (key: string) => [{ profile: '', set: [] as Array<[string, string]>, entries: [[key, ['x']]] as Array<[string, unknown]>, remove: [] as string[] }];
    expect(hermesWritesNeedRestart(lists('skills.auto_load'))).toBe(false);
    expect(hermesWritesNeedRestart(lists('skills.external_dirs'))).toBe(false);
  });
});

describe('the one-run apply', () => {
  it('sends the plan on stdin as a Python string literal ahead of the program', () => {
    expect(HERMES_CONFIG_APPLY_ARGS).toEqual(['exec', '-T', 'hermes', 'python3', '-']);
    const input = buildHermesConfigApplyInput([
      { profile: 'ana', set: [['browser.cdp_url', 'ws://h?token="secret"']], entries: [], remove: [] },
    ]);
    const [first, ...rest] = input.split('\n');
    expect(first.startsWith('PLAN_JSON = "')).toBe(true);
    expect(JSON.parse(JSON.parse(first.slice('PLAN_JSON = '.length)))).toEqual({
      profiles: [{ profile: 'ana', set: [['browser.cdp_url', 'ws://h?token="secret"']], entries: [], remove: [] }],
    });
    // The values appear only on that first line.
    expect(rest.join('\n')).not.toContain('secret');
    expect(rest.join('\n')).toContain('set_config_value');
    expect(rest.join('\n')).toContain('print("HERMES_CONFIG_APPLY " + json.dumps');
  });

  it('reads the result line and treats a run without one as unfinished', () => {
    expect(
      parseHermesConfigApplyOutput(
        'noise\nHERMES_CONFIG_APPLY {"profiles":[{"profile":"","written":3},{"profile":"ana","written":0,"error":"KeyError","key":"model.default"}]}\n'
      )
    ).toEqual([
      { profile: '', written: 3 },
      { profile: 'ana', written: 0, error: 'KeyError', key: 'model.default' },
    ]);
    expect(parseHermesConfigApplyOutput('Traceback (most recent call last):\n')).toBeNull();
    expect(parseHermesConfigApplyOutput('HERMES_CONFIG_APPLY {not json')).toBeNull();
  });
});

describe('readHermesProfileConfig', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('tells a missing folder, a missing file and an unreadable file apart', async () => {
    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-config-read-'));
    dirs.push(stackRoot);
    const dataRoot = path.join(stackRoot, 'data');
    const files = localStackFiles({ stackRoot, userContentRoot: () => dataRoot });
    fs.mkdirSync(path.join(dataRoot, 'hermes', 'profiles', 'ana'), { recursive: true });
    fs.mkdirSync(path.join(dataRoot, 'hermes', 'profiles', 'bad'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'hermes', 'config.yaml'), 'model:\n  default: m\n');
    fs.writeFileSync(path.join(dataRoot, 'hermes', 'profiles', 'bad', 'config.yaml'), ': not yaml : [');

    expect(await readHermesProfileConfig(files, '')).toEqual({ model: { default: 'm' } });
    expect(await readHermesProfileConfig(files, 'ana')).toEqual({});
    expect(await readHermesProfileConfig(files, 'bad')).toBeNull();
    expect(await readHermesProfileConfig(files, 'nobody')).toBeUndefined();
  });
});
