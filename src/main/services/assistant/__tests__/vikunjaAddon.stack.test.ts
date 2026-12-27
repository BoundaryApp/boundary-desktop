/**
 * Stack contract: the Todo lists add-on (CR 0032, stack 0.3.15).
 *
 * Read-only. Runs `addon.sh list --json` and checks the `vikunja` entry's `hooks`, `web` and
 * `data.schemas`, which Get, Open and Remove rely on. Only those fields and `enabled` leave
 * `readEntry`. It also checks that any `web.url` is a loopback URL Boundary would open, without
 * fetching it.
 *
 * List stores (CR 0051 R1, stack v0.3.21): connects this Mac's own Vikunja a second time, by its
 * published port, as a remote list store, and checks what Boundary reads and gives agents. That
 * case writes: two member tokens on `main` (any `member:boundary-test` token is revoked before and after), the `bt-remote` instance and its
 * default-profile entry (disconnected after; connect and disconnect each reload Hermes), and a
 * scratch Hermes home it removes. So it runs only with BOUNDARY_STACK_WRITES=1.
 */
import { execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadYaml } from '../../loadYaml';
import { runAddonScriptPlain } from '../../addons/addonScript';
import {
  loopbackWebUrl,
  readVikunjaInstances,
  readVikunjaLocalEnabled,
  vikunjaAvailable,
  vikunjaInstancesSupported,
} from '../../addons/vikunjaAddon';
import { agentMcpEnvPlan } from '../hermesAgentMcpServers';
import {
  buildHermesConfigApplyInput,
  HERMES_CONFIG_APPLY_ARGS,
  parseHermesConfigApplyOutput,
  planHermesProfileWrites,
  readHermesProfileConfig,
} from '../hermesConfigApply';
import { desiredHermesConfig } from '../hermesSettingsApply';
import { readEnvFile } from '../stackEnv';
import { readHermesProfileEnv } from '../hermes/hermesProfilePaths';
import { execInHermes, probeStack, skipNote, type StackTarget } from './stackHarness';
import { isRecord } from '../../../../shared/utils/isRecord';
import { localRunScript } from '../../stackHost/localScript';
import { localStackFiles } from '../../stackHost/localStackHost';
import { resolveAssistantUserContentRoot } from '../assistantPaths';

const probe = await probeStack();
const root = probe.ok ? probe.target.root : '';
// The data root from the stack's `.env` (`ASSISTANT_DATA_ROOT`), as the app resolves it.
const dataRoot = root ? resolveAssistantUserContentRoot(root) : '';
const files = localStackFiles({ stackRoot: root, userContentRoot: () => dataRoot });
const ready = probe.ok && (await vikunjaAvailable(files));
const note = probe.ok && !ready ? ' (skipped: the stack tree does not offer Todo lists)' : skipNote(probe);
const writes = process.env.BOUNDARY_STACK_WRITES === '1';
const storesSupported =
  ready && (await vikunjaInstancesSupported(files)) && (await readVikunjaLocalEnabled(files));
const storesReady = writes && storesSupported;
const storesNote = !probe.ok
  ? skipNote(probe)
  : !storesSupported
    ? ' (skipped: the stack has no list stores, or Todo lists is off on this Mac)'
    : !writes
      ? ' (skipped: set BOUNDARY_STACK_WRITES=1; it connects and disconnects a list store)'
      : '';

interface Entry {
  enabled: unknown;
  hooks: unknown;
  web: Record<string, unknown> | null;
  schemas: unknown;
}

async function readEntry(): Promise<Entry> {
  const outcome = await runAddonScriptPlain({ runScript: localRunScript(root), env: process.env, script: 'addon.sh', args: ['list', '--json'], timeoutMs: 60_000 });
  if (outcome.code !== 0) throw new Error(`addon.sh list exited with code ${outcome.code}`);
  let list: unknown;
  try {
    list = JSON.parse(outcome.stdout);
  } catch {
    throw new Error('addon.sh list did not print JSON');
  }
  const entry = Array.isArray(list) ? list.find((e) => isRecord(e) && e.shortId === 'vikunja') : undefined;
  if (!isRecord(entry)) throw new Error('addon.sh list has no vikunja entry');
  const data = isRecord(entry.data) ? entry.data : {};
  return { enabled: entry.enabled, hooks: entry.hooks, web: isRecord(entry.web) ? entry.web : null, schemas: data.schemas };
}

