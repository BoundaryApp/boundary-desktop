import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddonScript, AddonScriptLine, AddonScriptOutcome, PlainOutcome } from '../addonScript';
import { addonDone, addonRemoveRefusal, scriptDone, scriptError } from './addonShOutput';
import { localStackFiles } from '../../stackHost/localStackHost';
import type { StackFiles } from '../../stackHost/types';

// A fake of the stack's Actual scripts, built from what was confirmed in the stack's source
// (main, merge 7b44898, per-instance binding):
//
// - addon.sh connect actual --instance S --json, stdin {server, sync_id, bind?, password |
//   session_token, encryption_password}: `bad_input` for a setting the manifest doesn't list
//   (`profile` and `access` among them) or a `bind` that `addon_manifest.bind_problem` refuses,
//   `exists` for a slug already in instances/, then the hook's checks in budget.sh's order (sync
//   id, sign-in, open), then the index row with `bind` beside the settings and `done` with
//   `account` and `mcp` (`budget-S`).
// - addon.sh disconnect actual --instance S --json: `not_found` for an unknown slug.
// - addon.sh enable actual [--reinit] --json: ACTUAL_MCP_ENABLED=1 (and ACTUAL_LOCAL_ENABLED
//   from the stored `local` setting), `pull` and `setup` lines, `done`.
// - addon.sh disable actual --json: both flags 0. configure actual: no JSON, exit 0.
// - Host ports (v0.3.20 tag): configure actual {"host_ports": bool} stores the setting and, while
//   the add-on is enabled, writes ACTUAL_HOST_PORTS_ENABLED; enable writes it from the stored
//   setting. list --json prints one array whose Actual entry has `hostPorts` (`{ro, rw}` of
//   `{port, tokenFile}`) while that flag is on, else null (`addon_store.host_ports_view`).
// - addon.sh remove actual --delete-data --json: `bad_input` while enabled, else deletes the store.
// - budget.sh budgets --json: `budget` lines with sync_id, name, encrypted, then `done`.
// - budget.sh status --json: one `budget` line per index row with `access` (write when
//   `bind.default` is rw) and its state, then `done`.
// - budget.sh access S read|write --json: stores the bind (`ro` everywhere, or default and
//   browser `rw`), `done` with `mcp` (`budget-S`).
//
// From stack 0.3.21 (tag 3690a8a, scripts/budget.sh cmd_budgets/cmd_status/cmd_access,
// scripts/lib/json-lines.sh), with `jsonLines` on (the default): budgets prints one line,
// `{"phase":"done","budgets":[{sync_id,name,encrypted}]}`; status prints
// `{"phase":"done","instances":[{slug,access,state}]}`; an access other than read or write and
// stdin that isn't an object are `bad_input` (were `bad_access` and `not_found`).

export interface FakeServer {
  password: string;
  budgets: { syncId: string; name: string; encrypted?: string }[];
}

export interface ActualFakeStack {
  root: string;
  dataRoot: string;
  /** The stack's files over `root`, with `dataRoot` as the user-content folder. */
  files: StackFiles;
  /** Every call, with its stdin. */
  calls: { script: AddonScript; args: string[]; input?: Record<string, unknown> }[];
  servers: Record<string, FakeServer>;
  /** `status` states by slug; `ok` when absent. */
  states: Record<string, string>;
  /** Stack 0.3.21's one-line replies and error names; false for the per-row lines of 0.3.20 and older. */
  jsonLines: boolean;
  /** The next call that matches answers with this outcome instead. */
  override: ((script: AddonScript, args: string[]) => AddonScriptOutcome | null) | null;
  run(
    script: AddonScript,
    args: string[],
    options?: { input?: Record<string, unknown>; onLine?: (line: AddonScriptLine) => void }
  ): Promise<AddonScriptOutcome>;
  /** `configure` and `list --json`, whose output isn't phase lines. Calls land in `calls` too. */
  runPlain(script: AddonScript, args: string[], options?: { input?: Record<string, unknown> }): Promise<PlainOutcome>;
  env(): Record<string, string>;
  setEnv(values: Record<string, string>): void;
  addRow(slug: string, row: Record<string, unknown>): void;
  rows(): string[];
  cleanup(): void;
}


