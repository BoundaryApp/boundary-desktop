import { describe, expect, it } from 'vitest';
import type { StackCommands } from '../../stackHost/types';
import {
  connectTwentyWorkspace,
  disconnectTwentyWorkspace,
  reconnectTwentyWorkspace,
  type TwentyConnectInput,
} from '../crmScript';
import type { AddonScriptOutcome, AddonScriptRun } from '../addonScript';

const runScript: StackCommands['runScript'] = async () => 0;
const KEY_RW = 'rw-secret-key-123';
const KEY_RO = 'ro-secret-key-456';

const input = (over: Partial<TwentyConnectInput> = {}): TwentyConnectInput => ({
  slug: 'work',
  url: 'https://crm.example.com',
  keyRw: KEY_RW,
  keyRo: KEY_RO,
  access: 'write',
  replace: false,
  ...over,
});

type RunOptions = Parameters<typeof import('../crmScript').runCrmScript>[0];

function fakeRun(lines: string[], code = 0) {
  const calls: RunOptions[] = [];
  const run = async (options: RunOptions) => {
    calls.push(options);
    for (const line of lines) options.onLine?.(line);
    return { code, lines };
  };
  return { run, calls };
}

describe('connectTwentyWorkspace', () => {
  it('passes keys in the environment, never in argv', async () => {
    const { run, calls } = fakeRun(['[crm] Wrote x']);
    await connectTwentyWorkspace(runScript, { PATH: '/usr/bin' }, input(), run);
    expect(calls[0].args).toEqual(['add', '--slug', 'work', '--url', 'https://crm.example.com']);
    expect(calls[0].env).toMatchObject({
      PATH: '/usr/bin',
      TWENTY_KEY_RW: KEY_RW,
      TWENTY_KEY_RO: KEY_RO,
      TWENTY_ACCESS: 'write',
    });
    expect(calls[0].args.join(' ')).not.toContain(KEY_RW);

    await connectTwentyWorkspace(runScript, {}, input({ keyRo: '', access: 'read', replace: true }), run);
    expect(calls[1].args.at(-1)).toBe('--force');
    expect(calls[1].env.TWENTY_KEY_RO).toBe('');
    expect(calls[1].env.TWENTY_ACCESS).toBe('read');
  });

  it('maps the missing catalog tools to no-catalog', async () => {
    const { run } = fakeRun(
      [
        '[crm] TWENTY_KEY_RW: Twenty accepts it',
        '[crm] ERROR: https://x/mcp?mode=meta lists 4 tools but not get_tool_catalog learn_tools execute_tool; Hermes reaches records through those; nothing written',
      ],
      1
    );
    const r = await connectTwentyWorkspace(runScript, {}, input(), run);
    expect(r).toMatchObject({ ok: false, reason: 'no-catalog' });
  });

  it('maps "no answer from" to no-answer', async () => {
    const { run } = fakeRun(['[crm] ERROR: no answer from https://x/mcp — check the URL; nothing written'], 1);
    const r = await connectTwentyWorkspace(runScript, {}, input(), run);
    expect(r).toMatchObject({ ok: false, reason: 'no-answer' });
  });

  it('maps "rejects TWENTY_KEY_RO (HTTP 401)" to rejected with key RO and status 401', async () => {
    const { run } = fakeRun(
      [
        '[crm] TWENTY_KEY_RW: Twenty accepts it',
        '[crm] ERROR: Twenty rejects TWENTY_KEY_RO (HTTP 401); nothing written',
      ],
      1
    );
    const r = await connectTwentyWorkspace(runScript, {}, input(), run);
    expect(r).toMatchObject({ ok: false, reason: 'rejected', key: 'RO', status: 401 });
    expect(r.checks).toEqual(['[crm] TWENTY_KEY_RW: Twenty accepts it']);
  });

  it('maps "answered HTTP" to failed with the key and status', async () => {
    const { run } = fakeRun(['[crm] ERROR: https://x/mcp answered HTTP 502 for TWENTY_KEY_RW; nothing written'], 1);
    const r = await connectTwentyWorkspace(runScript, {}, input(), run);
    expect(r).toMatchObject({ ok: false, reason: 'failed', key: 'RW', status: 502 });
  });

  it('maps "exists (<path>); pass --force" to exists', async () => {
    // The wording of crm.sh add from stack v0.3.13, which names the store file.
    const { run } = fakeRun([
      "[crm] ERROR: workspace 'work' exists (/stack/data/addons/twenty/instances/work.json); pass --force (make crm-add FORCE=1) to replace it",
    ], 1);
    expect(await connectTwentyWorkspace(runScript, {}, input(), run)).toMatchObject({ ok: false, reason: 'exists' });
  });

  it.each([
    '--url must start with http:// or https://',
    '--slug must use lowercase letters, digits and hyphens',
    'TWENTY_ACCESS=read needs TWENTY_KEY_RO',
    'TWENTY_ACCESS must be read or write',
    'set TWENTY_KEY_RW (no terminal to ask in)',
    'a read/write key is required with TWENTY_ACCESS=write',
    'the URL holds a quote, backslash or control character',
    'a key holds whitespace, a quote, a backslash or a control character',
  ])('maps "%s" to invalid', async (message) => {
    const { run } = fakeRun([`[crm] ERROR: ${message}`], 1);
    expect(await connectTwentyWorkspace(runScript, {}, input(), run)).toMatchObject({ ok: false, reason: 'invalid', message });
  });

  // Stack v0.3.18: crm.sh add runs addon.sh connect, and addon_human prints
  // "[crm] ERROR: <message> (<error>)" with the hook's fail_with names.
  it.each([
    ['Twenty rejects key_rw (HTTP 401) (login_refused)', { reason: 'rejected', key: 'RW', status: 401, message: 'Twenty rejects key_rw (HTTP 401)' }],
    ['Twenty refuses key_ro (HTTP 403) (no_access)', { reason: 'rejected', key: 'RO', status: 403 }],
    ['no answer from https://x/mcp within 20 seconds (timeout)', { reason: 'no-answer' }],
    ['no answer from https://x/mcp; check the URL (server_unreachable)', { reason: 'no-answer' }],
    ["can't verify the certificate of Twenty at https://x: curl exit 60 (certificate_untrusted)", { reason: 'certificate' }],
    ['https://x/mcp answered HTTP 502 for key_rw (server_unreachable)', { reason: 'failed', key: 'RW', status: 502 }],
    [
      'https://x/mcp?mode=meta lists 4 tools but not get_tool_catalog learn_tools execute_tool; Hermes reaches records through those (no_catalog)',
      { reason: 'no-catalog' },
    ],
    ['twenty already has an instance work (exists)', { reason: 'exists', message: 'twenty already has an instance work' }],
    ['url must be an http(s) URL (bad_value)', { reason: 'invalid', message: 'url must be an http(s) URL' }],
    ['the local instance is off (TWENTY_LOCAL_ENABLED=0) (local_off)', { reason: 'invalid' }],
    ['a Hermes bootstrap failed (compose_failed)', { reason: 'failed', message: 'a Hermes bootstrap failed' }],
  ])('maps the addon.sh error "%s"', async (line, expected) => {
    const { run } = fakeRun([`[crm] ERROR: ${line}`], 4);
    expect(await connectTwentyWorkspace(runScript, {}, input(), run)).toMatchObject({ ok: false, checks: [], ...expected });
  });

  it('maps exit 127 to failed', async () => {
    const { run } = fakeRun(['spawn bash ENOENT'], 127);
    expect(await connectTwentyWorkspace(runScript, {}, input(), run)).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('checks lists each "[crm] TWENTY_KEY_*: Twenty accepts it" line in order', async () => {
    const { run } = fakeRun([
      '[crm] TWENTY_KEY_RW: Twenty accepts it',
      '[crm] TWENTY_KEY_RO: Twenty accepts it',
      '[crm] Wrote compose/twenty/workspaces/work.env (crm-work)',
      '[crm] Set TWENTY_MCP_ENABLED=1',
    ]);
    const r = await connectTwentyWorkspace(runScript, {}, input(), run);
    expect(r).toEqual({
      ok: true,
      checks: ['[crm] TWENTY_KEY_RW: Twenty accepts it', '[crm] TWENTY_KEY_RO: Twenty accepts it'],
      reloadOwed: false,
    });
  });

  it('reports a reload owed only when crm.sh prints the hermes-reload hint', async () => {
    const owed = fakeRun(['[crm] Connected work; Hermes entries: crm-work', '[crm] Set TWENTY_MCP_ENABLED=1', '[crm] Next: make hermes-reload']);
    expect(await connectTwentyWorkspace(runScript, {}, input(), owed.run)).toMatchObject({ ok: true, reloadOwed: true });
    const reloaded = fakeRun(['[crm] Connected work; Hermes entries: crm-work']);
    expect(await connectTwentyWorkspace(runScript, {}, input(), reloaded.run)).toMatchObject({ ok: true, reloadOwed: false });
    const failed = fakeRun(['[crm] Next: make hermes-reload', '[crm] ERROR: Twenty rejects key_rw (HTTP 401) (login_refused)'], 4);
    expect(await connectTwentyWorkspace(runScript, {}, input(), failed.run)).toMatchObject({ ok: false, reloadOwed: false });
  });

  it('no key text in the result', async () => {
    const { run } = fakeRun([`[crm] ERROR: --url must start with http:// or https://, got ${KEY_RW} and ${KEY_RO}`], 1);
    const r = await connectTwentyWorkspace(runScript, {}, input({ url: `${KEY_RW}${KEY_RO}` }), run);
    const text = JSON.stringify(r);
    expect(text).not.toContain(KEY_RW);
    expect(text).not.toContain(KEY_RO);
    expect(text).toContain('[key]');
  });
});

describe('reconnectTwentyWorkspace', () => {
  function fakeAddon(outcome: AddonScriptOutcome) {
    const calls: AddonScriptRun[] = [];
    const run = async (options: AddonScriptRun) => {
      calls.push(options);
      return outcome;
    };
    return { run, calls };
  }
  const done: AddonScriptOutcome = { kind: 'done', done: { phase: 'done' }, lines: [] };
  const KEPT = {
    workspace_url: 'https://crm.example.com/acme/',
    workspace_id: 'ws-9',
    trust: 'untrusted',
    share: 'rw',
    bind: { default: 'rw', browser: 'rw', 'api-server': 'ro' },
  };

  it('sends the keys and the kept values on stdin to addon.sh connect --force, never in argv', async () => {
    const { run, calls } = fakeAddon(done);
    const r = await reconnectTwentyWorkspace(runScript, { PATH: '/p' }, input({ url: 'https://crm.example.com/mcp/', replace: true }), KEPT, run);
    expect(r).toEqual({ ok: true, checks: [], reloadOwed: false });
    expect(calls[0]).toMatchObject({
      runScript,
      script: 'addon.sh',
      args: ['connect', 'twenty', '--instance', 'work', '--force', '--json'],
      env: { PATH: '/p' },
      secretKeys: ['key_ro', 'key_rw'],
    });
    expect(calls[0].input).toEqual({
      url: 'https://crm.example.com',
      access: 'write',
      local: false,
      ...KEPT,
      key_ro: KEY_RO,
      key_rw: KEY_RW,
    });
    expect(calls[0].args.join(' ')).not.toContain(KEY_RW);
  });

  it('sends crm.sh add’s workspace_url and leaves out an empty key when nothing is kept', async () => {
    const { run, calls } = fakeAddon(done);
    await reconnectTwentyWorkspace(runScript, {}, input({ keyRw: '', access: 'read', replace: true }), {}, run);
    expect(calls[0].input).toEqual({
      url: 'https://crm.example.com',
      access: 'read',
      local: false,
      workspace_url: 'https://crm.example.com/',
      key_ro: KEY_RO,
    });
  });

  it.each([
    ['login_refused', 'Twenty rejects key_ro (HTTP 401)', { reason: 'rejected', key: 'RO', status: 401 }],
    ['no_catalog', 'https://x/mcp?mode=meta lists 4 tools but not execute_tool; Hermes reaches records through those', { reason: 'no-catalog' }],
    ['server_unreachable', 'no answer from https://crm.example.com/mcp; check the URL', { reason: 'no-answer' }],
    ['certificate_untrusted', "can't verify the certificate of Twenty at https://crm.example.com: curl exit 60", { reason: 'certificate' }],
    ['bad_input', 'bind: profile nope is unknown', { reason: 'invalid' }],
  ])('maps the %s error line', async (error, message, expected) => {
    const { run } = fakeAddon({ kind: 'error', error, message, step: 'check', logTail: [], lines: [] });
    expect(await reconnectTwentyWorkspace(runScript, {}, input(), {}, run)).toMatchObject({
      ok: false,
      message,
      checks: [],
      reloadOwed: false,
      ...expected,
    });
  });

  it('fails with the last stderr line, keys hidden, when addon.sh ends without a done or error line', async () => {
    const { run } = fakeAddon({ kind: 'exited', code: 1, logTail: [`boom ${KEY_RW}`], lines: [] });
    const r = await reconnectTwentyWorkspace(runScript, {}, input(), {}, run);
    expect(r).toMatchObject({ ok: false, reason: 'failed', message: 'boom [key]' });
  });
});

describe('disconnectTwentyWorkspace', () => {
  it('runs remove --slug', async () => {
    const { run, calls } = fakeRun(['[crm] Removed x']);
    await disconnectTwentyWorkspace(runScript, { PATH: '/p' }, 'work', run);
    expect(calls[0].args).toEqual(['remove', '--slug', 'work']);
    expect(calls[0].runScript).toBe(runScript);
  });

  it('reports a reload owed after an older stack’s remove, and none after v0.3.18’s', async () => {
    const older = fakeRun(['[crm] Removed work', '[crm] Next: make hermes-reload (drops crm-work from Hermes)']);
    expect(await disconnectTwentyWorkspace(runScript, {}, 'work', older.run)).toEqual({ reloadOwed: true });
    const current = fakeRun(['[crm] Disconnected work']);
    expect(await disconnectTwentyWorkspace(runScript, {}, 'work', current.run)).toEqual({ reloadOwed: false });
  });

  it('throws the last [crm] ERROR line on failure', async () => {
    const { run } = fakeRun(["[crm] ERROR: no workspace 'work' in compose/twenty/workspaces"], 1);
    await expect(disconnectTwentyWorkspace(runScript, {}, 'work', run)).rejects.toThrow(
      "no workspace 'work' in compose/twenty/workspaces"
    );
  });
});