describe.skipIf(!ready)(`Todo lists add-on${note}`, () => {
  let entry: Entry;

  beforeAll(async () => {
    entry = await readEntry();
  });

  it('runs prepare and init on enable', () => {
    expect(entry.hooks).toEqual(expect.arrayContaining(['prepare', 'init']));
  });

  it('names the signed-in page and the schema Remove drops', () => {
    expect(entry.web).toMatchObject({ service: 'proxy', path: '/login-local' });
    expect(entry.schemas).toEqual(['vikunja']);
  });

  // web_view sets url from compose's published port whether or not the add-on is on (the
  // manifest's services have no gate), so Boundary checks `enabled` itself.
  it('gives a loopback URL when compose publishes the port', () => {
    if (typeof entry.web?.url === 'string') expect(loopbackWebUrl(entry.web.url)).not.toBeNull();
  });
});

const SLUG = 'bt-remote';
const ENTRY = `todos-${SLUG}`;
/** The stack's `instance_key_env`: the entry name upper-cased, `-` to `_`, plus `_KEY`. */
const KEY_NAME = 'TODOS_BT_REMOTE_KEY';
const AGENT = 'contract-agent';
const TEMP_PREFIX = '/tmp/boundary-stack-list-stores.';

/** `bash scripts/todo.sh <args>` in the stack folder; stdout only, never logged. */
function todo(args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile('bash', ['scripts/todo.sh', ...args], { cwd: root, timeout: 120_000 }, (error, stdout) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout) });
    });
  });
}

/** The member key name this case mints under; its tokens are titled `member:boundary-test:ro|rw`. */
const KEY_OWNER = 'boundary-test';

/**
 * The done line of a `todo.sh key ... --json` run (stack v0.3.21, the host script protocol). The
 * error never quotes stdout, since a create's stdout holds a token.
 */
async function keyDone(args: string[]): Promise<Record<string, unknown>> {
  const out = await todo(['key', ...args, '--json']);
  const last = out.stdout.trim().split('\n').at(-1) ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(last);
  } catch {
    parsed = null;
  }
  if (out.code !== 0 || !isRecord(parsed) || parsed.phase !== 'done') {
    const name = isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : 'no done line';
    throw new Error(`todo.sh key ${args[0]} failed with code ${out.code} (${name})`);
  }
  return parsed;
}

async function mintKey(access: 'read' | 'write'): Promise<{ id: string; token: string }> {
  const done = await keyDone(['create', '--name', KEY_OWNER, '--access', access]);
  if (typeof done.id !== 'string' || typeof done.token !== 'string') throw new Error('todo.sh key create gave no id and token');
  return { id: done.id, token: done.token };
}

/** Revokes every member token under KEY_OWNER, including ones an interrupted run left. */
async function revokeTestKeys(): Promise<void> {
  const done = await keyDone(['list', '--name', KEY_OWNER]);
  const keys = Array.isArray(done.keys) ? done.keys.filter(isRecord) : [];
  for (const key of keys) if (typeof key.id === 'string') await keyDone(['revoke', '--id', key.id]);
}

async function addon(args: string[], input?: Record<string, unknown>): Promise<{ code: number; stdout: string }> {
  return runAddonScriptPlain({
    runScript: localRunScript(root),
    env: process.env,
    script: 'addon.sh',
    args,
    ...(input ? { input, secretKeys: ['token_ro', 'token_rw'] } : {}),
    timeoutMs: 300_000,
  });
}