/** `instances.settings` in Actual's manifest, plus the stack's own `bind`. */
const CONNECT_KEYS = new Set(['server', 'sync_id', 'session_token', 'password', 'encryption_password', 'bind']);
/** Actual's `mcp.profiles`. */
const BIND_PROFILES = new Set(['default', 'browser', 'api-server']);

/** `addon_manifest.bind_problem` for Actual, which reads no personal-data class. */
function bindProblem(bind: unknown): string | null {
  if (!bind || typeof bind !== 'object' || Array.isArray(bind)) return 'must map profiles to ro or rw';
  for (const [profile, level] of Object.entries(bind)) {
    if (!BIND_PROFILES.has(profile)) return `names '${profile}', which is not in the manifest's mcp.profiles`;
    if (level !== 'ro' && level !== 'rw') return `${profile} must be ro or rw`;
    if (profile === 'api-server' && level === 'rw') return 'api-server may only be ro';
  }
  return null;
}

export function createActualFakeStack(): ActualFakeStack {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'actual-fake-'));
  const dataRoot = path.join(root, 'data');
  const store = path.join(dataRoot, 'addons', 'actual');
  fs.mkdirSync(path.join(store, 'instances'), { recursive: true });
  fs.mkdirSync(path.join(store, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(root, '.env'), 'ACTUAL_PORT=5006\n');
  let storedLocal = false;
  let storedHostPorts = false;
  /** `addon.sh configure actual`: stores the settings, and writes their flags while enabled. */
  const configure = (input: Record<string, unknown> | undefined) => {
    if (typeof input?.local === 'boolean') storedLocal = input.local;
    if (typeof input?.host_ports === 'boolean') {
      storedHostPorts = input.host_ports;
      if (stack.env().ACTUAL_MCP_ENABLED === '1') stack.setEnv({ ACTUAL_HOST_PORTS_ENABLED: storedHostPorts ? '1' : '0' });
    }
  };

  const stack: ActualFakeStack = {
    root,
    dataRoot,
    files: localStackFiles({ stackRoot: root, userContentRoot: () => dataRoot }),
    calls: [],
    servers: {
      local: { password: '', budgets: [{ syncId: 'local-1', name: 'Budget' }] },
      'https://budget.example.com': {
        password: 'right-password',
        budgets: [
          { syncId: 'home-1', name: 'Home' },
          { syncId: 'vault-1', name: 'Vault', encrypted: 'enc-pass' },
        ],
      },
    },
    states: {},
    jsonLines: true,
    override: null,
    env() {
      const out: Record<string, string> = {};
      for (const line of fs.readFileSync(path.join(root, '.env'), 'utf8').split('\n')) {
        const m = /^([A-Z_]+)=(.*)$/.exec(line);
        if (m) out[m[1]!] = m[2]!;
      }
      return out;
    },
    setEnv(values) {
      const merged = { ...stack.env(), ...values };
      fs.writeFileSync(path.join(root, '.env'), Object.entries(merged).map(([k, v]) => `${k}=${v}\n`).join(''));
    },
    addRow(slug, row) {
      fs.writeFileSync(path.join(store, 'instances', `${slug}.json`), JSON.stringify(row));
    },
    rows() {
      return fs.readdirSync(path.join(store, 'instances')).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).sort();
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
    async run(script, args, options = {}) {
      const input = options.input;
      stack.calls.push({ script, args, ...(input ? { input } : {}) });
      const forced = stack.override?.(script, args) ?? null;
      if (forced) return forced;
      const [cmd] = args;
      const signIn = (server: string): FakeServer | AddonScriptOutcome => {
        const known = stack.servers[server];
        if (!known) return scriptError('server_unreachable', `no answer from ${server}`);
        if (server === 'local') return known;
        if (typeof input?.session_token === 'string') {
          return input.session_token === 'good-token' ? known : scriptError('token_expired', 'the session token has expired');
        }
        if (input?.password !== known.password) return scriptError('login_refused', 'the server refused the password');
        return known;
      };
      if (script === 'budget.sh' && cmd === 'budgets') {
        if (!input) return scriptError(stack.jsonLines ? 'bad_input' : 'not_found', 'stdin is not a JSON object');
        const server = signIn(String(input.server));
        if ('kind' in server) return server;
        const rows = server.budgets.map((b) => ({ sync_id: b.syncId, name: b.name, encrypted: Boolean(b.encrypted) }));
        if (stack.jsonLines) return scriptDone({ budgets: rows });
        const lines = rows.map((row): AddonScriptLine => ({ phase: 'budget', ...row }));
        for (const line of lines) options.onLine?.(line);
        return scriptDone({}, lines);
      }
      if (script === 'budget.sh' && cmd === 'status') {
        const rows = stack.rows().map((slug) => {
          const row = JSON.parse(fs.readFileSync(path.join(store, 'instances', `${slug}.json`), 'utf8')) as Record<string, unknown>;
          const bind = row.bind as Record<string, unknown> | undefined;
          return { slug, access: bind?.default === 'rw' ? 'write' : 'read', state: stack.states[slug] ?? 'ok' };
        });
        if (stack.jsonLines) return scriptDone({ instances: rows });
        return scriptDone({}, rows.map((row): AddonScriptLine => ({ phase: 'budget', ...row })));
      }
      if (script === 'budget.sh' && cmd === 'access') {
        const [, slug, access] = args;
        if (access !== 'read' && access !== 'write') return scriptError(stack.jsonLines ? 'bad_input' : 'bad_access', 'access must be read or write');
        if (!stack.rows().includes(slug!)) return scriptError('not_found', `no budget connected as ${slug}`);
        const rw = access === 'write' ? 'rw' : 'ro';
        const row = JSON.parse(fs.readFileSync(path.join(store, 'instances', `${slug}.json`), 'utf8')) as Record<string, unknown>;
        stack.addRow(slug!, { ...row, bind: { default: rw, browser: rw, 'api-server': 'ro' } });
        return scriptDone({ mcp: [`budget-${slug}`] });
      }
      if (script === 'addon.sh' && cmd === 'configure') {
        configure(input);
        return { kind: 'exited', code: 0, logTail: [], lines: [] };
      }
      if (script === 'addon.sh' && cmd === 'enable') {
        stack.setEnv({
          ACTUAL_MCP_ENABLED: '1',
          ACTUAL_LOCAL_ENABLED: storedLocal ? '1' : '0',
          ...(storedHostPorts || 'ACTUAL_HOST_PORTS_ENABLED' in stack.env() ? { ACTUAL_HOST_PORTS_ENABLED: storedHostPorts ? '1' : '0' } : {}),
        });
        const lines: AddonScriptLine[] = [
          { phase: 'pull', service: 'actual-server', current: 50, total: 100 },
          { phase: 'pull', service: 'actual-server', current: 100, total: 100 },
          { phase: 'setup', step: 'flags', status: 'running' },
          { phase: 'setup', step: 'flags', status: 'done' },
          { phase: 'setup', step: 'start', status: 'running' },
          { phase: 'setup', step: 'start', status: 'done' },
          { phase: 'setup', step: 'init', status: 'running' },
          { phase: 'setup', step: 'init', status: 'done' },
          { phase: 'setup', step: 'reload', status: 'running' },
          { phase: 'setup', step: 'reload', status: 'done' },
        ];
        if (storedLocal) fs.writeFileSync(path.join(store, 'secrets', 'server_password'), 'generated-password');
        // A real addon.sh prints its lines over seconds; let I/O run between them, so a reader
        // isn't racing a whole script's lines in one tick.
        for (const line of lines) {
          options.onLine?.(line);
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        return addonDone('actual', 'enable', {}, lines);
      }
      if (script === 'addon.sh' && cmd === 'disable') {
        stack.setEnv({ ACTUAL_MCP_ENABLED: '0', ACTUAL_LOCAL_ENABLED: '0' });
        return addonDone('actual', 'disable');
      }
      if (script === 'addon.sh' && cmd === 'remove') {
        if (stack.env().ACTUAL_MCP_ENABLED === '1') return addonRemoveRefusal('actual');
        fs.rmSync(store, { recursive: true, force: true });
        return addonDone('actual', 'remove');
      }
      if (script === 'addon.sh' && cmd === 'disconnect') {
        const slug = args[args.indexOf('--instance') + 1]!;
        if (!stack.rows().includes(slug)) return scriptError('not_found', `actual has no instance ${slug}`);
        fs.rmSync(path.join(store, 'instances', `${slug}.json`));
        return addonDone('actual', 'disconnect');
      }
      if (script === 'addon.sh' && cmd === 'connect') {
        const slug = args[args.indexOf('--instance') + 1]!;
        if (!input) return scriptError('bad_input', 'stdin is not a JSON object');
        const unknown = Object.keys(input).find((k) => !CONNECT_KEYS.has(k));
        if (unknown) return scriptError('bad_input', `${unknown}: unknown setting`);
        const problem = input.bind === undefined ? null : bindProblem(input.bind);
        if (problem) return scriptError('bad_input', `bind: ${problem}`);
        if (stack.rows().includes(slug)) return scriptError('exists', `actual already has an instance ${slug}`);
        if (!/^[a-z][a-z0-9-]{0,30}$/.test(slug)) return scriptError('bad_slug', 'slug must be 1-31 characters', { step: 'check' });
        if (!input.sync_id) return scriptError('no_access', 'no budget sync id given', { step: 'check' });
        const server = signIn(String(input.server));
        if ('kind' in server) return { ...server, step: 'check' } as AddonScriptOutcome;
        const budget = server.budgets.find((b) => b.syncId === input.sync_id);
        if (!budget) return scriptError('no_access', 'this account can’t open that budget', { step: 'check' });
        if (budget.encrypted && input.encryption_password !== budget.encrypted) {
          return scriptError('encryption_password', 'the budget’s encryption password is missing or wrong', { step: 'check' });
        }
        stack.addRow(slug, { server: input.server, sync_id: input.sync_id, ...(input.bind ? { bind: input.bind } : {}) });
        return addonDone('actual', 'connect', { mcp: [`budget-${slug}`], account: slug });
      }
      return { kind: 'exited', code: 2, logTail: [`fake: no ${script} ${args.join(' ')}`], lines: [] };
    },
    async runPlain(script, args, options = {}) {
      const input = options.input;
      stack.calls.push({ script, args, ...(input ? { input } : {}) });
      const [cmd] = args;
      if (script === 'addon.sh' && cmd === 'configure') {
        configure(input);
        return { code: 0, stdout: '', stderrTail: [] };
      }
      if (script === 'addon.sh' && cmd === 'list') {
        const on = stack.env().ACTUAL_HOST_PORTS_ENABLED === '1';
        const share = path.join(store, 'share');
        const hostPorts = on
          ? { ro: { port: 5007, tokenFile: path.join(share, 'ro.token') }, rw: { port: 5008, tokenFile: path.join(share, 'rw.token') } }
          : null;
        return { code: 0, stdout: JSON.stringify([{ shortId: 'twenty' }, { shortId: 'actual', hostPorts }], null, 2), stderrTail: [] };
      }
      return { code: 2, stdout: '', stderrTail: [`fake: no ${script} ${args.join(' ')}`] };
    },
  };
  return stack;
}