describe.skipIf(!storesReady)(`Todo lists list stores${storesNote}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;
  let home = '';

  /** The scratch agent's config, read back from the scratch home. */
  async function agentConfig(): Promise<Record<string, unknown> | null> {
    const out = await execInHermes(target, ['cat', `${home}/profiles/${AGENT}/config.yaml`]);
    if (out.code !== 0) return null;
    const parsed = loadYaml(out.stdout);
    return isRecord(parsed) ? parsed : null;
  }

  /** What syncAgentMcpServers writes for one agent, applied to the scratch home. */
  async function syncScratchAgent(): Promise<{ values: string[]; drop: string[] }> {
    const defaultConfig = await readHermesProfileConfig(files, '');
    const current = await agentConfig();
    const [desired] = desiredHermesConfig({
      profiles: [AGENT],
      agents: [AGENT],
      limits: null,
      defaultConfig,
      bridge: null,
      agentConfigs: { [AGENT]: current },
    });
    const writes = planHermesProfileWrites(desired, current);
    const pythonArgs = HERMES_CONFIG_APPLY_ARGS.slice(HERMES_CONFIG_APPLY_ARGS.indexOf('python3'));
    const apply = await execInHermes(target, pythonArgs, {
      input: buildHermesConfigApplyInput([writes]),
      env: { HERMES_HOME: home },
    });
    expect(apply.code).toBe(0);
    expect(parseHermesConfigApplyOutput(apply.stdout)).not.toBeNull();
    const plan = agentMcpEnvPlan(defaultConfig, await readHermesProfileEnv(files, ''), current);
    // Names only: the values are the store's tokens.
    return { values: Object.keys(plan.values), drop: plan.drop };
  }

  beforeAll(async () => {
    const made = await execInHermes(target, ['mktemp', '-d', `${TEMP_PREFIX}XXXXXX`]);
    home = made.stdout.trim();
    if (made.code !== 0 || !home.startsWith(TEMP_PREFIX)) throw new Error('couldn\'t make a temporary Hermes home');
    const dirs = await execInHermes(target, ['mkdir', '-p', `${home}/profiles/${AGENT}`]);
    if (dirs.code !== 0) throw new Error('mkdir failed');
    // An interrupted run can leave the store connected and its tokens live.
    await addon(['disconnect', 'vikunja', '--instance', SLUG, '--json']).catch((): null => null);
    await revokeTestKeys();
  }, 600_000);

  afterAll(async () => {
    await addon(['disconnect', 'vikunja', '--instance', SLUG, '--json']).catch((): null => null);
    await revokeTestKeys().catch((): null => null);
    if (home.startsWith(TEMP_PREFIX)) await execInHermes(target, ['rm', '-rf', '--', home]);
  }, 600_000);

  // connect and disconnect each reload Hermes, which takes well over vitest's default minute.
  it('connects a list store, gives an agent its entry and key name, and takes both away on disconnect', { timeout: 600_000 }, async () => {
    const ro = await mintKey('read');
    const rw = await mintKey('write');
    const port = readEnvFile(`${root}/.env`).VIKUNJA_PORT?.trim() || '3456';

    const connect = await addon(['connect', 'vikunja', '--instance', SLUG, '--json'], {
      url: `http://127.0.0.1:${port}`,
      access: 'write',
      token_ro: ro.token,
      token_rw: rw.token,
    });
    expect(connect.code).toBe(0);

    const listed = await addon(['instances', 'vikunja', '--json']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain(`"${SLUG}"`);
    expect((await readVikunjaInstances(files)).find((i) => i.slug === SLUG)).toMatchObject({ local: false, access: 'write' });
    const defaults = await readHermesProfileConfig(files, '');
    expect(isRecord(defaults?.mcp_servers) && ENTRY in defaults.mcp_servers).toBe(true);

    const first = await syncScratchAgent();
    const agent = await agentConfig();
    expect(isRecord(agent?.mcp_servers) && ENTRY in agent.mcp_servers).toBe(true);
    expect(first.values).toContain(KEY_NAME);

    const disconnect = await addon(['disconnect', 'vikunja', '--instance', SLUG, '--json']);
    expect(disconnect.code).toBe(0);
    const second = await syncScratchAgent();
    const after = await agentConfig();
    expect(isRecord(after?.mcp_servers) && ENTRY in after.mcp_servers).toBe(false);
    expect(second.values).not.toContain(KEY_NAME);
    expect(second.drop).toContain(KEY_NAME);
  });
});
